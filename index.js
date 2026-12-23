/**
 * dsh-remote-browser — 控制端插件入口（host half）。
 *
 * 路由面：
 *   /remote-browser-api/poll        GET  长轮询领命令（Bearer，挂 ≤25s）
 *   /remote-browser-api/result      POST 命令结果回传（Bearer）
 *   /remote-browser-api/tabs        POST 标签清单上报（Bearer）
 *   /remote-browser-api/heartbeat   POST 心跳（Bearer）
 *   /api/remote-browser/panel/*     GET/POST 配对页面板（同源，无 CORS 头）
 *   /remote-chrome-extension        GET  配对页 HTML
 *
 * Agent 工具：rb_list_tabs / rb_navigate / rb_snapshot / rb_click / rb_type /
 *   rb_press / rb_hover / rb_scroll / rb_evaluate / rb_screenshot / rb_cdp / rb_wait
 *   rb_console_log / rb_network_log / rb_network_clear / rb_info / rb_dialog /
 *   rb_emulate / rb_pdf
 *   —— 全部走同一命令队列（per-tab FIFO + 超时 + ack 去重），每条命令入审计日志。
 *   服务端策略（readOnly / allowScript）在派发前拦截写操作与脚本执行
 *   （错误码 blocked_by_policy，零副作用不下发到浏览器）。
 */
import { defineTool } from '@deepseek-ai/dsh-tools'
import { RemoteBrowserService, RbError } from './host/service.js'
import { pairingPageHtml } from './host/page.js'

export const inject = ['webServer']

const PREFIX = '/api/remote-browser'          // 配对页面板（浏览器同源访问，Caddy @unsafe_api 放行）
const PREFIX_EXT = '/remote-browser-api'      // 扩展通道（绕开 Caddy @unsafe_api 的跨源 Origin 拦截）
const MAX_BODY = 8 * 1024 * 1024 // 截图 base64 回传上限 8MB

export function apply(ctx) {
  const svc = new RemoteBrowserService({ logger: ctx.logger })
  svc.init()
  const webServer = ctx.get('webServer')

  const json = (res, code, obj) => {
    const body = JSON.stringify(obj)
    res.writeHead(code, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
    })
    res.end(body)
  }

  const readBody = (req) => new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > MAX_BODY) { reject(new RbError('BODY_TOO_LARGE', '请求体过大')); req.destroy(); return }
      chunks.push(chunk)
    })
    req.on('end', () => {
      if (!chunks.length) return resolve({})
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))) }
      catch { reject(new RbError('BAD_JSON', '请求体不是合法 JSON')) }
    })
    req.on('error', reject)
  })

  const httpStatus = (code) => ({
    NOT_CONNECTED: 409, NO_TOKEN: 409, REF_STALE: 409,
    UNAUTHORIZED: 401, BAD_JSON: 400, BAD_TABS: 400, BODY_TOO_LARGE: 413, TIMEOUT: 504,
  })[code] ?? 500

  const dispose = []

  const reg = (kind, route, handler) => {
    // auth:'anonymous'：绕开宿主 0.3.0 的请求源信任栅栏（带 chrome-extension://
    // Origin 的请求会被 isTrustedApiRequest 判为跨源直接 403）。真正的鉴权在
    // extRoute 内的 checkAuth（x-remote-browser-token / Bearer 常数时间比较）。
    const d = webServer.register({ kind, path: route, handler, auth: 'anonymous' })
    if (typeof d === 'function') dispose.push(d)
  }

  /* -------- 扩展通道：Bearer 鉴权 -------- */
  // WS 主通道挂载：DSH webServer 不暴露原始 http.Server，从首个扩展请求的
  // req.socket.server 反查挂 upgrade handler（poll/heartbeat 必然先到，稳定触发）。
  let wsAttached = false
  /* 启动即主动挂 WS：0.3.0 起宿主栅栏（isTrustedApiRequest）把带
   * chrome-extension:// Origin 的 HTTP 请求在进入插件路由前直接 403，
   * 原「首个扩展请求触发懒挂载」的链路断了。WS upgrade 走 http.Server 的
   * upgrade 事件、不过 HTTP 请求分发，不受栅栏影响——所以启动时从活动
   * 句柄里反查监听中的 http.Server 立即挂载；兜底：面板页（同源）请求
   * 到达时再试。 */
  const eagerAttachWs = () => {
    if (wsAttached) return true
    const handles = typeof process._getActiveHandles === 'function' ? process._getActiveHandles() : []
    for (const h of handles) {
      // 只要 http.Server：有 _connectionListener / 能 emit upgrade 的监听服务器
      if (h && typeof h.listen === 'function' && typeof h.on === 'function' && h._handle && h.listening !== false) {
        try {
          const addr = typeof h.address === 'function' ? h.address() : null
          if (!addr || typeof addr === 'string') continue
          if (svc.attachWsServer(h)) { wsAttached = true; return true }
        } catch { /* 尝试下一个 */ }
      }
    }
    return false
  }
  eagerAttachWs()
  const extRoute = (route, handler) => {
    reg(`exact`, `${PREFIX_EXT}${route}`, async (req, res) => {
      if (!wsAttached) wsAttached = svc.attachWsServer(req.socket?.server)
      if (!svc.checkAuth(req)) return json(res, 401, { error: 'UNAUTHORIZED', message: 'token 无效或已吊销' })
      try {
        const body = req.method === 'POST' ? await readBody(req) : {}
        const result = await handler(body, req)
        json(res, 200, result ?? { ok: true })
      } catch (err) {
        const code = err instanceof RbError ? err.code : 'INTERNAL'
        if (httpStatus(code) >= 500) ctx.logger?.warn?.(`[remote-browser] ${route}: ${err?.stack ?? err?.message}`)
        json(res, httpStatus(code), { error: code, message: err.message ?? String(err) })
      }
    })
  }

  /* -------- 路由注册延后到工具定义成功之后，避免 apply 半途抛错泄漏路由 -------- */
  const registerRoutes = () => {
  extRoute('/poll', async (body, req) => {
    const url = new URL(req.url ?? '/', 'http://x')
    const ack = Number(url.searchParams.get('ack'))
    const p = svc.poll(Number.isFinite(ack) ? ack : 0)
    // 客户端断开（SW 被杀/网络中断）立即撤销 waiter，防僵尸 poller 抢走命令
    const onCancel = () => p.cancel?.()
    req.on('close', onCancel)
    try {
      return await p
    } finally {
      req.off?.('close', onCancel)
    }
  })
  extRoute('/result', (body) => svc.submitResult(body))
  extRoute('/tabs', (body) => svc.reportTabs(body?.tabs))
  extRoute('/heartbeat', (body) => svc.heartbeat(body))

  /* -------- 配对页面板：同源调用（不发 CORS 头，外域读不到） -------- */
  const originOf = (req) => {
    const h = req.headers ?? {}
    const proto = String(h['x-forwarded-proto'] ?? 'http').split(',')[0].trim()
    const host = String(h['x-forwarded-host'] ?? h.host ?? '').split(',')[0].trim()
    return host ? `${proto}://${host}/` : ''
  }
  const panelRoute = (route, handler) => {
    reg('exact', `${PREFIX}/panel${route}`, async (req, res) => {
      if (!wsAttached) wsAttached = svc.attachWsServer(req.socket?.server) ?? false
      try {
        const body = req.method === 'POST' ? await readBody(req) : {}
        json(res, 200, await handler(body, { serverOrigin: originOf(req).replace(/\/$/, '') }))
      } catch (err) {
        json(res, httpStatus(err instanceof RbError ? err.code : 'INTERNAL'),
          { error: err.message ?? String(err) })
      }
    })
  }
  panelRoute('/state', (_body, ctx) => ({
    serverOrigin: ctx?.serverOrigin ?? '',
    token: svc.token,
    connected: svc.connected(),
    wsOnline: Boolean(svc.ws && svc.ws.readyState === 1),
    policy: { ...svc.policy },
    lastHeartbeat: svc.lastHeartbeat,
    tabs: svc.tabs,
    tabsAt: svc.tabsAt,
    audit: svc.audit,
  }))
  panelRoute('/token/rotate', () => ({ token: svc.rotateToken() }))
  panelRoute('/token/revoke', () => { svc.revokeToken(); return { ok: true } })
  // 策略开关：POST { readOnly?, allowScript? } 更新；空 body 读当前值
  panelRoute('/policy', (body) => {
    if (typeof body?.readOnly === 'boolean' || typeof body?.allowScript === 'boolean') {
      return svc.setPolicy(body)
    }
    return { ...svc.policy }
  })
  // 主动探活：向扩展下发系统命令 tabs，要求回传最新标签清单（同时确认客户端存活）
  panelRoute('/probe', async () => {
    const tabs = await svc.call({ tabId: null, type: 'tabs', timeoutMs: 8000 })
    return { ok: true, tabs }
  })

  /* -------- 配对页 -------- */
  reg('exact', '/remote-chrome-extension', (req, res) => {
    res.writeHead(200, {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
    })
    res.end(pairingPageHtml(originOf(req)))
  })
  } // registerRoutes()

  /* ================= Agent 工具集（§3） ================= */

  const toolErr = (err) => {
    if (err instanceof RbError) throw err
    throw new RbError('INTERNAL', err?.message ?? String(err))
  }

  const tabArg = {
    type: 'integer', required: true,
    description: '目标标签页 id，来自 rb_list_tabs 返回的 id 字段。',
  }
  const targetArg = {
    type: 'object',
    description: '定位目标元素。rb_snapshot 返回的 ref 优先；无 ref 时可用 CSS selector（扩展经 Runtime.evaluate 解析矩形）。两者都缺省则不适用。',
    properties: {
      ref: { type: 'string', description: 'rb_snapshot 输出中的元素引用，如 e12。快照过期或页面跳航后失效，需重拍快照。' },
      selector: { type: 'string', description: 'CSS 选择器，在 ref 不可用或快照前定位时使用。只取第一个匹配元素。' },
    },
  }

  const callTool = async (type, args, exec) => {
    const params = { ...args }
    delete params.tabId
    delete params.timeoutMs
    // ref 解析在插件侧完成：命令直接携带 backendNodeId，扩展无需保留快照映射（SW 可随时被杀）
    if (params.ref != null) {
      Object.assign(params, svc.resolveRef(args.tabId, params.ref))
      delete params.ref
    }
    return svc.call({ tabId: args.tabId ?? null, type, params, timeoutMs: args.timeoutMs })
  }

  const tools = [
    defineTool({
      name: 'rb_list_tabs',
      description: '列出被控端（用户真实 Chrome）的全部标签页：id、标题、URL、是否激活、是否可调试（chrome:// 内部页与 Web Store 不可调试，对其调用其它工具会明确报错）。无参数。',
      parameters: {},
      output: { schema: { type: 'json' }, render: (_a, v) => [{ type: 'text', text: JSON.stringify(v) }] },
      async execute() { return svc.call({ tabId: null, type: 'tabs' }) },
    }),
    defineTool({
      name: 'rb_navigate',
      description: '让被控端标签页跳转到指定 URL，等待加载完成（load 事件或 30s 超时）。返回最终 URL 与标题。',
      parameters: {
        tabId: tabArg,
        url: { type: 'string', required: true, description: '目标 URL，需带协议（https://…）。' },
        timeoutMs: { type: 'integer', description: '等待加载完成的超时毫秒数，默认 30000。' },
      },
      output: { schema: { type: 'json' }, render: (_a, v) => [{ type: 'text', text: JSON.stringify(v) }] },
      async execute(args) { return callTool('navigate', args) },
    }),
    defineTool({
      name: 'rb_snapshot',
      description: '获取页面结构快照（核心感知工具）。基于 CDP Accessibility.getFullAXTree 输出紧凑行文本 "role "name" ref=eN"，仅保留可交互节点与关键文本；返回的 ref 供 rb_click / rb_type / rb_hover / rb_screenshot 引用。先快照后操作是标准用法；页面跳航后 ref 失效需重拍。',
      parameters: {
        tabId: tabArg,
        filter: { type: 'string', description: '可选，逗号分隔的 AX 角色过滤，如 "link,button,textbox"。缺省输出全部可交互节点。' },
      },
      output: { schema: { type: 'json' }, render: (_a, v) => [{ type: 'text', text: typeof v?.text === 'string' ? `${v.text}\n[url=${v.url}][refs=${v.refCount}]` : JSON.stringify(v) }] },
      async execute(args) {
        const raw = await svc.call({ tabId: args.tabId, type: 'snapshot', params: { filter: args.filter } })
        const formatted = svc.formatSnapshot(args.tabId, raw)
        if (args.filter) {
          const allowed = new Set(args.filter.split(',').map((s) => s.trim()).filter(Boolean))
          formatted.text = formatted.text.split('\n').filter((line) => {
            const role = /^[\s]*([a-z]+)/.exec(line)?.[1]
            return !role || allowed.has(role)
          }).join('\n')
        }
        return formatted
      },
    }),
    defineTool({
      name: 'rb_click',
      description: '在被控端标签页点击元素（真实鼠标事件 Input.dispatchMouseEvent，先经 DOM.getBoxModel 取坐标）。定位优先 ref（rb_snapshot 产出），其次 CSS selector。',
      parameters: {
        tabId: tabArg,
        ...targetArg.properties,
        button: { type: 'string', description: '鼠标键：left（默认）/ right / middle。' },
        double: { type: 'boolean', description: '双击。' },
        timeoutMs: { type: 'integer', description: '超时毫秒数，默认 10000。' },
      },
      output: { schema: { type: 'json' }, render: (_a, v) => [{ type: 'text', text: JSON.stringify(v) }] },
      async execute(args) { return callTool('click', args) },
    }),
    defineTool({
      name: 'rb_type',
      description: '在被控端标签页向元素输入文本：先点击聚焦（ref/selector），再以 Input.insertText 输入真实字符（过简单输入风控）。clear=true 时先全选删除已有内容。',
      parameters: {
        tabId: tabArg,
        text: { type: 'string', required: true, description: '要输入的文本。' },
        ...targetArg.properties,
        clear: { type: 'boolean', description: '输入前清空已有内容（Ctrl+A + Delete）。' },
        submit: { type: 'boolean', description: '输入后追加回车（Enter）。' },
        timeoutMs: { type: 'integer', description: '超时毫秒数，默认 15000。' },
      },
      output: { schema: { type: 'json' }, render: (_a, v) => [{ type: 'text', text: JSON.stringify(v) }] },
      async execute(args) { return callTool('type', args) },
    }),
    defineTool({
      name: 'rb_press',
      description: '在被控端标签页按下键盘按键（真实键盘事件，作用于当前焦点元素）：Enter、Tab、ArrowDown、Escape 等键名，可带修饰键。',
      parameters: {
        tabId: tabArg,
        key: { type: 'string', required: true, description: '键名，如 Enter / Tab / ArrowDown / Escape / a。' },
        modifiers: { type: 'array', items: { type: 'string' }, description: '修饰键数组，取值 alt / ctrl / meta / shift。' },
        timeoutMs: { type: 'integer', description: '超时毫秒数，默认 10000。' },
      },
      output: { schema: { type: 'json' }, render: (_a, v) => [{ type: 'text', text: JSON.stringify(v) }] },
      async execute(args) { return callTool('press', args) },
    }),
    defineTool({
      name: 'rb_hover',
      description: '在被控端标签页将鼠标悬停到元素上（真实 mousemove 事件），用于触发 hover 菜单/提示。',
      parameters: {
        tabId: tabArg,
        ...targetArg.properties,
        timeoutMs: { type: 'integer', description: '超时毫秒数，默认 10000。' },
      },
      output: { schema: { type: 'json' }, render: (_a, v) => [{ type: 'text', text: JSON.stringify(v) }] },
      async execute(args) { return callTool('hover', args) },
    }),
    defineTool({
      name: 'rb_scroll',
      description: '在被控端标签页滚动页面或元素（真实 mouseWheel 事件）。给 deltaY/deltaX 精确滚动，或给 direction 简单滚动。',
      parameters: {
        tabId: tabArg,
        direction: { type: 'string', description: '简便用法：up / down / top / bottom。' },
        deltaY: { type: 'integer', description: '纵向滚动像素（正=向下）。' },
        deltaX: { type: 'integer', description: '横向滚动像素（正=向右）。' },
        ...targetArg.properties,
        timeoutMs: { type: 'integer', description: '超时毫秒数，默认 10000。' },
      },
      output: { schema: { type: 'json' }, render: (_a, v) => [{ type: 'text', text: JSON.stringify(v) }] },
      async execute(args) { return callTool('scroll', args) },
    }),
    defineTool({
      name: 'rb_evaluate',
      description: '在页面主世界执行任意 JavaScript（Runtime.evaluate，returnByValue）。任意执行面：每次调用入审计日志，请在授权范围内使用。返回值为 JSON 可序列化结果。',
      parameters: {
        tabId: tabArg,
        expression: { type: 'string', required: true, description: '要执行的 JS 表达式。' },
        awaitPromise: { type: 'boolean', description: '等待返回的 Promise 落定，默认 true。' },
        timeoutMs: { type: 'integer', description: '超时毫秒数，默认 15000。' },
      },
      output: { schema: { type: 'json' }, render: (_a, v) => [{ type: 'text', text: JSON.stringify(v) }] },
      async execute(args) {
        const params = { ...args }
        delete params.tabId
        delete params.timeoutMs
        params.awaitPromise = params.awaitPromise !== false
        params.returnByValue = true
        return svc.call({ tabId: args.tabId, type: 'cdp', method: 'Runtime.evaluate', params, timeoutMs: args.timeoutMs })
      },
    }),
    defineTool({
      name: 'rb_screenshot',
      description: '对被控端标签页截图（Page.captureScreenshot）。默认可视区 PNG；ref 可截元素；fullPage=true 截整页；format=jpeg 时可给 quality。返回 base64（dataUrl）。快照确认页面结构，截图用于视觉验证（布局、验证码、Canvas）。',
      parameters: {
        tabId: tabArg,
        format: { type: 'string', description: 'png（默认）或 jpeg。' },
        quality: { type: 'integer', description: 'jpeg 质量 0-100，默认 80。' },
        fullPage: { type: 'boolean', description: '截取整页（自动展开 viewport）。' },
        ref: { type: 'string', description: 'rb_snapshot 的 ref，截取该元素的包围盒。' },
        timeoutMs: { type: 'integer', description: '超时毫秒数，默认 15000。' },
      },
      output: { schema: { type: 'json' }, render: (_a, v) => [{ type: 'text', text: JSON.stringify({ ...v, dataUrl: v?.dataUrl ? `[base64 png/jpeg, ${String(v.dataUrl).length} chars]` : undefined }) }] },
      async execute(args) {
        const params = { ...args }
        delete params.tabId
        delete params.timeoutMs
        if (params.ref != null) {
          Object.assign(params, svc.resolveRef(args.tabId, params.ref))
          delete params.ref
        }
        return svc.call({ tabId: args.tabId, type: 'screenshot', params, timeoutMs: args.timeoutMs })
      },
    }),
    defineTool({
      name: 'rb_cdp',
      description: '原始 CDP 命令透传（escape hatch）：直接向目标 tab 的 debugger session 发送任意 Chrome DevTools Protocol 命令。任意执行面：每次调用入审计日志。仅在 rb_* 工具覆盖不到的 CDP 能力（Network 抓包、Emulation、cookie 等）时使用。',
      parameters: {
        tabId: tabArg,
        method: { type: 'string', required: true, description: 'CDP 方法名，如 Network.getAllCookies / Emulation.setDeviceMetricsOverride。' },
        params: { type: 'object', additionalProperties: true, description: 'CDP 命令参数对象。' },
        timeoutMs: { type: 'integer', description: '超时毫秒数，默认 20000。' },
      },
      output: { schema: { type: 'json' }, render: (_a, v) => [{ type: 'text', text: JSON.stringify(v) }] },
      async execute(args) { return callTool('cdp', args) },
    }),
    defineTool({
      name: 'rb_wait',
      description: '在被控端标签页等待条件成立：等 URL（url 含子串）、等元素出现（selector）、等页面文本包含（text）、或等网络空闲（networkIdle=true）。满足任一给出条件即返回。',
      parameters: {
        tabId: tabArg,
        url: { type: 'string', description: '等待页面 URL 包含该子串。' },
        selector: { type: 'string', description: '等待该 CSS 选择器命中元素。' },
        text: { type: 'string', description: '等待 document.body.innerText 包含该文本。' },
        networkIdle: { type: 'boolean', description: '等待 800ms 内无进行中的网络请求。' },
        timeoutMs: { type: 'integer', description: '最长等待毫秒数，默认 30000。' },
      },
      output: { schema: { type: 'json' }, render: (_a, v) => [{ type: 'text', text: JSON.stringify(v) }] },
      async execute(args) {
        if (!args.url && !args.selector && !args.text && !args.networkIdle) {
          throw new RbError('BAD_ARGS', 'rb_wait 需要至少一个等待条件：url / selector / text / networkIdle')
        }
        return callTool('wait', args)
      },
    }),
    defineTool({
      name: 'rb_console_log',
      description: '抓取指定标签页的 console 日志（扩展在 CDP attach 期间经 Runtime.consoleAPICalled / Log.entryAdded 收集，环形缓冲最近 200 条）。只读操作。未 attach 时返回提示与缓冲中残留（不自动 attach 引横幅）。',
      parameters: {
        tabId: tabArg,
        limit: { type: 'integer', description: '返回最近 N 条，默认 50，上限 200。' },
      },
      output: { schema: { type: 'json' }, render: (_a, v) => [{ type: 'text', text: JSON.stringify(v) }] },
      async execute(args) { return callTool('console_log', args) },
    }),
    defineTool({
      name: 'rb_network_log',
      description: '抓取指定标签页的 HTTP 请求/响应记录（扩展在 CDP attach 期间经 Network.requestWillBeSent / responseReceived 收集，环形缓冲最近 200 条），返回方法/状态码/URL 列表。只读操作。未 attach 时返回提示与缓冲中残留。',
      parameters: {
        tabId: tabArg,
        limit: { type: 'integer', description: '返回最近 N 条，默认 50，上限 200。' },
      },
      output: { schema: { type: 'json' }, render: (_a, v) => [{ type: 'text', text: JSON.stringify(v) }] },
      async execute(args) { return callTool('network_log', args) },
    }),
    defineTool({
      name: 'rb_network_clear',
      description: '清空指定标签页的网络日志缓冲（rb_network_log 的配套操作，只影响缓冲，不产生浏览器副作用）。',
      parameters: {
        tabId: tabArg,
      },
      output: { schema: { type: 'json' }, render: (_a, v) => [{ type: 'text', text: JSON.stringify(v) }] },
      async execute(args) { return callTool('network_clear', args) },
    }),
    defineTool({
      name: 'rb_info',
      description: '返回被控端环境信息（排障先跑）：浏览器 UA、扩展版本、连接状态（WS 在线）、锁定状态、已 attach 的 tab 清单；给 tabId 时附带该 tab 的 attach 状态与最近一次原生弹窗记录。无副作用。',
      parameters: {
        tabId: { type: 'integer', description: '可选标签页 id：附带该 tab 的 attach 与弹窗信息。' },
      },
      output: { schema: { type: 'json' }, render: (_a, v) => [{ type: 'text', text: JSON.stringify(v) }] },
      async execute(args) {
        // tabId 走 params：info 是系统级读命令，不在扩展侧触发 assert/attach（无横幅副作用）
        return svc.call({ tabId: null, type: 'info', params: { tabId: args.tabId ?? null } })
      },
    }),
    defineTool({
      name: 'rb_dialog',
      description: '设置指定标签页的原生弹窗（alert/confirm/prompt，Page.javascriptDialogOpening）应答策略：accept 自动确认 / dismiss 自动取消 / manual（默认，不自动应答，弹窗记录可在 rb_info 里查看）。返回当前策略与最近弹窗记录。算写操作（受 readOnly 策略约束）。',
      parameters: {
        tabId: tabArg,
        action: {
          type: 'string', required: true,
          description: '应答策略：accept（自动确认）/ dismiss（自动取消）/ manual（默认，返回弹窗信息让 agent 决定）。',
        },
      },
      output: { schema: { type: 'json' }, render: (_a, v) => [{ type: 'text', text: JSON.stringify(v) }] },
      async execute(args) {
        if (!['accept', 'dismiss', 'manual'].includes(args.action)) {
          throw new RbError('BAD_ARGS', 'rb_dialog.action 只接受 accept / dismiss / manual')
        }
        return callTool('dialog', args)
      },
    }),
    defineTool({
      name: 'rb_emulate',
      description: '设备视口切换（Emulation.setDeviceMetricsOverride）：preset=mobile（390x844@3x）/ desktop（1440x900@1x），或自定义 width/height；reset=true 恢复真实视口。算写操作（受 readOnly 策略约束）。',
      parameters: {
        tabId: tabArg,
        preset: { type: 'string', description: '预设：mobile / desktop。与自定义宽高二选一。' },
        width: { type: 'integer', description: '自定义视口宽（px）。' },
        height: { type: 'integer', description: '自定义视口高（px）。' },
        deviceScaleFactor: { type: 'integer', description: '自定义设备缩放比，默认 1。' },
        mobile: { type: 'boolean', description: '自定义时是否按移动设备 UA/布局处理，默认 false。' },
        reset: { type: 'boolean', description: 'true 时清除模拟、恢复真实视口（无需其它参数）。' },
      },
      output: { schema: { type: 'json' }, render: (_a, v) => [{ type: 'text', text: JSON.stringify(v) }] },
      async execute(args) {
        if (!args.preset && !args.width && !args.height && !args.reset) {
          throw new RbError('BAD_ARGS', 'rb_emulate 需要 preset=mobile/desktop、自定义 width/height、或 reset=true')
        }
        return callTool('emulate', args)
      },
    }),
    defineTool({
      name: 'rb_pdf',
      description: '把指定标签页的当前页面导出为 PDF（Page.printToPDF，base64 dataUrl 返回）——请把 dataUrl 解码存为 .pdf 文件后查看。只读操作。',
      parameters: {
        tabId: tabArg,
        landscape: { type: 'boolean', description: '横向打印，默认纵向。' },
        printBackground: { type: 'boolean', description: '是否打印背景图形，默认 true。' },
      },
      output: { schema: { type: 'json' }, render: (_a, v) => [{ type: 'text', text: JSON.stringify({ ...v, dataUrl: v?.dataUrl ? `[base64 pdf, ${String(v.dataUrl).length} chars]` : undefined }) }] },
      async execute(args) { return callTool('pdf', args) },
    }),
  ]

  const toolsService = ctx.get('tools')
  if (toolsService) for (const tool of tools) toolsService.register(tool)
  else ctx.logger?.warn?.('[remote-browser] ctx.tools 不可用，rb_* 工具未注册')
  registerRoutes()
  ctx.effect(() => () => {
    svc.dispose()
    for (const d of dispose) { try { d() } catch { /* ignore */ } }
  }, 'remote-browser: routes + queue')
}

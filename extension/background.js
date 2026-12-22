/**
 * remote-chrome-extension — MV3 service worker（被控端）。
 *
 * 协议语义（与 dsh-remote-browser 插件约定）：
 *  - 主循环：GET /remote-browser-api/poll?ack=N 长轮询领命令（服务端挂 ≤25s），
 *    失败按指数退避 1s→30s 重连；执行结果 POST /remote-browser-api/result 回传，
 *    ack = 本 SW 生命周期内已消费的最大命令 id（服务端据此裁剪队列）。
 *  - 命令 { id, tabId, type, method?, params }：tabId=null 为系统命令（如 tabs）；
 *    per-tab 串行（chrome.debugger 单 session 命令必须串行），不同 tab 并行。
 *  - MV3 生命周期：长轮询挂起即保活；另注册 30s chrome.alarms 兜底唤醒 + 心跳。
 *  - chrome.debugger：按需 attach，detach（用户点黄条"取消"或开 DevTools）后
 *    下一次命令自动重 attach；chrome:// 等不可调试页在 attach 前就明确报错。
 */

const POLL_TIMEOUT_MS = 35_000 // 服务端挂 25s，本地留余量
const POST_TIMEOUT_MS = 15_000
const BACKOFF_MAX_MS = 30_000
const WS_KEEPALIVE_MS = 20_000 // WS 打开期间的应用层心跳间隔（< MV3 30s 空闲阈值）
const HEARTBEAT_ALARM = 'rb-heartbeat'
/** chrome.debugger 无法附加的页面（§5 限制 2）：明确报错而非挂死。 */
const NON_DEBUGGABLE_PREFIXES = [
  'chrome://', 'edge://', 'about:', 'devtools://', 'view-source:',
  'chrome-extension://', 'https://chrome.google.com/webstore',
  'https://chromewebstore.google.com',
]

let cfg = { baseUrl: '', token: '' }
let locked = true // 扩展端锁定开关：storage 读不出时按已锁定处理（fail-closed）
let lastAckCmd = { ts: 0, seq: 0 }
const executed = new Set() // 本 SW 生命周期内已执行的命令 id（防长轮询重复下发重复执行）
const attached = new Set() // 当前已 attach 的 tabId
const tabChains = new Map() // tabId -> Promise，保证 per-tab 串行
let pollAbort = null

/* ---------------- 基础设施 ---------------- */

function log(...args) {
  console.log('[rb-ext]', ...args)
}

async function getCfg() {
  const stored = await chrome.storage.local.get(['baseUrl', 'token'])
  cfg = {
    baseUrl: String(stored.baseUrl ?? '').replace(/\/+$/, ''),
    token: String(stored.token ?? ''),
  }
  return cfg
}

/* ---------------- 锁定开关（popup 一键生效；锁定只拒命令，WS 保持在线） ---------------- */

function updateBadge() {
  try {
    if (locked) {
      chrome.action.setBadgeText({ text: 'LOCK' })
      chrome.action.setBadgeBackgroundColor({ color: '#c62828' })
    } else {
      chrome.action.setBadgeText({ text: '' })
    }
  } catch { /* ignore */ }
}

async function loadLock() {
  try {
    const { locked: v } = await chrome.storage.local.get('locked')
    locked = v !== false // fail-closed：读不出（undefined）按已锁定
  } catch { locked = true }
  updateBadge()
}

/** popup 点按钮写 storage，这里同步内存态并刷徽标。 */
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && 'locked' in changes) {
    locked = changes.locked.newValue !== false
    updateBadge()
    log(locked ? '扩展已锁定：拒绝一切远程控制命令' : '扩展已解锁')
  }
})

/** Agent 经 rb_navigate / 新开标签时收进 Chrome 标签分组「DSH」。失败不阻塞。 */
async function groupDshTab(tabId) {
  try {
    const tab = await chrome.tabs.get(tabId)
    const groups = await chrome.tabGroups.query({ windowId: tab.windowId, title: 'DSH' })
    const gid = await chrome.tabs.group({ tabIds: tabId, groupId: groups.length ? groups[0].id : undefined })
    if (!groups.length) await chrome.tabGroups.update(gid, { title: 'DSH' })
    return { grouped: true }
  } catch (err) {
    return { grouped: false, reason: err?.message ?? String(err) }
  }
}

function ready() {
  if (!cfg.baseUrl) throw new Error('未配置 DSH 地址，请打开扩展 options 页填写')
}

async function api(path, { method = 'GET', body, timeoutMs = POST_TIMEOUT_MS } = {}) {
  ready()
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(new Error(`请求超时 ${timeoutMs}ms`)), timeoutMs)
  try {
    // 主通道为 WS（握手 token 走查询串；入口 Basic 由浏览器缓存凭据自动携带）。
    // HTTP 仅剩死回落：附带 Bearer + x-remote-browser-token 尽力而为。
    const headers = { ...(body ? { 'content-type': 'application/json' } : {}) }
    if (cfg.token) headers.authorization = `Bearer ${cfg.token}`
    if (cfg.token) headers['x-remote-browser-token'] = cfg.token
    const res = await fetch(cfg.baseUrl + path, {
      method,
      headers,
      body: body ? JSON.stringify(body) : undefined,
      signal: ctrl.signal,
    })
    const data = await res.json().catch(() => ({}))
    if (res.status === 401) throw Object.assign(new Error(data.message || 'token 无效或已吊销'), { code: 'UNAUTHORIZED' })
    if (!res.ok) throw Object.assign(new Error(data.message || `HTTP ${res.status}`), { code: data.error || 'HTTP' })
    return data
  } finally {
    clearTimeout(timer)
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/* ---------------- chrome.debugger 封装 ---------------- */

const dbgSend = (tabId, method, params) =>
  new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${method}: CDP 命令 10s 无响应（页面可能挂起）`)), 10_000)
    chrome.debugger.sendCommand({ tabId }, method, params ?? {}, (result) => {
      clearTimeout(timer)
      const err = chrome.runtime.lastError
      if (err) reject(new Error(`${method}: ${err.message}`))
      else resolve(result)
    })
  })

const dbgAttach = (tabId) =>
  new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('attach: chrome.debugger.attach 10s 无响应')), 10_000)
    chrome.debugger.attach({ tabId }, '1.3', () => {
      clearTimeout(timer)
      const err = chrome.runtime.lastError
      if (err) {
        const conflict = /another (debugger|client)|already attached/i.test(err.message)
        reject(new Error(conflict
          ? `attach 失败：该标签页已被其它调试客户端占用（很可能开着 DevTools）。请关闭 DevTools 后重试。原始错误：${err.message}`
          : `attach 失败：${err.message}`))
      } else {
        attached.add(tabId)
        resolve()
      }
    })
  })

async function ensureAttach(tabId, { focus = false } = {}) {
  if (!attached.has(tabId)) {
    await dbgAttach(tabId)
    // attach 成功后各域按需启用（enable 幂等）
    await dbgSend(tabId, 'Page.enable').catch(() => {})
    await dbgSend(tabId, 'Runtime.enable').catch(() => {})
    await dbgSend(tabId, 'Log.enable').catch(() => {}) // rb_console_log：console/浏览器日志事件源
  }
  // 交互类命令（navigate/click/type）把 tab 带到前台，让用户看见 Agent 在做什么
  if (focus) await dbgSend(tabId, 'Page.bringToFront', {}).catch(() => {})
}

chrome.debugger.onDetach.addListener((source) => {
  const tabId = source?.tabId
  if (tabId != null) {
    attached.delete(tabId)
    log(`tab ${tabId} debugger 分离（黄条被取消或 DevTools 接管），下次命令自动重 attach`)
  }
})

/* ---------------- console / network / dialog 事件收集（仅 attach 期间有效） ---------------- */

const CONSOLE_CAP = 200
const NET_CAP = 200
const consoleBufs = new Map() // tabId -> [{ ts, kind, text }]（环形，见 pushRing）
const netBufs = new Map() // tabId -> [{ ts, phase, method?, url?, status? }]
const lastDialogs = new Map() // tabId -> 最近一次 Page.javascriptDialogOpening
const dialogPolicies = new Map() // tabId -> 'accept' | 'dismiss' | 'manual'（缺省 manual）

function pushRing(map, tabId, entry, cap) {
  if (!map.has(tabId)) map.set(tabId, [])
  const buf = map.get(tabId)
  buf.push({ ts: Date.now(), ...entry })
  if (buf.length > cap) buf.splice(0, buf.length - cap)
}

chrome.debugger.onEvent.addListener((source, method, params) => {
  const tabId = source?.tabId
  if (tabId == null) return
  if (method === 'Runtime.consoleAPICalled') {
    pushRing(consoleBufs, tabId, {
      kind: String(params?.type ?? 'log'),
      text: (params?.args ?? []).map((a) => (a.value !== undefined ? String(a.value) : (a.description ?? a.type ?? ''))).join(' '),
    }, CONSOLE_CAP)
  } else if (method === 'Log.entryAdded') {
    pushRing(consoleBufs, tabId, {
      kind: `log:${params?.level ?? 'info'}`,
      text: `[${params?.source ?? ''}] ${params?.text ?? ''}`,
    }, CONSOLE_CAP)
  } else if (method === 'Network.requestWillBeSent') {
    pushRing(netBufs, tabId, { phase: 'request', method: params?.request?.method, url: params?.request?.url }, NET_CAP)
  } else if (method === 'Network.responseReceived') {
    pushRing(netBufs, tabId, { phase: 'response', status: params?.response?.status, url: params?.response?.url }, NET_CAP)
  } else if (method === 'Page.javascriptDialogOpening') {
    lastDialogs.set(tabId, { ts: Date.now(), type: params?.type ?? '', message: params?.message ?? '', url: params?.url ?? '' })
    const policy = dialogPolicies.get(tabId) ?? 'manual'
    if (policy === 'accept' || policy === 'dismiss') {
      dbgSend(tabId, 'Page.handleJavaScriptDialog', { accept: policy === 'accept' }).catch(() => {})
    }
  }
})

/** attach 前先判定页面可调试性，chrome:// 等直接报错（不挂死）。 */
async function assertDebuggable(tabId) {
  const tab = await chrome.tabs.get(tabId)
  const url = tab?.url ?? ''
  if (NON_DEBUGGABLE_PREFIXES.some((p) => url.startsWith(p))) {
    throw new Error(`标签页不可调试：${url}（chrome 内部页 / 扩展页 / Web Store 无法 attach chrome.debugger）`)
  }
  return tab
}

/* ---------------- 命令实现 ---------------- */

async function evalInPage(tabId, expression, awaitPromise = false) {
  const r = await dbgSend(tabId, 'Runtime.evaluate', {
    expression, awaitPromise, returnByValue: true,
  })
  if (r?.exceptionDetails) {
    throw new Error(`页面执行出错: ${r.exceptionDetails.exception?.description ?? r.exceptionDetails.text}`)
  }
  return r?.result?.value
}

/** ref 不可用时的 selector 定位：返回 {x, y} 视口坐标。
 * 命中元素本身零尺寸（常见于包一层 span/div 的实际可点容器）时，
 * 逐级向上找最近的有尺寸祖先作为点击目标。 */
async function selectorCenter(tabId, selector) {
  const rect = await evalInPage(tabId, `(() => {
    const el = document.querySelector(${JSON.stringify(selector)})
    if (!el) return null
    const r = el.getBoundingClientRect()
    let node = el
    for (let i = 0; i < 5 && r.width < 10 && r.height < 10 && node.parentElement; i++) {
      node = node.parentElement
      const p = node.getBoundingClientRect()
      if (p.width >= 10 && p.height >= 10) return { x: p.x, y: p.y, w: p.width, h: p.height }
    }
    return { x: r.x, y: r.y, w: r.width, h: r.height }
  })()`)
  if (!rect) throw new Error(`selector 未命中元素: ${selector}`)
  if (rect.w < 2 && rect.h < 2) throw new Error(`selector 命中但元素零尺寸（可能未渲染或被虚拟化）: ${selector}`)
  return { x: rect.x + rect.w / 2, y: rect.y + rect.h / 2, rect }
}

/** backendNodeId → 视口中心坐标（rb_click 等按 ref 操作的坐标来源）。 */
async function backendNodeCenter(tabId, backendNodeId) {
  const box = await dbgSend(tabId, 'DOM.getBoxModel', { backendNodeId })
  const quad = box?.model?.content
  if (!Array.isArray(quad) || quad.length < 8) throw new Error(`无法获取元素坐标（backendNodeId=${backendNodeId}），可能已离开 DOM，请重拍快照`)
  const x = (quad[0] + quad[4]) / 2
  const y = (quad[1] + quad[5]) / 2
  return { x, y, rect: { x: quad[0], y: quad[1], w: quad[4] - quad[0], h: quad[5] - quad[1] } }
}

async function targetCenter(tabId, params) {
  if (params.backendNodeId != null) return backendNodeCenter(tabId, params.backendNodeId)
  if (params.selector) return selectorCenter(tabId, params.selector)
  return null
}

async function mouseClick(tabId, x, y, { button = 'left', double = false } = {}) {
  const base = { x, y, button, pointerType: 'mouse' }
  await dbgSend(tabId, 'Input.dispatchMouseEvent', { ...base, type: 'mousePressed', clickCount: double ? 2 : 1 })
  await dbgSend(tabId, 'Input.dispatchMouseEvent', { ...base, type: 'mouseReleased', clickCount: double ? 2 : 1 })
}

/** 常用键 → windowsVirtualKeyCode。 */
const KEY_CODES = {
  Enter: 13, Tab: 9, Escape: 27, Backspace: 8, Delete: 46, Space: 32,
  ArrowUp: 38, ArrowDown: 40, ArrowLeft: 37, ArrowRight: 39,
  Home: 36, End: 35, PageUp: 33, PageDown: 34, Insert: 45,
}
const MODIFIERS = { alt: 1, ctrl: 2, meta: 4, shift: 8 }

async function pressKey(tabId, key, modifiers = []) {
  let mask = 0
  for (const m of modifiers ?? []) mask |= MODIFIERS[String(m).toLowerCase()] ?? 0
  const code = KEY_CODES[key]
    ?? (/^[a-zA-Z0-9]$/.test(key) ? key.toUpperCase().charCodeAt(0) : 0)
  const base = { key, windowsVirtualKeyCode: code, nativeVirtualKeyCode: code, modifiers: mask }
  if (key.length === 1 && code) base.text = key
  await dbgSend(tabId, 'Input.dispatchKeyEvent', { type: 'keyDown', ...base })
  await dbgSend(tabId, 'Input.dispatchKeyEvent', { type: 'keyUp', ...base })
}

/** 等页面加载完成（loadEventFired / frameStoppedLoading 任一），超时静默返回。 */
function waitLoad(tabId, timeoutMs) {
  return new Promise((resolve) => {
    let done = false
    const finish = () => {
      if (done) return
      done = true
      clearTimeout(timer)
      chrome.debugger.onEvent.removeListener(onEvent)
      resolve()
    }
    const onEvent = (source, method) => {
      if (source?.tabId === tabId && (method === 'Page.loadEventFired' || method === 'Page.frameStoppedLoading')) finish()
    }
    chrome.debugger.onEvent.addListener(onEvent)
    const timer = setTimeout(finish, timeoutMs)
    timer.unref?.()
  })
}

/** rb_console_log / rb_network_log / rb_network_clear 只读缓冲：不自动 attach（无横幅副作用）。 */
const NO_ATTACH_TYPES = new Set(['console_log', 'network_log', 'network_clear'])

const HANDLERS = {
  /** 系统命令：标签清单（无 attach，chrome.tabs 即可）。 */
  async tabs() {
    const tabs = await chrome.tabs.query({})
    const rows = await Promise.all(tabs.slice(0, 100).map(async (t) => {
        const url = t.url ?? t.pendingUrl ?? ''
        const nonDebuggable = NON_DEBUGGABLE_PREFIXES.some((p) => url.startsWith(p))
        return {
          id: t.id, title: t.title ?? '', url,
          active: Boolean(t.active),
          debuggable: !nonDebuggable && url !== '',
          reason: nonDebuggable ? '内部页/商店' : url === '' ? '无 URL' : undefined,
          groupId: t.groupId != null && t.groupId !== -1 ? t.groupId : null,
          groupTitle: t.groupId != null && t.groupId !== -1
            ? await chrome.tabGroups.get(t.groupId).then((g) => g.title).catch(() => undefined)
            : undefined,
        }
    }))
    return { tabs: rows }
  },

  async navigate(tabId, p) {
    const tab = await assertDebuggable(tabId)
    await ensureAttach(tabId, { focus: true })
    await dbgSend(tabId, 'Page.navigate', { url: p.url })
    await waitLoad(tabId, p.timeoutMs ?? 30_000)
    const url = await evalInPage(tabId, 'location.href').catch(() => tab.url)
    const title = await evalInPage(tabId, 'document.title').catch(() => tab.title)
    const grouped = await groupDshTab(tabId) // 分组失败不阻塞导航本身
    return { url, title, ...grouped }
  },

  /** AX 快照：原始节点表交插件格式化（ref 映射留服务端，SW 被杀不丢）。 */
  async snapshot(tabId, p) {
    log(`snapshot: 开始 tab=${tabId}`)
    await assertDebuggable(tabId)
    await ensureAttach(tabId)
    log(`snapshot: attach 完成 tab=${tabId}`)
    // AX 正确时序：先 enable（触发树构建），再取树——先取后补在部分页面会挂起或永远返回空树
    await dbgSend(tabId, 'Accessibility.enable', {}).catch(() => {})
    let tree = await dbgSend(tabId, 'Accessibility.getFullAXTree', {})
    log(`snapshot: AX 首取 nodes=${tree?.nodes?.length ?? 'null'}`)
    if (!tree?.nodes?.length) {
      // enable 后树构建是异步的：立即取可能仍为空，轮询等待（部分重 SPA 需 2-3s）
      for (let i = 0; i < 10 && !tree?.nodes?.length; i++) {
        await sleep(300)
        tree = await dbgSend(tabId, 'Accessibility.getFullAXTree', {}).catch(() => tree)
      }
    }
    const url = await evalInPage(tabId, 'location.href').catch(() => null)
    const title = await evalInPage(tabId, 'document.title').catch(() => null)
    if (!tree?.nodes?.length) {
      // AX 树兜底：页面禁用无障碍树或构建超时（如抖音/百度等），改走 DOM 扫描。
      // 产出的伪节点带 css selector 而非 backendDOMNodeId，rb_click 经 selector 定位。
      const domNodes = await evalInPage(tabId, `(() => {
        const SELS = 'a,button,input,textarea,select,summary,[contenteditable="true"],[role=button],[role=link],[role=tab],[role=menuitem],[role=checkbox],[role=radio],[role=switch],[role=option],[role=combobox],[role=searchbox],[role=textbox],[onclick]'
        const out = []
        for (const el of document.querySelectorAll(SELS)) {
          const r = el.getBoundingClientRect()
          if (r.width < 5 || r.height < 5 || r.bottom < 0 || r.top > innerHeight || r.right < 0 || r.left > innerWidth) continue
          const tag = el.tagName.toLowerCase()
          const role = tag === 'a' ? 'link'
            : (tag === 'button' || el.hasAttribute('onclick') || el.getAttribute('role') === 'button') ? 'button'
            : (tag === 'input' || tag === 'textarea' || el.isContentEditable) ? 'textbox'
            : (tag === 'select') ? 'combobox'
            : (el.getAttribute('role') || null)
          if (!role) continue
          const name = el.getAttribute('aria-label') || (tag === 'input' ? (el.placeholder || el.name || '') : '') || (el.innerText || '').trim().slice(0, 60) || el.title || ''
          if (!name) continue
          let cur = el
          const path = []
          while (cur && cur !== document.body) {
            let seg = cur.tagName.toLowerCase()
            if (cur.id) { path.unshift('#' + CSS.escape(cur.id)); break }
            const parent = cur.parentElement
            if (parent) {
              const same = [...parent.children].filter((c) => c.tagName === cur.tagName)
              if (same.length > 1) seg += ':nth-of-type(' + (same.indexOf(cur) + 1) + ')'
            }
            path.unshift(seg)
            cur = parent
          }
          out.push({
            role, name,
            value: (tag === 'input' && el.value) ? String(el.value).slice(0, 40) : '',
            selector: path.join(' > '),
          })
          if (out.length >= 80) break
        }
        return out
      })()`).catch(() => [])
      const nodes = (domNodes ?? []).map((f, i) => ({
        axNodeId: 'd' + i,
        role: f.role,
        name: f.name,
        value: f.value ?? '',
        url: '',
        backendDOMNodeId: null,
        selector: f.selector,
        ignored: false,
        childIds: [],
      }))
      log(`snapshot: AX 为空，DOM 兜底 nodes=${nodes.length}`)
      return { nodes, url, title, domFallback: true }
    }
    const filter = typeof p.filter === 'string' ? p.filter.split(',').map((s) => s.trim()).filter(Boolean) : null
    const nodes = (tree?.nodes ?? []).map((n) => {
      const role = n.role?.value ?? ''
      const keep = !filter || filter.includes(role) || role === 'RootWebArea' || role === 'WebArea' || role === 'generic'
      return {
        axNodeId: n.nodeId,
        role,
        name: n.name?.value ?? '',
        value: n.value?.value ?? '',
        url: n.url?.value ?? '',
        backendDOMNodeId: n.backendDOMNodeId,
        ignored: Boolean(n.ignored) || !keep,
        childIds: n.childIds ?? [],
      }
    })
    return { nodes, url, title }
  },

  async click(tabId, p) {
    await assertDebuggable(tabId)
    await ensureAttach(tabId, { focus: true })
    const pos = await targetCenter(tabId, p)
    if (!pos) throw new Error('rb_click 需要 ref 或 selector 定位目标元素')
    await mouseClick(tabId, pos.x, pos.y, p)
    return { x: Math.round(pos.x), y: Math.round(pos.y) }
  },

  async type(tabId, p) {
    await assertDebuggable(tabId)
    await ensureAttach(tabId, { focus: true })
    if (p.backendNodeId != null || p.selector) {
      const pos = await targetCenter(tabId, p)
      await mouseClick(tabId, pos.x, pos.y) // 点击聚焦
    }
    if (p.clear) {
      // 清空：全选当前输入内容再删除（execCommand 靠选区，兼容绝大多数输入框）
      await evalInPage(tabId, `(() => { const el = document.activeElement; if (el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.isContentEditable)) { el.select?.(); document.execCommand('selectAll', false); document.execCommand('delete', false) } })()`).catch(() => {})
    }
    if (p.text) await dbgSend(tabId, 'Input.insertText', { text: String(p.text) })
    if (p.submit) await pressKey(tabId, 'Enter')
    return { typed: String(p.text ?? '').length }
  },

  async press(tabId, p) {
    await assertDebuggable(tabId)
    await ensureAttach(tabId)
    await pressKey(tabId, p.key, p.modifiers)
    return { key: p.key }
  },

  async hover(tabId, p) {
    await assertDebuggable(tabId)
    await ensureAttach(tabId)
    const pos = await targetCenter(tabId, p)
    if (!pos) throw new Error('rb_hover 需要 ref 或 selector 定位目标元素')
    await dbgSend(tabId, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x: pos.x, y: pos.y, pointerType: 'mouse' })
    return { x: Math.round(pos.x), y: Math.round(pos.y) }
  },

  async scroll(tabId, p) {
    await assertDebuggable(tabId)
    await ensureAttach(tabId)
    const pos = (await targetCenter(tabId, p)) ?? { x: window.innerWidth / 2, y: window.innerHeight / 2 }
    let dx = p.deltaX ?? 0
    let dy = p.deltaY ?? 0
    if (p.direction === 'up') dy = -600
    else if (p.direction === 'down') dy = 600
    else if (p.direction === 'top') { await evalInPage(tabId, 'window.scrollTo(0, 0)'); return { mode: 'top' } }
    else if (p.direction === 'bottom') { await evalInPage(tabId, 'window.scrollTo(0, document.body.scrollHeight)'); return { mode: 'bottom' } }
    await dbgSend(tabId, 'Input.dispatchMouseEvent', {
      type: 'mouseWheel', x: pos.x, y: pos.y, deltaX: dx, deltaY: dy, pointerType: 'mouse',
    })
    return { deltaX: dx, deltaY: dy }
  },

  async screenshot(tabId, p) {
    await assertDebuggable(tabId)
    await ensureAttach(tabId)
    const format = p.format === 'jpeg' ? 'jpeg' : 'png'
    const capture = {}
    if (format === 'jpeg') capture.quality = Math.min(Math.max(p.quality ?? 80, 0), 100)
    if (p.backendNodeId != null) {
      const pos = await backendNodeCenter(tabId, p.backendNodeId)
      const dpr = await evalInPage(tabId, 'window.devicePixelRatio || 1')
      capture.clip = {
        x: pos.rect.x, y: pos.rect.y,
        width: Math.max(pos.rect.w, 1), height: Math.max(pos.rect.h, 1),
        scale: dpr,
      }
    } else if (p.fullPage) {
      const metrics = await dbgSend(tabId, 'Page.getLayoutMetrics', {})
      const size = metrics?.cssContentSize ?? metrics?.contentSize
      if (size) capture.clip = { x: 0, y: 0, width: size.width, height: size.height, scale: 1 }
    }
    const shot = await dbgSend(tabId, 'Page.captureScreenshot', { format, ...capture })
    const mime = format === 'jpeg' ? 'image/jpeg' : 'image/png'
    return { format, dataUrl: `data:${mime};base64,${shot?.data ?? ''}` }
  },

  /** 页面主世界执行任意 JS（rb_evaluate）。 */
  async evaluate(tabId, p) {
    await assertDebuggable(tabId)
    await ensureAttach(tabId)
    const r = await dbgSend(tabId, 'Runtime.evaluate', {
      expression: p.expression,
      awaitPromise: p.awaitPromise === true,
      returnByValue: true,
    })
    if (r?.exceptionDetails) {
      throw new Error(`页面执行出错: ${r.exceptionDetails.exception?.description ?? r.exceptionDetails.text}`)
    }
    return r?.result?.value
  },

  /** 原始 CDP 透传（§10 决策 A：默认全开，服务端审计）。 */
  async cdp(tabId, p) {
    if (!p.method || /[^A-Za-z0-9._]/.test(p.method)) throw new Error(`非法 CDP method: ${p.method}`)
    await assertDebuggable(tabId)
    await ensureAttach(tabId)
    return dbgSend(tabId, p.method, p.params ?? {})
  },

  /** 等待条件：url 子串 / selector 命中 / body 文本包含 / 网络空闲。轮询 300ms。 */
  async wait(tabId, p) {
    await assertDebuggable(tabId)
    await ensureAttach(tabId)
    const deadline = Date.now() + Math.min(p.timeoutMs ?? 30_000, 120_000)
    for (;;) {
      const checks = []
      if (p.url) checks.push(evalInPage(tabId, 'location.href').then((u) => String(u).includes(p.url)))
      if (p.selector) checks.push(evalInPage(tabId, `!!document.querySelector(${JSON.stringify(p.selector)})`))
      if (p.text) checks.push(evalInPage(tabId, `(document.body?.innerText ?? '').includes(${JSON.stringify(p.text)})`))
      if (p.networkIdle) checks.push(networkIdle(tabId))
      const results = await Promise.all(checks.map((c) => c.catch(() => false)))
      if (results.every(Boolean)) return { waited: true }
      if (Date.now() >= deadline) {
        throw new Error(`rb_wait 超时：条件未在时限内满足（url=${p.url ?? '-'} selector=${p.selector ?? '-'} text=${p.text ?? '-'} networkIdle=${Boolean(p.networkIdle)}）`)
      }
      await sleep(300)
    }
  },

  /** rb_console_log：attach 期间收集的 console 日志环形缓冲（最近 N 条）。 */
  async console_log(tabId, p) {
    const buf = consoleBufs.get(tabId) ?? []
    const limit = Math.min(Math.max(p?.limit ?? 50, 1), CONSOLE_CAP)
    return {
      attached: attached.has(tabId),
      note: attached.has(tabId) ? undefined : '当前未 attach：收集仅在 CDP attach 期间有效（执行一次 rb_snapshot 等命令即可触发 attach），以下为缓冲中残留',
      total: buf.length,
      logs: buf.slice(-limit).map((e) => ({ kind: e.kind, text: e.text, ts: e.ts })),
    }
  },

  /** rb_network_log：attach 期间收集的 HTTP 请求/响应环形缓冲（最近 N 条）。 */
  async network_log(tabId, p) {
    const buf = netBufs.get(tabId) ?? []
    const limit = Math.min(Math.max(p?.limit ?? 50, 1), NET_CAP)
    return {
      attached: attached.has(tabId),
      note: attached.has(tabId) ? undefined : '当前未 attach：收集仅在 CDP attach 期间有效（执行一次 rb_snapshot 等命令即可触发 attach），以下为缓冲中残留',
      total: buf.length,
      entries: buf.slice(-limit),
    }
  },

  /** rb_network_clear：清空网络日志缓冲（只动缓冲，无浏览器副作用）。 */
  async network_clear(tabId) {
    netBufs.delete(tabId)
    return { cleared: true }
  },

  /** rb_info：排障信息（浏览器 UA / 扩展版本 / 连接状态）。tabId 经 params 传入，系统级命令不 attach。 */
  async info(_tabId, p) {
    const tabId = p?.tabId
    const base = {
      userAgent: navigator.userAgent,
      extensionVersion: chrome.runtime.getManifest().version,
      wsOnline: wsOnline(),
      baseUrl: cfg.baseUrl || null,
      locked,
      attachedTabs: [...attached],
    }
    if (tabId != null) {
      return { ...base, tabAttached: attached.has(tabId), lastDialog: lastDialogs.get(tabId) ?? null }
    }
    return base
  },

  /** rb_dialog：设置原生弹窗应答策略并回最近弹窗记录。 */
  async dialog(tabId, p) {
    const action = ['accept', 'dismiss', 'manual'].includes(p?.action) ? p.action : 'manual'
    dialogPolicies.set(tabId, action)
    return { policy: action, lastDialog: lastDialogs.get(tabId) ?? null }
  },

  /** rb_emulate：设备视口模拟（Emulation.setDeviceMetricsOverride）。 */
  async emulate(tabId, p) {
    await assertDebuggable(tabId)
    await ensureAttach(tabId)
    if (p?.reset) {
      await dbgSend(tabId, 'Emulation.clearDeviceMetricsOverride', {})
      return { reset: true }
    }
    const PRESETS = {
      mobile: { width: 390, height: 844, deviceScaleFactor: 3, mobile: true },
      desktop: { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false },
    }
    let m = PRESETS[p?.preset]
    if (!m && p?.width && p?.height) {
      m = {
        width: Number(p.width), height: Number(p.height),
        deviceScaleFactor: Number(p.deviceScaleFactor ?? 1), mobile: p.mobile === true,
      }
    }
    if (!m) throw new Error('rb_emulate 需要 preset=mobile/desktop 或自定义 width/height')
    await dbgSend(tabId, 'Emulation.setDeviceMetricsOverride', {
      ...m,
      screenOrientation: m.mobile
        ? { type: 'portraitPrimary', angle: 0 }
        : { type: 'landscapePrimary', angle: 0 },
    })
    return { emulated: m }
  },

  /** rb_pdf：当前页导出 PDF（Page.printToPDF，base64 dataUrl 返回）。 */
  async pdf(tabId, p) {
    await assertDebuggable(tabId)
    await ensureAttach(tabId)
    const opts = { printBackground: p?.printBackground !== false }
    if (p?.landscape) opts.landscape = true
    const r = await dbgSend(tabId, 'Page.printToPDF', opts)
    return {
      format: 'pdf',
      dataUrl: `data:application/pdf;base64,${r?.data ?? ''}`,
      note: 'base64 PDF dataUrl，请解码存为 .pdf 文件后查看',
    }
  },
}

/** 800ms 内无新网络请求视为空闲（基于 Network 事件计数）。 */
const netActivity = new Map() // tabId -> { count, lastTs }
function trackNetwork(tabId) {
  if (!netActivity.has(tabId)) {
    netActivity.set(tabId, { count: 0, lastTs: Date.now() })
    dbgSend(tabId, 'Network.enable', {}).catch(() => {})
    chrome.debugger.onEvent.addListener((source, method) => {
      if (source?.tabId !== tabId) return
      const st = netActivity.get(tabId)
      if (!st) return
      if (method === 'Network.requestWillBeSent') { st.count++; st.lastTs = Date.now() }
      else if (method === 'Network.loadingFailed' || method === 'Network.loadingFinished') { st.count--; st.lastTs = Date.now() }
    })
  }
  return netActivity.get(tabId)
}
async function networkIdle(tabId) {
  const st = trackNetwork(tabId)
  return st.count <= 0 && Date.now() - st.lastTs > 800
}

/* ---------------- 命令执行调度（per-tab 串行） ---------------- */

async function postResult(payload) {
  // WS 回传需带 type:'result'（服务端按 type 分发）。不再回落 HTTP：
  // 扩展侧纯 WS，任何 SW fetch 都可能遇入口 401 挑战浮 Basic 登录弹窗。
  // WS 掉线时丢弃回传，服务端超时机制兑底标记失败。
  if (wsSend({ type: 'result', ...payload })) return
  log("结果回传丢弃（WS 离线，" + payload.id + "）")
}

/* ---------------- WebSocket 主通道（低延迟推送；断线回落长轮询） ---------------- */

let ws = null
let wsWant = false // 配置有效即置 true；断线自动重连（指数退避 1s→30s）
let wsBackoff = 1000
let wsKeepalive = null

const wsOnline = () => Boolean(ws && ws.readyState === 1)

/** WS 在线时经其回传 JSON；失败返回 false 由调用方回落。 */
function wsSend(payload) {
  if (!wsOnline()) return false
  try { ws.send(JSON.stringify(payload)); return true } catch { return false }
}

function wsApplyAcked(acked) {
  // 服务端 ack 单调：SW 重启后本地游标归零，须从服务端回带值恢复，避免旧命令重复执行
  if (acked && typeof acked.ts === 'number') {
    const { ts, seq } = acked
    if (ts > lastAckCmd.ts || (ts === lastAckCmd.ts && seq > lastAckCmd.seq)) lastAckCmd = { ts, seq }
  }
}

function wsConnect() {
  if (!wsWant || !cfg.baseUrl || !cfg.token || wsOnline()) return
  let sock
  try {
    sock = new WebSocket(cfg.baseUrl.replace(/^http/i, 'ws') + '/remote-browser-api/ws?token=' + encodeURIComponent(cfg.token))
  } catch (err) {
    log('WS 建立失败:', err?.message ?? err)
    return
  }
  ws = sock
  sock.onopen = () => {
    log('WS 主通道已连接')
    wsBackoff = 1000
    void sendHeartbeat('ws-open')
    void HANDLERS.tabs().then((t) => wsSend({ type: 'tabs', tabs: t.tabs })).catch(() => {})
    // 应用层心跳：真实消息事件保证重置 MV3 SW 30s 空闲计时器（服务器 ping 帧
    // 实测不总是算活动，SW 仍可能被挂起，socket 半开导致命令黑洞）。
    if (wsKeepalive) clearInterval(wsKeepalive)
    wsKeepalive = setInterval(() => {
      if (!wsOnline()) return
      void sendHeartbeat('ws-keepalive')
    }, WS_KEEPALIVE_MS)
  }
  sock.onmessage = (ev) => {
    let data
    try { data = JSON.parse(ev.data) } catch { return }
    if (data.type !== 'commands') return
    wsApplyAcked(data.acked)
    for (const cmd of data.commands ?? []) dispatch(cmd)
  }
  sock.onclose = () => {
    if (ws === sock) ws = null
    if (wsKeepalive) { clearInterval(wsKeepalive); wsKeepalive = null }
    if (!wsWant) return
    log(`WS 断开，${wsBackoff}ms 后重连`)
    setTimeout(wsConnect, wsBackoff)
    wsBackoff = Math.min(wsBackoff * 2, BACKOFF_MAX_MS)
  }
  sock.onerror = () => { /* close 事件随后必到 */ }
}

function dispatch(cmd) {
  const { id, tabId = null, type, params = {} } = cmd
  if (executed.has(id)) return // 长轮询重复下发：跳过执行
  executed.add(id)
  if (executed.size > 2000) executed.clear() // 简单防膨胀

  const started = Date.now()
  const run = async () => {
    if (locked) {
      // 锁定期拒命令但不断连接：错误走正常 result 回传，WS 保持在线
      throw new Error('已锁定：本扩展当前拒绝一切远程控制命令（fail-closed）。请在扩展 popup 里点击「解锁」恢复')
    }
    const handler = HANDLERS[type]
    if (!handler) throw new Error(`未知命令类型: ${type}`)
    // console/network 日志读取不自动 attach（明确提示代替横幅）；其余 tab 命令按需 attach
    if (tabId != null && !NO_ATTACH_TYPES.has(type)) {
      trackNetwork(tabId)
      await assertDebuggable(tabId)
      await ensureAttach(tabId)
    }
    return handler(tabId ?? undefined, params)
  }
  const chainKey = tabId ?? 'sys'
  const task = (tabChains.get(chainKey) ?? Promise.resolve()).then(run, run)
  tabChains.set(chainKey, task.catch(() => {}))
  task.then(
    (result) => {
      noteConsumed(id)
      void postResult({ id, ok: true, result, elapsedMs: Date.now() - started, ack: ackValue() })
    },
    (err) => {
      noteConsumed(id)
      void postResult({ id, ok: false, error: err?.message ?? String(err), elapsedMs: Date.now() - started, ack: ackValue() })
    },
  )
}

// Agent 会话期间（WS 在线）新开标签自动收进「DSH」分组；用户自己开标签时若 WS
// 离线则不受影响。分组失败静默（不阻塞开标签）。
chrome.tabs.onCreated.addListener((tab) => {
  if (!wsOnline() || tab?.id == null) return
  void groupDshTab(tab.id)
})

/** ack 游标：已消费的最大命令 id，编码为 "<ts10>.<seq10>"（服务端按数值分解比较）。 */
function noteConsumed(id) {
  const m = /^cmd_([0-9a-z]+)_([0-9a-z]+)$/.exec(id)
  if (!m) return
  const ts = parseInt(m[1], 36)
  const seq = parseInt(m[2], 36)
  if (ts > lastAckCmd.ts || (ts === lastAckCmd.ts && seq > lastAckCmd.seq)) lastAckCmd = { ts, seq }
}
const ackValue = () => `${lastAckCmd.ts}.${lastAckCmd.seq}`

/* ---------------- 心跳与主循环 ---------------- */

async function sendHeartbeat(reason = 'periodic') {
  const body = {
    version: chrome.runtime.getManifest().version,
    swAlive: true,
    attachedTabs: [...attached],
    reason,
  }
  // 纯 WS：扩展不再发起任何 HTTP 请求（SW fetch 遇入口 401 挑战会浮 Basic
  // 登录弹窗）。WS 掉线时心跳静默跳过，重连成功后自然补发。
  if (wsSend({ type: 'heartbeat', info: body })) return true
  return false
}

/** 纯 WS 架构：扩展侧不再有任何 HTTP 请求（SW fetch 遇入口 401 挑战会浮
 * Basic 登录弹窗，用户已明确要求根除）。此循环只负责：配置缺了就重读，
 * WS 掉了交给 WS 自身的指数退避重连，不再做 HTTP 长轮询兑底。 */
async function pollLoop() {
  for (;;) {
    if (!cfg.baseUrl || !cfg.token) {
      await sleep(3000)
      await getCfg()
      continue
    }
    await sleep(1000)
  }
}

chrome.alarms.create(HEARTBEAT_ALARM, { periodInMinutes: 0.5 }) // 30s 兜底：SW 被杀由此唤醒
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === HEARTBEAT_ALARM) void sendHeartbeat('alarm')
})

// popup 询问运行状态（attach 清单、最近错误）
chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg?.type === 'getState') {
    sendResponse({ attachedTabs: [...attached], configured: Boolean(cfg.baseUrl && cfg.token), locked })
    return false
  }
  if (msg?.type === 'testConn') {
    // 从 SW 上下文探测：options 页自己开 WS 会弹 Basic 登录框（页面上下文的
    // 401 挑战会浮窗），SW 上下文的挑战走凭据缓存静默处理，与主通道同环境。
    ;(async () => {
      await getCfg()
      if (wsOnline()) { sendResponse({ ok: true, detail: 'WS 主通道在线' }); return }
      if (!cfg.baseUrl || !cfg.token) { sendResponse({ ok: false, detail: '地址或 token 为空' }); return }
      const verdict = await new Promise((resolve) => {
        let sock
        const timer = setTimeout(() => { try { sock?.close() } catch { /* ignore */ } ; resolve({ ok: false, detail: '握手超时（地址不可达？）' }) }, 10_000)
        try {
          sock = new WebSocket(cfg.baseUrl.replace(/^http/i, 'ws').replace(/\/+$/, '') + '/remote-browser-api/ws?token=' + encodeURIComponent(cfg.token))
        } catch (err) { clearTimeout(timer); resolve({ ok: false, detail: err?.message ?? String(err) }); return }
        sock.onopen = () => { clearTimeout(timer); try { sock.close() } catch { /* ignore */ } ; resolve({ ok: true, detail: 'WS 握手通过' }) }
        sock.onclose = (ev) => { clearTimeout(timer); resolve({ ok: false, detail: `握手被拒/关闭（code ${ev.code}；token 无效或入口未放行）` }) }
        sock.onerror = () => { /* close 事件随后到 */ }
      })
      sendResponse(verdict)
    })()
    return true // 异步应答
  }
  return false
})

// MV3 SW 保活：self-port 消息环（Chrome 对 Port 消息会计入活动、重置 30s 空闲计时）。
// 长轮询 fetch 挂起不能延长 SW 寿命（Chromium 实测 ~30s 即杀），Poller 随 SW 死亡导致命令丢失；
// 此环保证 SW 常驻、pollLoop 持续在位。SW 若仍被杀，alarms 兜底唤醒后 IIFE 会重新拉起本环。
let kaInterval = null
// self-port 需要本 SW 有 onConnect 监听，否则连接立刻失败（Receiving end does not exist）
chrome.runtime.onConnect.addListener(() => {})
function runKeepAlive() {
  if (kaInterval) return // 本 SW 生命周期内已拉起
  try {
    const port = chrome.runtime.connect({ name: 'rb-keepalive' })
    port.onDisconnect.addListener(() => {
      if (kaInterval) { clearInterval(kaInterval); kaInterval = null }
    })
    kaInterval = setInterval(() => {
      try { port.postMessage({ t: Date.now() }) } catch { /* 断了由 onDisconnect/下次唤醒重建 */ }
    }, 15_000) // < 20s，留足余量
  } catch (err) {
    log('keep-alive 建立失败:', err?.message ?? err)
  }
}

// SW 冷启动入口：读配置 → 心跳 → 保活 → 主循环（for await 挂起即保活）
void (async () => {
  await getCfg()
  await loadLock()
  void sendHeartbeat('startup')
  log('service worker 启动，进入长轮询循环')
  if (cfg.baseUrl) runKeepAlive()
  wsWant = true
  wsConnect()
  await pollLoop()
})()

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && (changes.baseUrl || changes.token)) {
    void getCfg().then((c) => {
      if (c.baseUrl) runKeepAlive()
      // 配置变更：断开旧 WS，用新配置重连（pollLoop 无需动，下一轮自会读到新 cfg）
      if (ws) { const old = ws; ws = null; wsWant = Boolean(c.baseUrl && c.token); try { old.close() } catch { /* ignore */ } if (wsWant) wsConnect() }
      log('配置已更新:', c.baseUrl ? '地址已设置' : '地址为空')
    })
  }
})

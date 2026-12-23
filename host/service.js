/**
 * dsh-remote-browser 控制端核心服务。
 *
 * 职责：
 *  - token 生命周期（生成/校验/吊销），持久化在 $DSH_HOME/plugins-data/dsh-remote-browser/state.json
 *  - 命令队列：per-tab FIFO（tabId 为 null 的系统命令不受 per-tab 串行约束），
 *    每条命令带超时，超时标记失败并丢弃迟到结果；ack 游标去重（扩展回传已消费的最大命令 id）。
 *  - 被控端状态：tabs 上报缓存、heartbeat、审计日志（内存环形缓冲）。
 *  - 服务端策略：readOnly（拒绝写操作类命令）/ allowScript（拒绝脚本执行类命令），
 *    被拦命令在服务端即拒绝、不下发到浏览器（零副作用），错误码 blocked_by_policy。
 *  - ref → backendDOMNodeId 映射（rb_snapshot 产出，rb_click 等消费），短 TTL，页面跳航后失效。
 *
 * 协议语义（与扩展约定，勿随意改动）：
 *  - 命令信封 { id, tabId, type, method?, params, timeoutMs }；tabId=null 表示系统级命令（如 tabs 列表）。
 *  - poll 挂住至多 POLL_WAIT_MS，有可派发命令立即返回 { commands }，空转返回 { commands: [] }。
 *  - result 回传 { id, ok, result?, error?, elapsedMs?, ack? }；未知/已超时 id 回 { known: false }，扩展不再重试。
 */
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { WebSocketServer } from 'ws'

const POLL_WAIT_MS = 25_000
const WS_PATH = '/remote-browser-api/ws'
const WS_PING_MS = 25_000 // WS 活动续 MV3 SW 寿命（Chrome 116+），同时探活半开连接
const HEARTBEAT_FRESH_MS = 45_000
const SNAPSHOT_TTL_MS = 120_000
const REDELIVER_MS = 15_000 // 派发后未 ack 的重投窗口：SW 被杀丢响应时命令自动重发
const WS_STALE_MS = 4_000 // 派发命令后无任何回包即判陈旧连接（MV3 SW 挂起黑洞）
const AUDIT_CAP = 500

/** 各命令类型默认超时（毫秒）。wait 类最长，因为可能在等网络空闲。 */
const DEFAULT_TIMEOUTS = {
  tabs: 10_000,
  navigate: 30_000,
  snapshot: 45_000,
  click: 10_000,
  type: 15_000,
  press: 10_000,
  hover: 10_000,
  scroll: 10_000,
  screenshot: 15_000,
  evaluate: 15_000,
  cdp: 20_000,
  wait: 60_000,
  console_log: 15_000,
  network_log: 15_000,
  network_clear: 10_000,
  info: 10_000,
  dialog: 10_000,
  emulate: 10_000,
  pdf: 30_000,
}

/** 服务端策略视为「写操作」的命令类型：readOnly=true 时在服务端即拒绝（不下发）。 */
const WRITE_TYPES = new Set([
  'navigate', 'click', 'type', 'press', 'hover', 'scroll', 'evaluate', 'cdp',
  'emulate', 'dialog',
])

/** rb_snapshot 输出仅保留的 AX 角色：可交互节点 + 关键文本。 */
export const INTERACTIVE_ROLES = new Set([
  'link', 'button', 'textbox', 'searchbox', 'combobox', 'listbox', 'checkbox',
  'radio', 'switch', 'slider', 'spinbutton', 'tab', 'menuitem', 'menuitemcheckbox',
  'menuitemradio', 'option', 'treeitem',
])
const TEXT_ROLES = new Set(['heading', 'img'])

export class RbError extends Error {
  constructor(code, message) {
    super(message)
    this.code = code
  }
}

export class RemoteBrowserService {
  constructor({ logger } = {}) {
    this.logger = logger
    this.token = null
    // 服务端策略（readOnly / allowScript），持久化在 state.json
    this.policy = { readOnly: false, allowScript: true }
    // 被控端状态
    this.tabs = []
    this.tabsAt = 0
    this.lastHeartbeat = null // { at, version, swAlive, attachedTabs }
    // 命令队列与在途
    this.queue = [] // 待派发命令（含 deadline）
    this.pending = new Map() // id -> { resolve, reject, timer, tabId, type }
    this.inFlight = new Set() // 正在等待结果的 tabId（null 命令不入此集合）
    this.waiters = new Set() // 长轮询挂起的 poll 请求
    this.ws = null // 主通道 WebSocket（扩展侧连接）；断线自动回落 poll
    this.lastWsMsgAt = 0 // 最近一次 WS 入站消息时间（stale 判定用）
    this.wss = null
    this.ackedCmd = { ts: 0, seq: 0 } // 扩展确认已消费的最大命令 id（单调，"<ts36>.<seq36>"）
    this.cmdSeq = 0
    // ref 映射：tabId -> Map(ref -> { backendDOMNodeId, at })
    this.snapshotRefs = new Map()
    // 审计日志（环形）
    this.audit = []
    this.dataDir = path.join(
      process.env.DSH_HOME ?? path.join(process.env.HOME ?? '/tmp', '.dsh'),
      'plugins-data',
      'dsh-remote-browser',
    )
    this.stateFile = path.join(this.dataDir, 'state.json')
  }

  /* ---------------- 持久化与 token ---------------- */

  init() {
    fs.mkdirSync(this.dataDir, { recursive: true })
    try {
      const raw = JSON.parse(fs.readFileSync(this.stateFile, 'utf8'))
        if (raw?.token && typeof raw.token === 'string') this.token = raw.token
        if (raw?.policy && typeof raw.policy === 'object') {
          if (typeof raw.policy.readOnly === 'boolean') this.policy.readOnly = raw.policy.readOnly
          if (typeof raw.policy.allowScript === 'boolean') this.policy.allowScript = raw.policy.allowScript
        }
    } catch {
      /* 首次启动无状态文件，属正常 */
    }
    if (!this.token) this.rotateToken()
    // 超时收割定时器：单例，空闲时开销可忽略
    this.reaper = setInterval(() => this.reapExpired(), 1_000)
    if (this.reaper.unref) this.reaper.unref()
  }

  dispose() {
    clearInterval(this.reaper)
    if (this.wsPing) clearInterval(this.wsPing)
    try { this.ws?.close(1001, 'plugin disposing') } catch { /* ignore */ }
    try { this.wss?.close() } catch { /* ignore */ }
    for (const [, p] of this.pending) {
      clearTimeout(p.timer)
      p.reject(new RbError('SHUTDOWN', '插件正在卸载'))
    }
    this.pending.clear()
    for (const w of this.waiters) w.resolve({ commands: [], shuttingDown: true })
    this.waiters.clear()
  }

  rotateToken() {
    this.token = crypto.randomBytes(32).toString('base64url')
    this.persist()
    return this.token
  }

  revokeToken() {
    this.token = null
    this.persist()
  }

  persist() {
    try {
      fs.mkdirSync(this.dataDir, { recursive: true })
      fs.writeFileSync(this.stateFile, JSON.stringify({ token: this.token, policy: this.policy }, null, 2))
    } catch (err) {
      this.logger?.error?.('rb', `token 持久化失败：${err?.message ?? err}`)
    }
  }

  /** 更新服务端策略（配对页面板调用）。 */
  setPolicy(patch = {}) {
    if (typeof patch.readOnly === 'boolean') this.policy.readOnly = patch.readOnly
    if (typeof patch.allowScript === 'boolean') this.policy.allowScript = patch.allowScript
    this.persist()
    this.auditPush({ dir: 'policy', readOnly: this.policy.readOnly, allowScript: this.policy.allowScript })
    return { ...this.policy }
  }

  /**
   * 服务端策略拦截：被拦命令在这里抛错、不进入队列（零副作用，不下发到浏览器）。
   *  - readOnly=true：拒绝一切写操作类命令（navigate/click/type/press/hover/scroll/
   *    evaluate/cdp/emulate/dialog）；读操作（snapshot/list_tabs/screenshot/wait/info/
   *    console_log/network_log/network_clear/pdf）保留。
   *  - allowScript=false：单独拒绝脚本执行（evaluate 命令，及经 cdp 透传的
   *    Runtime.evaluate / Runtime.callFunctionOn——rb_evaluate 走的就是后者）。
   */
  enforcePolicy(type, method) {
    const isEval = type === 'evaluate' ||
      (type === 'cdp' && /^Runtime\.(evaluate|callFunctionOn)/.test(String(method ?? '')))
    if (isEval && !this.policy.allowScript) {
      throw new RbError('BLOCKED_BY_POLICY',
        '已被服务端策略拦截：allowScript=false 拒绝脚本执行类命令。请在配对页打开「允许脚本执行（allowScript）」后重试')
    }
    if (WRITE_TYPES.has(type) && this.policy.readOnly) {
      throw new RbError('BLOCKED_BY_POLICY',
        `已被服务端策略拦截：readOnly=true 拒绝写操作类命令（${type}）。请在配对页关闭「只读模式（readOnly）」后重试`)
    }
  }

  /** 校验：Authorization Bearer 或 X-Remote-Browser-Token（常数时间比较）。
   *  未配置 token 时直接放行——信任入口（Caddy/反代 Basic Auth）已完成鉴权；
   *  插件路由不独立监听端口，只能经 DSH 主服务到达。 */
  checkAuth(req) {
    if (!this.token) return true
    let presented = ''
    const auth = String(req.headers?.authorization ?? '').trim()
    const m = /^Bearer\s+(.+)$/i.exec(auth)
    if (m) {
      presented = m[1]
    } else {
      presented = String(req.headers?.['x-remote-browser-token'] ?? '').trim()
    }
    if (!presented) return false
    const a = Buffer.from(presented)
    const b = Buffer.from(this.token)
    if (a.length !== b.length) return false
    return crypto.timingSafeEqual(a, b)
  }

  /* ---------------- 审计 ---------------- */

  auditPush(entry) {
    this.audit.push({ ts: new Date().toISOString(), ...entry })
    if (this.audit.length > AUDIT_CAP) this.audit.splice(0, this.audit.length - AUDIT_CAP)
  }

  summarize(value, cap = 240) {
    if (value === undefined || value === null) return ''
    try {
      const text = typeof value === 'string' ? value : JSON.stringify(value)
      return text.length > cap ? text.slice(0, cap) + `…(+${text.length - cap})` : text
    } catch {
      return '[unserializable]'
    }
  }

  /* ---------------- 命令队列 ---------------- */

  /** Agent 工具入口：入队一条命令并等待结果。不连接时快速失败，不挂死。 */
  async call({ tabId = null, type, method, params = {}, timeoutMs } = {}) {
    if (!this.token) throw new RbError('NO_TOKEN', '尚未生成配对 token，请先打开 /remote-chrome-extension 配对页')
    const stale = !this.lastHeartbeat || Date.now() - this.lastHeartbeat.at > HEARTBEAT_FRESH_MS
    if (stale) {
      throw new RbError('NOT_CONNECTED', '被控端扩展未连接（无近期心跳）。请在被控浏览器检查扩展的 options 配置与连接状态')
    }
    this.enforcePolicy(type, method)
    const id = `cmd_${Date.now().toString(36)}_${(++this.cmdSeq).toString(36)}`
    const effective = Math.min(timeoutMs ?? DEFAULT_TIMEOUTS[type] ?? 15_000, 300_000)
    this.auditPush({ dir: 'out', id, tabId, type, method, params: this.summarize(params) })
    const promise = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        if (tabId !== null) this.inFlight.delete(tabId)
        this.dropQueued(id)
        reject(new RbError('TIMEOUT', `命令超时（${effective}ms）：${type}。可能原因：被控端断线、目标 tab 已关闭、页面无响应`))
      }, effective)
      this.pending.set(id, { resolve, reject, timer, tabId, type })
    })
    this.queue.push({ id, tabId, type, method, params, at: Date.now() })
    this.wakePollers()
    try {
      const result = await promise
      this.auditPush({ dir: 'in', id, ok: true, result: this.summarize(result) })
      return result
    } catch (err) {
      this.auditPush({ dir: 'in', id, ok: false, error: err.message })
      throw err
    }
  }

  dropQueued(id) {
    const i = this.queue.findIndex((c) => c.id === id)
    if (i >= 0) this.queue.splice(i, 1)
  }

  reapExpired() {
    const now = Date.now()
    // 排队但从未派发的命令超时（一般不会发生，timeout 在 call 里兜底，此处只是提前清理）
    for (const c of [...this.queue]) {
      if (now - c.at > 300_000) this.dropQueued(c.id)
    }
    // ref 映射 TTL
    for (const [tabId, map] of this.snapshotRefs) {
      for (const [ref, info] of map) {
        if (now - info.at > SNAPSHOT_TTL_MS) map.delete(ref)
      }
      if (!map.size) this.snapshotRefs.delete(tabId)
    }
  }

  /**
   * 长轮询领命令。挂住至多 POLL_WAIT_MS；只派发"该 tab 当前无在途命令"的命令，
 * 保证 per-tab FIFO 串行（§2.3）。ack 先于派发处理：裁剪扩展确认已消费的命令。
   * ack 形如 "<ts36>.<seq36>"（扩展回传已消费的最大命令 id 的数值分解）。
   */
  poll(ack) {
    this.noteAck(ack)
    this.auditPush({ dir: 'poll', waiters: this.waiters.size, queued: this.queue.length })
    let cancelFn = null
    const promise = new Promise((resolve) => {
      const attempt = () => {
        const out = []
        const now = Date.now()
        for (const c of [...this.queue]) {
          // 派发后未 ack 不出队：在投递窗口内跳过（防重复下发），超窗重投（SW 被杀导致丢响应时自愈）
          if (c.sentAt && now - c.sentAt < REDELIVER_MS) continue
          if (c.tabId !== null && this.inFlight.has(c.tabId)) continue
          out.push(this.deliveryShape(c))
          c.sentAt = now
          if (out.length >= 16) break
        }
        return out
      }
      const immediate = attempt()
      if (immediate.length || this.shuttingDown) return resolve({ commands: immediate, acked: this.ackedCmd })
      const waiter = {
        resolve: (v) => {
          clearTimeout(waiter.timer)
          this.waiters.delete(waiter)
          resolve(v)
        },
        timer: setTimeout(() => {
          this.waiters.delete(waiter)
          resolve({ commands: attempt(), acked: this.ackedCmd })
        }, POLL_WAIT_MS),
      }
      waiter.cancel = () => {
        clearTimeout(waiter.timer)
        this.waiters.delete(waiter)
        resolve({ commands: [], acked: this.ackedCmd })
      }
      waiter.timer.unref?.()
      this.waiters.add(waiter)
      cancelFn = () => waiter.cancel()
    })
    // 供路由层在客户端断开时撤销 waiter（防僵尸 poller 抢命令）
    promise.cancel = () => cancelFn?.()
    return promise
  }

  /* ---------------- WebSocket 主通道 ---------------- */

  /**
   * 挂到共享 http.Server 的 upgrade 事件（DSH webServer 不暴露原始 server，
   * 从任一请求的 req.socket.server 反查——扩展的 poll/heartbeat 必然先到一次）。
   * 仅处理 path === WS_PATH，token 走查询串（浏览器 WebSocket 不能自定义头）。
   */
  attachWsServer(rawServer) {
    if (!rawServer || this.wss) return false
    const wss = new WebSocketServer({ noServer: true })
    // 关键：接管服务器上全部 upgrade 监听器做统一分发。若只是 prepend 自己的
    // 监听器，DSH web 自带的 upgrade 处理器会在我们成功握手后接着跑，把连接销毁
    // （实测症状：ws connected 与 closed 同毫秒出现，客户端 1s 循环重连）。
    const others = rawServer.listeners('upgrade').slice()
    rawServer.removeAllListeners('upgrade')
    rawServer.on('upgrade', (req, socket, head) => {
      const url = new URL(req.url ?? '/', 'http://x')
      if (url.pathname !== WS_PATH) {
        // 不归本插件管的 upgrade（如其它功能自用的）原样交还原监听器
        for (const fn of others) {
          try { fn.call(rawServer, req, socket, head) } catch { /* ignore */ }
        }
        return
      }
      const presented = String(url.searchParams.get('token') ?? '')
      const ok = !this.token || (
        presented.length === this.token.length &&
        crypto.timingSafeEqual(Buffer.from(presented), Buffer.from(this.token))
      )
      if (!ok) {
        socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n')
        socket.destroy()
        return
      }
      wss.handleUpgrade(req, socket, head, (ws) => this.onWsOpen(ws))
    })
    this.wss = wss
    this.auditPush({ dir: 'ws', note: 'upgrade handler attached' })
    return true
  }

  /** 单连接模型：新连接顶掉旧连接（扩展只有一个实例）。 */
  onWsOpen(ws) {
    try { this.ws?.close(4000, 'replaced') } catch { /* ignore */ }
    this.ws = ws
    this.auditPush({ dir: 'ws', note: 'connected' })
    if (!this.wsPing) {
      this.wsPing = setInterval(() => {
        try { this.ws?.ping() } catch { /* ignore */ }
      }, WS_PING_MS)
      this.wsPing.unref?.()
    }
    ws.on('message', (data) => {
      this.lastWsMsgAt = Date.now() // 任何回包都刷新活性（stale 判定用）
      let msg
      try { msg = JSON.parse(String(data)) } catch {
        this.auditPush({ dir: 'ws', note: 'msg-unparseable', bytes: String(data).length })
        return
      }
      this.auditPush({ dir: 'ws', note: 'msg', type: msg.type ?? (msg.id && 'ok' in msg ? 'result(legacy)' : '?'), id: msg.id ?? undefined })
      try {
        // 兼容无 type 的旧扩展回包：带 id 且 ok 字段存在即按 result 处理
        if (msg.type === 'result' || (!msg.type && typeof msg.id === 'string' && 'ok' in msg)) this.submitResult(msg)
        else if (msg.type === 'tabs') this.reportTabs(msg.tabs)
        else if (msg.type === 'heartbeat') this.heartbeat(msg.info)
        // ack 已并入 result/tabs/heartbeat 的 ack 字段（noteAck）
      } catch (err) {
        this.logger?.warn?.('rb', `ws 消息处理失败：${err?.message ?? err}`)
      }
    })
    ws.on('close', () => {
      if (this.ws === ws) {
        this.ws = null
        this.auditPush({ dir: 'ws', note: 'closed' })
      }
    })
    ws.on('error', () => { /* close 事件随后必到，此处仅防 uncaught */ })
  }

  /**
   * 把待派发命令经 WS 推给扩展；WS 不在线时返回 false，由调用方回落 poll 长轮询。
   * 派发即记 sentAt（与 poll 同一套"未 ack 不出队 + 超窗重投"语义）。
   */
  /**
   * 下发形状兼容：cdp 类命令的 method 放在信封顶层，但扩展 0.3.5 的
   * dispatch 只解构 {id,tabId,type,params} 会丢掉 method，导致 HANDLERS.cdp
   * 报「非法 CDP method: undefined」。这里把 method 收编进 params（新版扩展
   * 兼容两种形状，旧扩展只认 params 内嵌）。
   */
  deliveryShape(c) {
    const params = c.type === 'cdp' && c.method != null && c.params?.method == null
      ? { method: c.method, params: c.params }
      : c.params
    return { id: c.id, tabId: c.tabId, type: c.type, method: c.method, params }
  }

  wsDispatch() {
    if (!this.ws || this.ws.readyState !== 1) return false
    const out = []
    const now = Date.now()
    for (const c of [...this.queue]) {
      if (c.sentAt && now - c.sentAt < REDELIVER_MS) continue
      if (c.tabId !== null && this.inFlight.has(c.tabId)) continue
      out.push(this.deliveryShape(c))
      c.sentAt = now
      if (out.length >= 16) break
    }
    if (!out.length) return true // WS 在线但无命令：也算派发成功，不必唤醒 pollers
    try {
      const payload = JSON.stringify({ type: 'commands', commands: out, acked: this.ackedCmd })
      this.ws.send(payload)
      this.auditPush({ dir: 'ws', note: 'sent', bytes: payload.length, ids: out.map((c) => c.id) })
      // MV3 SW 挂起后 socket 可能仍显示 open（陈旧 wsOnline）：命令发进黑洞。
      // 4s 内没收到任何回包（result/heartbeat/pong 会更新 lastWsMsgAt）→ 判定陈旧，
      // 主动断开并回落 poll。正常情况下扩展毫秒级回 result，不会触发。
      const sock = this.ws
      setTimeout(() => {
        if (this.ws !== sock || sock.readyState !== 1) return
        if (Date.now() - this.lastWsMsgAt < WS_STALE_MS) return
        this.auditPush({ dir: 'ws', note: 'stale (no reply in 4s), closing' })
        try { sock.close(4001, 'stale') } catch { /* ignore */ }
        try { sock.terminate() } catch { /* ignore */ }
        this.wakePollers()
      }, WS_STALE_MS)
      return true
    } catch {
      return false
    }
  }

  wakePollers() {
    // WS 主通道优先；在线则命令即时推送，不惊动 pollers
    if (this.wsDispatch()) return
    // 只派给最新注册的 waiter（最后注册的最可能是活连接；僵尸 waiter 靠自身 25s 计时器过期）
    for (const w of [...this.waiters].reverse()) {
      const out = []
      const now = Date.now()
      for (const c of [...this.queue]) {
        if (c.sentAt && now - c.sentAt < REDELIVER_MS) continue
        if (c.tabId !== null && this.inFlight.has(c.tabId)) continue
        out.push(this.deliveryShape(c))
        c.sentAt = now
        if (out.length >= 16) break
      }
      if (out.length) w.resolve({ commands: out, acked: this.ackedCmd })
    }
  }

  /** 记录扩展 ack（"<ts36>.<seq36>"），裁剪已消费命令。 */
  noteAck(ack) {
    if (typeof ack !== 'string') return
    const m = /^(\d+)\.(\d+)$/.exec(ack)
    if (!m) return
    const ts = Number(m[1])
    const seq = Number(m[2])
    if (ts > this.ackedCmd.ts || (ts === this.ackedCmd.ts && seq > this.ackedCmd.seq)) {
      this.ackedCmd = { ts, seq }
      const bound = `cmd_${ts.toString(36)}_${seq.toString(36)}`
      for (const c of [...this.queue]) {
        if (compareCmdId(c.id, bound) <= 0) this.dropQueued(c.id)
      }
    }
  }

  /** 扩展回传结果。未知/超时 id 返回 known:false（迟到结果丢弃）。 */
  submitResult({ id, ok, result, error, elapsedMs, ack } = {}) {
    this.noteAck(ack)
    const p = this.pending.get(id)
    if (!p) return { known: false }
    clearTimeout(p.timer)
    this.pending.delete(id)
    if (p.tabId !== null) this.inFlight.delete(p.tabId)
    if (ok) p.resolve(result ?? {})
    else p.reject(new RbError('EXTENSION_ERROR', error || '被控端执行失败（未提供错误详情）'))
    this.wakePollers()
    return { known: true }
  }

  /* ---------------- 被控端状态上报 ---------------- */

  reportTabs(tabs) {
    if (!Array.isArray(tabs)) throw new RbError('BAD_TABS', 'tabs 必须是数组')
    this.tabs = tabs.slice(0, 100)
    this.tabsAt = Date.now()
    return { count: this.tabs.length }
  }

  heartbeat(info = {}) {
    this.lastHeartbeat = {
      at: Date.now(),
      version: String(info.version ?? 'unknown'),
      swAlive: Boolean(info.swAlive ?? true),
      reason: String(info.reason ?? ''),
      attachedTabs: Array.isArray(info.attachedTabs) ? info.attachedTabs.map(Number) : [],
    }
    return { ok: true }
  }

  connected() {
    return Boolean(this.lastHeartbeat && Date.now() - this.lastHeartbeat.at < HEARTBEAT_FRESH_MS)
  }

  /* ---------------- 快照格式化（§4：AX 树 → ref 文本） ---------------- */

  /**
   * 扩展回传的 AX 节点数组 [{ axNodeId, role, name, value, backendDOMNodeId, ignored, childIds, url }]
   * 格式化为紧凑行文本 "role "name" ref=eN"，并为每个可交互节点登记 ref → backendDOMNodeId。
   */
  formatSnapshot(tabId, payload) {
    const nodes = Array.isArray(payload?.nodes) ? payload.nodes : []
    const byId = new Map(nodes.map((n) => [n.axNodeId, n]))
    const roots = nodes.filter((n) => {
      // 近似根：没有任何其它节点把它列为 child
      return !nodes.some((p) => Array.isArray(p.childIds) && p.childIds.includes(n.axNodeId))
    })
    const lines = []
    const refs = new Map()
    let seq = 0
    const emit = (node, depth) => {
      if (!node || node.ignored) return
      const role = String(node.role ?? '')
      const name = String(node.name ?? '').trim()
      const interactive = INTERACTIVE_ROLES.has(role)
      const textish = TEXT_ROLES.has(role) && name
      if (interactive || textish) {
        const ref = `e${++seq}`
        if (node.backendDOMNodeId != null) {
          refs.set(ref, { backendDOMNodeId: node.backendDOMNodeId, at: Date.now() })
        } else if (node.selector) {
          // DOM 兜底节点：无 backendNodeId，ref 点击回落到 css selector
          refs.set(ref, { selector: node.selector, at: Date.now() })
        }
        const bits = [role]
        if (name) bits.push(`"${name.slice(0, 80)}"`)
        if (node.value != null && String(node.value).trim() && interactive) {
          bits.push(`value="${String(node.value).slice(0, 60)}"`)
        }
        if (role === 'link' && node.url) bits.push(node.url.slice(0, 100))
        if (node.backendDOMNodeId == null && node.selector) bits.push(`sel=${node.selector.slice(0, 70)}`)
        else if (node.backendDOMNodeId == null) bits.push('(无坐标)')
        lines.push(`${'  '.repeat(Math.min(depth, 6))}${bits.join(' ')} ref=${ref}`)
      }
      for (const childId of node.childIds ?? []) emit(byId.get(childId), depth + 1)
    }
    for (const root of roots) emit(root, 0)
    this.snapshotRefs.set(tabId, refs)
    return {
      url: payload?.url ?? null,
      title: payload?.title ?? null,
      text: lines.join('\n') || '(无可交互节点)',
      refCount: seq,
      staleAfter: Date.now() + SNAPSHOT_TTL_MS,
    }
  }

  /** rb_click 类工具把 ref 解析为定位参数：AX 节点 → backendNodeId，DOM 兜底节点 → css selector。 */
  resolveRef(tabId, ref) {
    const map = this.snapshotRefs.get(tabId)
    const hit = map?.get(ref)
    if (!hit) {
      throw new RbError('REF_STALE', `ref ${ref} 在 tab ${tabId} 上不可用（快照过期或页面已跳航）。请重新执行 rb_snapshot`)
    }
    return hit.backendDOMNodeId != null ? { backendNodeId: hit.backendDOMNodeId } : { selector: hit.selector }
  }
}

/** 命令 id 排序：cmd_<ts36>_<seq36>，字符串前缀比较对同 ms 的 seq 也成立（等长补齐不保证，直接拆解比较）。 */
export function compareCmdId(a, b) {
  const pa = /^cmd_([0-9a-z]+)_([0-9a-z]+)$/.exec(a)
  const pb = /^cmd_([0-9a-z]+)_([0-9a-z]+)$/.exec(b)
  if (!pa || !pb) return a < b ? -1 : a > b ? 1 : 0
  const ta = parseInt(pa[1], 36)
  const tb = parseInt(pb[1], 36)
  if (ta !== tb) return ta - tb
  const sa = parseInt(pa[2], 36)
  const sb = parseInt(pb[2], 36)
  return sa - sb
}

// options 页：DSH 地址 + token 存 chrome.storage.local，测试连接用 WS 握手探测（主通道同路径）。
const $ = (id) => document.getElementById(id)
const statusEl = $('status')

function setStatus(ok, text) {
  statusEl.className = ok ? 'ok' : 'bad'
  statusEl.textContent = text
}

async function load() {
  const { baseUrl = '', token = '', basicUser = '', basicPass = '' } = await chrome.storage.local.get(['baseUrl', 'token', 'basicUser', 'basicPass'])
  $('baseUrl').value = baseUrl
  $('token').value = token
  $('basicUser').value = basicUser
  $('basicPass').value = basicPass
}

async function saveNow() {
  await chrome.storage.local.set({
    baseUrl: $('baseUrl').value.trim().replace(/\/+$/, ''),
    token: $('token').value.trim(),
    basicUser: $('basicUser').value.trim(),
    basicPass: $('basicPass').value,
  })
}

$('save').onclick = async () => {
  await saveNow()
  setStatus(true, '已保存，service worker 将自动重连')
}

$('test').onclick = async () => {
  await saveNow()
  setStatus(true, '测试中…')
  try {
    const { baseUrl, token } = await chrome.storage.local.get(['baseUrl', 'token'])
    if (!baseUrl) throw new Error('地址为空')
    if (!token) throw new Error('token 为空')
    // WS 握手探测：DSH 0.3.0 请求源栅栏会 403 带 chrome-extension:// Origin 的
    // HTTP 请求，HTTP heartbeat 探测已不可用；WS upgrade 不经 HTTP 分发不受限，
    // 且 WS 本就是扩展的主通道——直接验证主通道最真实。
    await new Promise((resolve, reject) => {
      let sock
      const timer = setTimeout(() => { try { sock?.close() } catch { /* ignore */ } ; reject(new Error('握手超时（地址不可达或入口鉴权未放行）')) }, 10_000)
      try {
        sock = new WebSocket(baseUrl.replace(/^http/i, 'ws').replace(/\/+$/, '') + '/remote-browser-api/ws?token=' + encodeURIComponent(token))
      } catch (err) { clearTimeout(timer); reject(err); return }
      sock.onopen = () => { clearTimeout(timer); try { sock.close() } catch { /* ignore */ } ; resolve() }
      sock.onclose = (ev) => { clearTimeout(timer); reject(new Error(ev.code === 1002 || ev.code === 1015 ? '握手被拒绝（token 无效？）' : `连接被关闭（code ${ev.code}）`)) }
      sock.onerror = () => { /* close 事件随后到，统一在那边报错 */ }
    })
    setStatus(true, '连接成功：WS 主通道握手通过，token 有效')
  } catch (err) {
    setStatus(false, `连接失败：${err.message}`)
  }
}

load()

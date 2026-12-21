// options 页：DSH 地址 + token 存 chrome.storage.local，测试连接用 WS 握手探测（主通道同路径）。
const $ = (id) => document.getElementById(id)
const statusEl = $('status')

function setStatus(ok, text) {
  statusEl.className = ok ? 'ok' : 'bad'
  statusEl.textContent = text
}

async function load() {
  const { baseUrl = '', token = '' } = await chrome.storage.local.get(['baseUrl', 'token'])
  $('baseUrl').value = baseUrl
  $('token').value = token
}

async function saveNow() {
  await chrome.storage.local.set({
    baseUrl: $('baseUrl').value.trim().replace(/\/+$/, ''),
    token: $('token').value.trim(),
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
    // 探测交由 background SW 执行：与主通道同网络环境（凭据缓存/无弹窗）。
    // options 页自己开 WS 会在 401 挑战时弹 Basic 登录框（页面上下文特性）。
    const res = await chrome.runtime.sendMessage({ type: 'testConn' })
    if (!res?.ok) throw new Error(res?.detail || '探测无响应')
    setStatus(true, `连接成功：${res.detail}，token 有效`)
  } catch (err) {
    setStatus(false, `连接失败：${err.message}`)
  }
}

load()

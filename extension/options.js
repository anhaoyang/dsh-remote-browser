// options 页：DSH 地址 + token 存 chrome.storage.local，测试连接发一次 heartbeat。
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
    const { baseUrl, token, basicUser, basicPass } = await chrome.storage.local.get(['baseUrl', 'token', 'basicUser', 'basicPass'])
    if (!baseUrl) throw new Error('地址为空')
    const headers = { 'content-type': 'application/json' }
    if (basicUser) headers.authorization = 'Basic ' + btoa(`${basicUser}:${basicPass}`)
    else if (token) headers.authorization = `Bearer ${token}`
    if (token) headers['x-remote-browser-token'] = token
    const res = await fetch(baseUrl.replace(/\/+$/, '') + '/remote-browser-api/heartbeat', {
      method: 'POST',
      headers,
      body: JSON.stringify({ version: chrome.runtime.getManifest().version, swAlive: true, attachedTabs: [], reason: 'options-test' }),
    })
    const data = await res.json().catch(() => ({}))
    if (res.status === 401) throw new Error(data.message || 'token 无效或已吊销')
    if (!res.ok) throw new Error(data.message || `HTTP ${res.status}`)
    setStatus(true, '连接成功：token 有效，DSH 已收到心跳')
  } catch (err) {
    setStatus(false, `连接失败：${err.message}`)
  }
}

load()

// popup：列出本浏览器全部标签页及可调试状态、当前 attach 状态（来自 SW 内存）。
const $ = (id) => document.getElementById(id)
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]))

const NON_DEBUGGABLE = ['chrome://', 'edge://', 'about:', 'devtools://', 'view-source:', 'chrome-extension://', 'https://chromewebstore.google.com', 'https://chrome.google.com/webstore']

async function render() {
  const { baseUrl = '' } = await chrome.storage.local.get('baseUrl')
  const tabs = await chrome.tabs.query({})
  // 向 SW 询问 attach 状态（SW 可能休眠：休眠时视为无 attach）
  let attached = []
  try {
    const state = await chrome.runtime.sendMessage({ type: 'getState' })
    attached = state?.attachedTabs ?? []
  } catch { /* SW 未响应即无 attach */ }

  $('conn').innerHTML = baseUrl
    ? '<span class="ok">已配置</span>：' + esc(baseUrl) + (attached.length ? `（attach 中 ${attached.length} 个 tab）` : '（未 attach 任何 tab）')
    : '<span class="bad">未配置</span>：请先在设置里填 DSH 地址与配对 token'

  // 被控开关：状态存 chrome.storage.local.locked（locked=true 即被控关闭），读不出按关闭（fail-closed）
  const { locked: storedLock } = await chrome.storage.local.get('locked')
  const isOff = storedLock !== false // true=被控关闭
  const ctlBtn = $('ctlBtn')
  ctlBtn.textContent = isOff ? '⏻ 开启被控' : '⏻ 关闭被控'
  ctlBtn.className = isOff ? 'off' : 'on'
  ctlBtn.title = isOff ? '当前拒绝一切远程控制命令，点击开启被控' : '当前允许 DSH 控制本浏览器，点击关闭被控'
  ctlBtn.onclick = async () => {
    await chrome.storage.local.set({ locked: isOff ? false : true })
    render()
  }

  const rows = tabs.slice(0, 30).map((t) => {
    const url = t.url ?? t.pendingUrl ?? ''
    const dbg = url && !NON_DEBUGGABLE.some((p) => url.startsWith(p))
    const icon = attached.includes(t.id) ? '●' : dbg ? '✓' : '✗'
    return `<tr><td>${icon}</td><td>${esc(t.title?.slice(0, 40) || '(无标题)')}<div class="url">${esc(url.slice(0, 60))}</div></td></tr>`
  })
  $('tabs').innerHTML = rows.join('') || '<tr><td colspan="2">(无标签页)</td></tr>'
  document.querySelectorAll('td .url').forEach((el) => {
    el.onclick = () => { /* 仅展示，不做导航 */ }
  })
}

render()

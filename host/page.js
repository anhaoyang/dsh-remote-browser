/**
 * /remote-chrome-extension 配对页（单文件 HTML，无构建链）。
 *
 * 面板数据经同源 fetch 取自 /api/remote-browser/panel/*（插件不发 CORS 头，
 * 外域页面读不到响应）。展示：token、连接状态、标签清单、审计日志。
 */

const ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }
const escapeHtml = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ESC[c])

export function pairingPageHtml(origin = '') {
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>remote-chrome-extension 配对</title>
<style>
  :root { color-scheme: light dark; }
  body { font: 14px/1.6 system-ui, sans-serif; max-width: 860px; margin: 0 auto; padding: 24px 16px; }
  h1 { font-size: 20px; } h2 { font-size: 16px; margin-top: 28px; }
  .card { border: 1px solid #8884; border-radius: 10px; padding: 16px; margin-top: 12px; }
  code.token { word-break: break-all; background: #8882; padding: 2px 6px; border-radius: 6px; }
  button { padding: 4px 12px; border-radius: 8px; border: 1px solid #8886; cursor: pointer; }
  .status { font-weight: 600; }
  .ok { color: #1a7f37; } .bad { color: #c62828; }
  table { width: 100%; border-collapse: collapse; font-size: 12.5px; }
  th, td { border-bottom: 1px solid #8883; padding: 4px 6px; text-align: left; vertical-align: top; }
  .muted { opacity: .65; font-size: 12.5px; }
  .warn { border-left: 4px solid #e6a700; padding: 6px 10px; background: #e6a7001a; border-radius: 4px; margin-top: 10px; }
  .row { display: flex; gap: 12px; align-items: baseline; flex-wrap: wrap; }
  #audit { table-layout: fixed; }
  #audit td, #audit th { word-break: break-all; }
  #audit .c-t, #audit .c-d, #audit .c-b { white-space: nowrap; }
  #audit .c-m { opacity: .65; font-size: 12px; }
  #audit td { line-height: 1.45; }
</style>
</head>
<body>
<h1>remote-chrome-extension · 远程浏览器控制配对</h1>
<p class="muted">被控端 = 你浏览器里装的 <a href="https://github.com/anhaoyang/dsh-remote-browser/releases/latest" target="_blank" rel="noopener">Chrome 扩展（remote-chrome-extension）</a>。在扩展 options 页填入本页的 token 即完成配对。</p>
<div id="httpWarn"></div>

<div class="card">
  ${origin ? `<div class="row" style="margin-bottom:8px"><span>服务地址：</span><code class="token" id="origin">${escapeHtml(origin)}</code><button id="copyOrigin">复制</button></div>` : ''}
  <div class="row"><span>配对 token：</span><code class="token" id="token">加载中…</code>
    <button id="copy">复制</button><button id="rotate">重新生成</button><button id="revoke">吊销</button></div>
  <p class="muted">吊销后扩展下一次轮询立即 401 断开；重新生成会使旧 token 立即失效。</p>
</div>

<div class="card">
  <h2 style="margin-top:0">连接状态</h2>
  <div class="row"><div id="status" class="status" style="flex:1">…</div><button id="probe">刷新</button></div>
  <div id="hbDetail" class="muted"></div>
</div>

<div class="card">
  <h2 style="margin-top:0">安全策略（服务端拦截，零副作用）</h2>
  <div class="row">
    <label><input type="checkbox" id="readOnly"> 只读模式 readOnly（拒绝 navigate/click/type/press/hover/scroll/evaluate/cdp/emulate/dialog 等写操作，读操作保留）</label>
  </div>
  <div class="row">
    <label><input type="checkbox" id="allowScript"> 允许脚本执行 allowScript（关闭后单独拒绝 rb_evaluate / Runtime.evaluate 类命令）</label>
  </div>
  <p class="muted">被拦命令在插件服务端即拒绝、不下发到浏览器，错误码 <code>blocked_by_policy</code>。策略持久化，重启生效保留。</p>
</div>

<div class="card">
  <h2 style="margin-top:0">被控端标签清单</h2>
  <table id="tabs"><thead><tr><th>tabId</th><th>标题</th><th>URL</th><th>可调试</th></tr></thead><tbody></tbody></table>
</div>

<div class="card">
  <h2 style="margin-top:0">审计日志（最近 100 条）</h2>
  <p class="muted">rb_evaluate / rb_cdp 是任意执行面，所有命令均在此留痕（时间、tab、类型、参数摘要）。</p>
  <table id="audit"><colgroup><col style="width:118px"><col style="width:44px"><col style="width:44px"><col style="width:150px"><col></colgroup>
    <thead><tr><th>时间</th><th>方向</th><th>tab</th><th>类型</th><th>摘要</th></tr></thead><tbody></tbody></table>
</div>

<script>
var $ = function (id) { return document.getElementById(id) }
function esc (s) { return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
  return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c] }) }

async function refresh () {
  try {
    var res = await fetch('/api/remote-browser/panel/state', { cache: 'no-store' })
    if (!res.ok) throw new Error('HTTP ' + res.status)
    var s = await res.json()
    $('token').textContent = s.token || '(已吊销)'
    var fresh = s.connected
    $('status').innerHTML = fresh
      ? '<span class="ok">● 已连接</span>'
      : '<span class="bad">○ 未连接</span>'
    var hb = s.lastHeartbeat
    $('hbDetail').textContent = hb
      ? ('上次心跳 ' + new Date(hb.at).toLocaleTimeString() + ' · 扩展版本 ' + esc(hb.version)
        + ' · SW 存活 ' + (hb.swAlive ? '是' : '否') + ' · 已 attach ' + (hb.attachedTabs || []).length + ' 个 tab')
      : '扩展从未连上'
    var tb = document.querySelector('#tabs tbody'); tb.innerHTML = ''
    for (var t of (s.tabs || [])) {
      var tr = document.createElement('tr')
      tr.innerHTML = '<td>' + esc(t.id) + '</td><td>' + esc(t.title) + '</td><td>' + esc(t.url) +
        '</td><td>' + (t.debuggable ? '是' : '否（' + esc(t.reason || '内部页') + '）') + '</td>'
      tb.appendChild(tr)
    }
var ab = document.querySelector('#audit tbody'); ab.innerHTML = ''
    for (var a of (s.audit || []).slice(-100).reverse()) {
      var tr2 = document.createElement('tr')
      tr2.innerHTML = '<td class="c-t">' + esc(a.ts && !isNaN(new Date(a.ts)) ? new Date(a.ts).toLocaleString('sv-SE', { hour12: false }) : String(a.ts ?? '')) + '</td><td class="c-d" title="' + (a.dir === 'out' ? '下发命令' : '返回结果') + '">' +
        (a.dir === 'out' ? '→' : '←') + '</td><td class="c-b">' + esc(a.tabId == null ? '系统' : a.tabId) +
        '</td><td class="c-m">' + esc(a.type || '') + (a.method ? ' / ' + esc(a.method) : '') +
        '</td><td class="muted">' + esc(a.ok === false ? ('失败: ' + (a.error || '')) : (a.params || a.result || '')) + '</td>'
      ab.appendChild(tr2)
    }
    $('readOnly').checked = Boolean(s.policy && s.policy.readOnly)
    $('allowScript').checked = s.policy ? s.policy.allowScript !== false : true
  } catch (e) {
    $('status').innerHTML = '<span class="bad">状态获取失败：' + esc(e.message) + '</span>'
  }
}
$('readOnly').onchange = $('allowScript').onchange = async function () {
  await fetch('/api/remote-browser/panel/policy', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ readOnly: $('readOnly').checked, allowScript: $('allowScript').checked }),
  })
  refresh()
}
$('probe').onclick = async function () {
  var btn = $('probe')
  btn.disabled = true; btn.textContent = '探测中…'
  try {
    var res = await fetch('/api/remote-browser/panel/probe', { method: 'POST', cache: 'no-store' })
    if (!res.ok) throw new Error('HTTP ' + res.status)
    var r = await res.json()
    if (r.error) throw new Error(r.error)
  } catch (e) {
    alert('探活失败：' + e.message)
  }
  btn.disabled = false; btn.textContent = '刷新'
  refresh()
}
$('copy').onclick = async function () {
  try { await navigator.clipboard.writeText($('token').textContent); $('copy').textContent = '已复制' }
  catch { window.getSelection().selectAllChildren($('token')) }
  setTimeout(function () { $('copy').textContent = '复制' }, 1500)
}
const co = $('copyOrigin')
if (co) co.onclick = async function () {
  try { await navigator.clipboard.writeText($('origin').textContent); co.textContent = '已复制' }
  catch { window.getSelection().selectAllChildren($('origin')) }
  setTimeout(function () { co.textContent = '复制' }, 1500)
}
$('rotate').onclick = async function () {
  if (!confirm('重新生成 token？旧 token 立即失效，扩展需重新填写。')) return
  await fetch('/api/remote-browser/panel/token/rotate', { method: 'POST' }); refresh()
}
$('revoke').onclick = async function () {
  if (!confirm('吊销 token？扩展将立即断开。')) return
  await fetch('/api/remote-browser/panel/token/revoke', { method: 'POST' }); refresh()
}
if (location.protocol !== 'https:' && !['localhost', '127.0.0.1'].includes(location.hostname)) {
  $('httpWarn').innerHTML = '<div class="warn">当前经由明文 HTTP 访问：token 与命令内容均可被链路中间人窃听。公网使用请务必经 HTTPS 反代。</div>'
}
refresh()
setInterval(refresh, 5000)
</script>
</body>
</html>`
}

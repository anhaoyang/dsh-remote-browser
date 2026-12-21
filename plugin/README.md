# dsh-remote-browser

把**你自己的真实 Chrome**（带全部登录态）作为 DSH 的被控浏览器：MV3 扩展从浏览器主动出站连回插件（无入站端口、天然穿 NAT），Agent 通过 9 个 `rb_*` 工具驱动它。

主仓库与完整文档：[anhaoyang/dsh-remote-browser](https://github.com/anhaoyang/dsh-remote-browser)

## 预览

**被控端扩展 options 页**（填 DSH 地址 + token，一键测试连接）：

![扩展 options 配对页](../docs/images/options-page.png)

**DSH 侧边栏配对面板**（token 管理、连接状态、被控端标签清单）：

![DSH 配对面板](../docs/images/pairing-panel.png)

## 工具集

`rb_list_tabs` · `rb_navigate` · `rb_snapshot`（AX 树 + DOM 兜底）· `rb_click` / `rb_type` / `rb_press` / `rb_hover` / `rb_scroll`（真实输入事件）· `rb_evaluate` · `rb_screenshot` · `rb_cdp` · `rb_wait`

安装与配对步骤、已知限制、实战经验见主仓库 README。

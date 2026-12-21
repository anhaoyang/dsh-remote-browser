# dsh-remote-browser / remote-chrome-extension 详细设计方案

> 状态：设计稿 v1（2026-12-18）。代码未动工。控制端 = DSH 插件 dsh-remote-browser；被控端 = Chrome MV3 扩展 remote-chrome-extension。

## 0. 目标与定位

让任意位置的浏览器（用户真实 Chrome，带真实登录态）作为**被控端**接入装了本插件的 DSH 服务，Agent 通过插件暴露的工具驱动该浏览器。**不复用、不依赖 dsh-browser-cdp**，独立成插件。

与 dsh-browser-cdp 的本质差异：cdp 版是"DSH 容器内自己的浏览器，DSH 主动连 CDP 端口"；本方案是"用户浏览器，扩展主动外连 DSH"，服务器零端口暴露，天然穿 NAT。

## 1. 总体架构

```
用户 Chrome（任意网络）                    DSH 容器
┌─────────────────────────┐        ┌──────────────────────────────┐
│ remote-chrome-extension │        │ dsh-remote-browser 插件       │
│  MV3 service worker     │        │  (控制端)                     │
│  chrome.debugger        │◀──────▶│  ├ /api/remote-browser/* 端点 │
│  (per-tab CDP 客户端)    │ 出站HTTPS│  ├ 命令队列 + 结果缓存        │
└─────────────────────────┘        │  └ /remote-chrome-extension   │
                                   │    配对页(token 录入/状态)     │
                                   │  Agent 工具集 → bcdp 风格调用  │
                                   └──────────────────────────────┘
```

- DSH 插件 route 是纯 HTTP 体系（FetchHandler，无 WebSocket 升级面）→ **长轮询 + POST**，经反代零改动。
- 扩展全部为**出站 HTTPS** 请求，MV3 service worker 靠长轮询挂起保活。
- 配对页挂在 DSH 同源 `/remote-chrome-extension`，公网反代无需新增路由。

## 2. 协议设计（HTTP 端点）

### 2.1 端点清单

| 端点 | 方法 | 方向 | 说明 |
|---|---|---|---|
| `/api/remote-browser/poll` | GET(长轮询) | 扩展→DSH | 领命令。挂住至多 25s，有命令立即返回；空转返回 `{commands: [], nextCursor}` |
| `/api/remote-browser/result` | POST | 扩展→DSH | 回传命令结果（JSON；截图/帧为 base64） |
| `/api/remote-browser/tabs` | POST | 扩展→DSH | 上报标签清单（chrome.tabs.query 等价 /json/list） |
| `/api/remote-browser/frame` | POST | 扩展→DSH | screencast 预览帧，覆盖式缓存只留最新 |
| `/api/remote-browser/heartbeat` | POST | 扩展→DSH | 每 30s 心跳：版本、active tab、attach 状态 |
| `/remote-chrome-extension` | GET | 人→DSH | 配对页：生成/展示 token、连接状态、已上报标签列表 |

### 2.2 鉴权

- 所有 `/api/remote-browser/*` 要求 `Authorization: Bearer <token>`。
- token 在配对页生成（随机 32 字节、DSH 侧持久化），扩展侧 options 页填一次存 `chrome.storage.local`。
- token 可吊销（配对页按钮），吊销后 poll 立即 401。
- 传输层安全依赖 DSH 入口已有 HTTPS（公网经反代）；纯局域网 HTTP 需在配对页明示风险。

### 2.3 命令信封

```jsonc
// poll 返回的命令
{ "id": "cmd_01H...", "tabId": 123, "type": "cdp", "method": "Runtime.evaluate", "params": {...}, "timeoutMs": 15000 }
// result 回传
{ "id": "cmd_01H...", "ok": true, "result": {...}, "error": null, "elapsedMs": 210 }
```

- 命令队列语义：**每 tab 一个 FIFO 队列**，串行执行（chrome.debugger 单命令本就需串行避免竞态）；不同 tab 可并行。
- 超时：插件侧为每条命令定超时，超时后标记失败并丢弃迟到结果。
- 幂等/去重：命令 id 由插件生成，扩展执行前不查重（长轮询可能重复下发同一条——用 `ack` 游标：扩展在 result 里带回已消费的最大 id，插件从此裁剪队列）。
- 断线重连：poll 失败按指数退避重试（1s/2s/4s…上限 30s）；service worker 被杀由下一轮 alarm/长轮询自然唤醒；重连后先 heartbeat + tabs 再入循环。

## 3. Agent 工具集（插件暴露给 DSH）

| 工具 | 说明 |
|---|---|
| `rb_list_tabs` | 列出被控端全部标签页 |
| `rb_navigate` | 指定 tab 跳转 URL，等待加载完成 |
| `rb_snapshot` | **页面结构快照**（核心，见 §4） |
| `rb_click` / `rb_type` / `rb_press` / `rb_hover` / `rb_scroll` | 按 ref 或 selector 操作，底层 Input 域真实事件 |
| `rb_evaluate` | 页面上下文执行 JS（白名单风险见 §6） |
| `rb_screenshot` | 整页/可视区/元素截图（PNG/JPEG base64） |
| `rb_cdp` | 原始 CDP 命令透传（escape hatch） |
| `rb_wait` | 等元素/等 URL/等网络空闲 |

## 4. 页面感知：结构快照为主，截图为辅

**确认：用结构化快照确认页面，不用"截图让 agent 看图"。** 理由：快照 token 便宜、带稳定 ref、可精确回填操作；截图只用于视觉验证（布局、验证码、Canvas）。

两层实现，优先级从高到低：

1. **首选 `Accessibility.getFullAXTree`（CDP）**：返回带 `axNodeId` 的语义树（role/name/value），操作时 `Input.dispatchMouseEvent` 前用 `DOM.getBoxModel` 或 AX node 的 `backendDOMNodeId → DOM.getBoxModel` 拿坐标。这是 Playwright aria-snapshot 同源思路，token 最省、最稳。
   - 快照压缩格式：`button "登录" ref=e12` 式行文本，仅展开到可交互节点 + 关键文本；`filter` 参数（只看 `link|button|textbox|…`）。
2. **兜底 `DOMSnapshot.captureSnapshot`**（AX 树缺失的页面，如大量自绘 canvas 应用）：拿全量 DOM + layout 文本，插件侧过滤出可交互元素再下发。

快照 → 操作闭环：`rb_snapshot` 返回 ref → agent 引用 ref 调 `rb_click(ref)`；插件把 ref 解析为 backendNodeId 缓存在命令上下文里（短 TTL，页面跳航后失效要求重拍快照）。

## 5. chrome.debugger 能力边界（被控端能做到哪一步）

**能做：**
- CDP 大部分域：Page（导航/截图/screencast）、Runtime（evaluate）、DOM、Input（鼠标/键盘真实事件，过简单风控优于 JS 注入）、Network（抓包/拦截/改写）、Emulation（设备模拟/地理位置）、Accessibility、DOMSnapshot、DOMDebugger（断点类一般用不上）。
- 多 tab 并行（每 tab 独立 attach）。
- cookie/storage 读取（Network.getAllCookies / Runtime.evaluate）。

**做不到 / 受限：**
1. **黄色横幅**："XX 已开始调试此浏览器"常驻，用户点"取消"即断开 → 扩展需监听 detach 事件自动重连，并把状态报给 DSH。
2. **chrome:// 页、Chrome Web Store、其他扩展页**：不可 attach；`chrome.tabs` 可列出但命令会失败，需明确报错而非挂死。
3. **单 tab 单 attach**：同一 tab 若用户自己开着 DevTools（或另一扩展占用 debugger），attach 冲突 → 报错并提示关 DevTools。
4. **文件上传/下载**：`DOM.setFileInputFiles` 可以塞文件（需扩展侧能拿到文件——从 DSH 传 base64 或本地路径受限）；下载可用 `Browser.setDownloadBehavior` 落到用户下载目录但取不回来（大文件回传不现实，返回保存路径）。
5. **MV3 生命周期**：service worker 约 30s 无事件即被杀 → 长轮询本身保活，另加 `chrome.alarms` 30s 兜底；attach 的 session 在 SW 死亡后失效需重 attach。
6. **窗口级**：可多窗口，`chrome.windows` 管理；不能控制浏览器 chrome UI 本身（书签栏、设置页等）。

## 6. 安全设计

- token 是唯一凭据：不落对话、不入 git；泄露即吊销轮换。
- `rb_evaluate` 与 `rb_cdp` 是任意执行面：默认开启但所有命令**入审计日志**（时间、tab、method、params 摘要），配对页可查；可选"仅允许 Method 白名单"开关。
- 默认**只上报、不自动操作**用户未点"连接"的 tab；扩展 popup 提供"本 tab 允许被控"开关（默认当前 tab 需用户允许一次，带 token 的配对设备可豁免——参照 fastbrowse 的 token 免确认模式）。
- 暴露面：仅 DSH 入口一处鉴权；不加任何匿名端点。

## 7. 已知限制的处置

| 限制 | 处置 |
|---|---|
| 黄条被取消 | debugger.onDetach → 指数退避重 attach，状态上报，工具返回明确错误 |
| chrome:// 不可调 | tabs 清单标记 `debuggable:false`，工具调用直接报错 |
| 公网延迟/带宽 | screencast 帧率自适应（默认 2fps、JPEG q50、≤720p），仅 rb_screenshot 用原图 PNG |
| 反代超时 | 长轮询挂 25s < 常见反代 60s 超时 |

## 8. 现有项目调研（2026-12-18 检索）

**架构几乎同款（扩展 + 轮询/桥 + agent 工具）——可参考实现：**
- [devdroid](https://pypi.org/project/devdroid/)：扩展 ↔ Bridge API（`/api/poll` + `/api/execute` 长轮询），125+ 工具，CDP 桥。**与我们协议设计同构**，值得对照其命令信封与工具划分。
- [krawlify-relay](https://hub.docker.com/r/kamenarov/krawlify-relay)：扩展 attach `chrome.debugger` 经 WebSocket 把 CDP 管给本地 relay，scraper 用 `puppeteer.connect`——证明"扩展当 CDP 管道"成熟可行。
- [browser-controller](https://raw.githubusercontent.com/compnew2006/browser-controller/HEAD/README.md)：多 agent 共控真实浏览器、per-tab 队列与隔离——印证 §2.3 的 per-tab FIFO 设计。
- [BrowserPilot](https://chromewebstore.google.com/detail/browserpilot/nkdpdhpjphikdhjpangaalkpgemcjjfb)（商店上架）与 [Pagewright](https://chromewebstore.google.com/detail/pagewright-%E2%80%93-ai-browser-c/okaikhpiadgbeglkkkkbijanhpebbgdf)（商店上架，a11y 快照 + ref 点击，与本方案 §4 思路一致）：证明商店层面此品类可过审。
- [playwriter](https://github.com/remorses/playwriter)：扩展 + MCP，Playwright 语义操作。
- [modcdp](https://pypi.org/project/modcdp/)：多路由 CDP（含 chrome_debugger 通道）。
- [fastbrowse 的调研文档](https://github.com/agent-labs-dev/fastbrowse/blob/9d1a0b45537430872b8c63b59d5f6644eec9676f/docs/research/extension-prior-art.md)：系统对比了 browser-use 等为什么没有扩展，含 token 免确认模式。

**结论：无现成项目能直接用**——它们都是"本地桥（127.0.0.1）+ MCP"形态，服务在用户本机；我们需要的是"远端 DSH 是控制端、扩展主动外连"，桥的位置和协议面都不同。但：命令协议抄 devdroid 的成熟度、页面感知抄 Pagewright 的 a11y-ref 模式、配对免确认抄 fastbrowse，可以省大量试错。**此品类在商店有先例，上架可行。**

## 9. 实施计划

1. **M1 协议与配对**（插件骨架 + 配对页 + 扩展骨架 + poll/result/heartbeat 打通，能报 tabs）
2. **M2 页面感知与操作**：rb_snapshot（AX 树）+ click/type/navigate/wait
3. **M3 截图与预览流**：rb_screenshot + /frame screencast
4. **M4 透传与加固**：rb_cdp、审计日志、重连加固、evaluate 白名单开关
5. **M5 验收**：局域网 + 公网（反代）双通道实测；黄条取消恢复、SW 被杀恢复、chrome:// 报错路径

估量：插件 ~500 行、扩展 ~400 行，无构建链（扩展用 ES module 原生写法）。

## 10. 已拍板决策（2026-12-19 用户确认）

- [x] evaluate/cdp 透传：**方案 A——默认全开 + 审计日志**（每条命令记录时间/tab/method/params 摘要，配对页可查；不做白名单）
- [x] 预览流（/frame screencast）：**不做**。用户本地浏览器可直接看，DSH 侧仅按需 rb_screenshot；/frame 端点从协议中移除
- [x] 文件上传：**不做**程序化上传（DOM.setFileInputFiles 不实现），上传控件由用户在被控浏览器手动操作，agent 负责其余步骤

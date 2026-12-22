# remote-chrome-extension / dsh-remote-browser

远程浏览器控制：把**你自己的真实 Chrome**（带全部登录态）作为被控端，接入装了 `dsh-remote-browser` 插件的 DSH 服务。Agent 通过插件暴露的 `rb_*` 工具驱动这个浏览器。

```
你的 Chrome（任意网络）                DSH 容器
┌───────────────────────┐      ┌──────────────────────────┐
│ remote-chrome-extension│      │ dsh-remote-browser 插件    │
│  MV3 service worker    │◀────▶│  WS + /api/remote-browser/*│
│  chrome.debugger       │ 出站 │  命令队列 + 审计日志        │
│  (per-tab CDP 客户端)   │ WSS  │  /remote-chrome-extension │
└───────────────────────┘      │  Agent rb_* 工具           │
                                └──────────────────────────┘
```

- 全部流量由扩展**主动出站**发起（WS 常驻 + 长轮询兜底），服务器零端口暴露，天然穿 NAT。
- 不依赖 dsh-browser-cdp；协议与实现均为独立新写。

## 预览

**被控端扩展 options 页**（填 DSH 地址 + token，一键测试连接）：

![扩展 options 配对页](assets/options-page.png)

**DSH 侧边栏配对面板**（token 管理、连接状态、被控端标签清单）：

![DSH 配对面板](assets/pairing-panel.png)

## 目录

- 仓库根 — DSH 插件 dsh-remote-browser 包（控制端；`host/service.js` 为核心，`index.js` 为 rb_* 工具定义；包根 = 仓库根，支持 npm / git 直接安装）
- `extension/` — Chrome MV3 扩展 remote-chrome-extension（被控端，v0.2.5）
- `docs/DESIGN.md` — 详细设计方案

## 安装：能不能不动 DSH 配置和 Caddy，装完就能用？

**能。本插件对 DSH 配置和反向代理都是零侵入的：**

| 依赖项 | 是否需要改 | 说明 |
|---|---|---|
| DSH cordis 配置 | ❌ 不动 | 插件是标准 DSH 插件，走「插件 → 添加插件」安装，无任何 cordis.patch 必改项 |
| Caddy / 反向代理 | ❌ 不动 | 插件的 WS 挂在 **DSH 自身 webServer** 的 upgrade 事件上（与 GUI 同端口），Caddy 只需本来就放行 DSH 的那一条反代即可，WebSocket 升级请求原样透传（实测 `dsh.anhaoyang.com` 域名下 WS 通道 21ms 往返） |
| 新开端口 | ❌ 不需要 | 没有独立监听端口 |
| Chrome 扩展 | ✅ 装一次 | Chrome 扩展必须手动加载（浏览器安全模型决定，任何方案都绕不开），加载后填一次 DSH 地址 + token |
| 客户端面板 | ✅ 自动 | 状态面板会以「远程浏览器」标签出现在**会话右侧边栏**的「+」里（需 DSH 版本支持 `sidebarRightTabs`；旧版回退左侧栏 tab） |

唯一的一次性手工步骤：`chrome://extensions` 开发者模式加载扩展 + 填 DSH 地址和 token。

### 安装步骤

1. **安装 DSH 插件**（三选一）：
   - npm（发布后推荐）：`pnpm --dir <profile> add dsh-remote-browser` 或 `plugin_manager` 传包名；
   - GitHub（包根即仓库根，支持 git 协议）：`pnpm add github:anhaoyang/dsh-remote-browser`（国内镜像源同步延迟时加 `--registry=https://registry.npmjs.org/` 或直接走 git）；
   - 本地目录：DSH → 插件管理 → 添加，指向本仓库根目录（或 `plugin_manager` 传 `link:<本目录>`）。本地目录安装为链接方式，依赖不自动安装，需先在仓库根执行 `npm install` 装好 `ws`。

   安装后自动注册 `/remote-chrome-extension`（配对页）与 `/api/remote-browser/*`（扩展通道，Bearer 鉴权）。
2. **安装 Chrome 扩展**：解压 `remote-chrome-extension.tar.gz`（或直接指向 `extension/` 目录）→ `chrome://extensions` → 开发者模式 → 「加载已解压的扩展程序」。
3. **配对**：打开 DSH 的 `/remote-chrome-extension` 配对页复制 token → 扩展 options 页填 DSH 地址 + token → 「测试连接」→ 配对页 5 秒内变「● 已连接」并列出标签清单。

## 配对与安全

- token 首次打开配对页自动生成，持久化在 `plugins-data/dsh-remote-browser/state.json`；可随时「重新生成 / 吊销」，吊销后扩展下一次轮询即 401。
- `rb_evaluate` / `rb_cdp` 是任意执行面，每条命令入审计日志（配对页可查）。公网访问 DSH 时务必走 HTTPS（反代已有 Basic Auth 即可）。

## Agent 工具集

| 工具 | 说明 |
|---|---|
| `rb_list_tabs` | 列出被控端全部标签页（含 debuggable 标记） |
| `rb_navigate` | tab 跳转 URL，等加载完成，**并置顶该标签页**（用户可见） |
| `rb_snapshot` | AX 树结构快照（核心感知，产出 ref）；AX 树 3s 内仍未构建时**自动回落 DOM 扫描**（抖音/百度等重 SPA 实测可用），兜底节点以 `sel=<css>` 形式给出，rb_click 经 selector 定位 |
| `rb_click` / `rb_type` / `rb_press` / `rb_hover` / `rb_scroll` | 按 ref 或 selector 的真实输入事件；selector 命中零尺寸元素时自动上溯有尺寸祖先（抖音弹层实测可用） |
| `rb_evaluate` | 页面主世界执行 JS（v0.2.3 新增，含异常透出） |
| `rb_screenshot` | 整页/可视区/元素截图（base64 dataUrl） |
| `rb_cdp` | 原始 CDP 透传（审计） |
| `rb_wait` | 等 URL/元素/文本/网络空闲 |

## 实战经验（2026-12-21 抖音实测沉淀）

1. **弹层/浮层必须真实鼠标事件**：`element.click()` 对抖音 IM 弹层无效且 rect 全 0；用 `rb_click`（CDP Input 域真实鼠标）即可。
2. **重 SPA 快照耐心**：AX 树构建可能 2-3s，扩展已内置轮询 + DOM 兜底；若 `rb_snapshot` 仍空，用 `rb_cdp` 发 `Runtime.evaluate` 读 `document.body.innerText`。
3. **ref 过期**：页面跳航/重渲染后 ref 失效会明确报 `REF_STALE`，重拍快照即可。

## 已知限制

1. **黄色调试横幅**：attach 后页面常驻"XX 已开始调试此浏览器"横幅；用户点「取消」即 detach —— 扩展监听 `onDetach`，下一次命令自动重 attach。
2. **chrome:// 内部页 / Web Store / 扩展页**：不可 attach；`rb_list_tabs` 标记 `debuggable:false`，对这些 tab 调用其它工具会在 attach 前直接报错。
3. **DevTools 冲突**：同一 tab 只能挂一个 debugger；用户开着 DevTools 时 attach 报"被其它调试客户端占用"。
4. **MV3 生命周期**：service worker 约 30s 无事件即被杀 —— WS 常驻 + 长轮询兜底保活，另有 30s `chrome.alarms` 心跳；SW 重启后自动恢复。
5. **文件上传/下载不做**：上传控件由用户在被控浏览器手动操作。
6. **命令重复下发**：极端情况下长轮询可能重复投递，扩展以已执行 id 集合去重；SW 被杀后集合清零，click 类有极小重复点击概率。
7. **登录/验证码由人完成**：Agent 只能在旁等待接手，不得代填密码/验证码。

## 版本历史

- **0.2.7**（2026-12-21）：扩展改为纯 WS：移除 HTTP 心跳/长轮询/结果回传回落（SW fetch 遇入口 401 挑战会浮 Basic 登录弹窗，根除）；WS 离线时心跳静默跳过、结果回传丢弃（服务端超时兜底）。
- **0.2.6**（2026-12-21）：仓库新增 GitHub Actions Release 工作流：推送 v* 标签自动校验三处版本一致、打 tarball 并发 GitHub Release。
- **0.2.6**（2026-12-21）：「测试连接」探测改由 background SW 执行（options 页上下文开 WS 遇 401 挑战会弹 Basic 登录框；SW 上下文与主通道同环境静默处理）。
- **0.2.5**（2026-12-21）：options 移除「入口 Basic 用户名/密码」字段（WS 主通道不使用；入口鉴权由浏览器缓存凭据自动携带）。「测试连接」改 WS 握手探测。
- **0.2.4**（2026-12-21）：心跳/标签页上报改走 WS 主通道优先（DSH 0.3.0 请求源栅栏会 403 带 chrome-extension:// Origin 的 HTTP 请求；WS upgrade 不经 HTTP 分发不受影响），HTTP 仅作 WS 掉线回落。
- **0.2.3**（2026-12-21）：`rb_evaluate` 命令实现；`rb_snapshot` AX 空树 DOM 兜底（带 css selector，服务端 ref→selector 解析）；selector 定位零尺寸元素自动上溯祖先；navigate/click/type 自动置顶标签页。
- **0.2.2**：WS 通道结果包带 `type:'result'`（服务端兼容无 type 旧包）；快照 ref 映射留服务端。
- **0.2.1**：WS 通道打通（服务端 21ms 往返），长轮询降级兜底。

## 未尽事项

- `rb_screenshot` 的 base64 目前以 JSON 文本返回给 agent，未走图片附件通道。
- 多浏览器实例接入未支持（单连接模型：新连接顶掉旧连接）。

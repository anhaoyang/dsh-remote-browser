# dsh-remote-browser

**Chrome 扩展 + DeepSeek Harness 插件，让 AI Agent 远程操控你的真实浏览器。**

不是无头浏览器，不是 Puppeteer——是你的**真实 Chrome**，带着你的登录态、你的 cookies。而且它不要求和 DSH 在同一台机器：扩展从浏览器**主动出站**连回 DSH 插件，天然穿 NAT、零入站端口。AI 通过 `rb_*` 工具驱动标签页，你可以在屏幕上看到每一步操作。

```
你的 Chrome（任意网络）                DSH 服务（云端/容器）
┌───────────────────────┐      ┌──────────────────────────┐
│ remote-chrome-extension│      │ dsh-remote-browser 插件    │
│  MV3 service worker    │◀────▶│  WS + /api/remote-browser/*│
│  chrome.debugger       │ 出站 │  命令队列 + 审计日志        │
│  (per-tab CDP 客户端)   │ WSS  │  /remote-chrome-extension │
└───────────────────────┘      │  Agent rb_* 工具           │
                                └──────────────────────────┘
```

## 这是什么

- **DSH 插件**（本仓库根）：跑在 DSH 里的控制端。注册 `/remote-chrome-extension` 配对页、`/api/remote-browser/*` 扩展通道，并向 Agent 暴露 19 个 `rb_*` 浏览器工具。
- **Chrome 扩展**（`extension/`）：跑在你浏览器里的被控端。用 `chrome.debugger`（CDP）驱动标签页，主动出站连接插件。

和两类常见方案的定位差异：

| | 本项目 | dsh-browser-cdp / browser-control 类（本机桥） | Playwright / Puppeteer MCP |
|---|---|---|---|
| 浏览器 | 你的真实 Chrome（全登录态） | 你的真实 Chrome（全登录态） | 自动下载的独立实例 |
| 跨机器/穿 NAT | ✅ 扩展出站 WSS，零端口暴露 | ❌ 桥只监听本机 localhost | — |
| 依赖 | 无需 Node 运行时在浏览器侧 | 需要桥进程 | 需要 npx / uvx |

一句话：**要让 AI 用"你自己的"浏览器干活，且浏览器不在 DSH 那台机器上（比如家里的电脑 + 云端 DSH），用本项目。**

## 安装

### 1. 安装 DSH 插件（三选一）

```bash
# npm（发布后推荐）
pnpm add dsh-remote-browser

# GitHub 直装（包根 = 仓库根）
pnpm add github:anhaoyang/dsh-remote-browser
```

或本地目录：DSH → 插件管理 → 添加，指向本仓库根目录。⚠️ 本地目录安装是**链接方式**，依赖不自动安装，需先在仓库根 `npm install`（唯一运行时依赖 `ws`）。

> npm 新版本发布后，国内镜像源同步有延迟；撞上 `ERR_PNPM_NO_MATCHING_VERSION` 时加 `--registry=https://registry.npmjs.org/` 走官方源。

安装后自动注册配对页与扩展通道，对 DSH 配置和反向代理**零侵入**（WS 挂在 DSH 自身 webServer 上，与 GUI 同端口）。

### 2. 安装 Chrome 扩展（30 秒）

下载 Release 里的 `remote-chrome-extension-*.zip` → 解压到固定文件夹（别删）→ Chrome 打开 `chrome://extensions` → 开发者模式 → 「加载已解压的扩展程序」。

### 3. 配对

1. 打开 DSH 的 `/remote-chrome-extension` 配对页，复制 token；
2. 扩展 options 页填 DSH 地址 + token → 「测试连接」；
3. 配对页 5 秒内变「● 已连接」并列出标签清单。

之后对 Agent 说自然语言即可，它会自动调用 `rb_*` 工具。

## 基本原理

```
你说一句话 → Agent 调用 rb_* 工具 → DSH 插件（命令队列）
      → WS 下发 → Chrome 扩展（chrome.debugger / CDP）→ 真实浏览器执行 → 结果原路返回
```

关键设计：

- **全部流量由扩展主动出站**：WS 常驻 + 长轮询兜底（MV3 service worker 约 30s 无事件即被杀，靠 WS + `chrome.alarms` 心跳保活，SW 重启自动恢复）。服务器零端口暴露，天然穿 NAT。
- **per-tab CDP 客户端**：扩展按需对单个标签页 attach `chrome.debugger`，用完 detach；命令带 ack 游标去重，per-tab FIFO 队列保序。
- **感知靠 AX 树**：`rb_snapshot` 走 Chrome 无障碍树产出带 ref 的交互树；AX 树 3 秒未构建时自动回落 DOM 扫描（重 SPA 实测可用），兜底节点以 `sel=<css>` 给出。
- **操作靠真实输入事件**：点击/输入/按键走 CDP Input 域真实鼠标键盘事件（`element.click()` 对弹层无效）。
- **零侵入部署**：WS 挂在 DSH 自身 webServer 的 upgrade 事件上，不需要新端口、不需要改反代。
- **审计**：每条命令入审计日志（配对页可查最近 500 条）。

## 工具清单

| 工具 | 功能 |
|---|---|
| `rb_list_tabs` | 列出被控端全部标签页（含 debuggable 标记） |
| `rb_navigate` | tab 跳转 URL，等加载完成，**并置顶该标签页**（用户可见） |
| `rb_snapshot` | 页面结构快照（核心感知，产出 ref）；AX 树优先，3s 未构建自动回落 DOM 扫描 |
| `rb_click` / `rb_type` / `rb_press` / `rb_hover` / `rb_scroll` | 按 ref 或 selector 的真实输入事件；selector 命中零尺寸元素时自动上溯有尺寸祖先 |
| `rb_evaluate` | 页面主世界执行任意 JS（任意执行面，每条入审计日志） |
| `rb_screenshot` | 整页/可视区/元素截图（base64 dataUrl） |
| `rb_cdp` | 原始 CDP 命令透传（escape hatch，覆盖 rb_* 未覆盖的能力） |
| `rb_wait` | 等 URL / 元素出现 / 文本包含 / 网络空闲 |
| `rb_console_log` | 抓取标签页 console 日志（CDP attach 期间收集，环形缓冲） |
| `rb_network_log` / `rb_network_clear` | 抓取 HTTP 请求/响应记录（方法/状态码/URL）；配套清缓冲 |
| `rb_info` | 浏览器 UA / 扩展版本 / 连接状态（排障先跑） |
| `rb_dialog` | 原生弹窗应答策略 accept / dismiss / manual（默认） |
| `rb_emulate` | 设备视口切换 mobile / desktop / 自定义宽高 |
| `rb_pdf` | 当前页导出 PDF（base64 dataUrl） |

## 配对与安全

- token 首次打开配对页自动生成，持久化在 `plugins-data/dsh-remote-browser/state.json`；可随时「重新生成 / 吊销」，吊销后扩展下一次轮询即 401。
- `rb_evaluate` / `rb_cdp` 是任意执行面，每条命令入审计日志。公网访问 DSH 时务必走 HTTPS（反代已有 Basic Auth 即可）。
- 登录/验证码由人完成：Agent 只能在旁等待接手，不代填密码/验证码。

## 已知限制

1. **黄色调试横幅**：attach 后页面常驻「XX 已开始调试此浏览器」横幅；用户点「取消」即 detach——扩展监听 `onDetach`，下一次命令自动重 attach。
2. **chrome:// 内部页 / Web Store / 扩展页**不可 attach；`rb_list_tabs` 标记 `debuggable:false`。
3. **DevTools 冲突**：同一 tab 只能挂一个 debugger；用户开着 DevTools 时 attach 报「被其它调试客户端占用」。
4. **文件上传/下载不做**：上传控件由用户在被控浏览器手动操作。
5. **多浏览器实例未支持**：单连接模型，新连接顶掉旧连接。

## 开发

- `docs/DESIGN.md` — 详细设计方案
- `docs/CHANGELOG.md` — 版本历史
- 发版：三处版本号对齐（根 `package.json` / `extension/manifest.json`），推 `v*` 标签，GitHub Actions 自动打扩展 zip 并发 Release。

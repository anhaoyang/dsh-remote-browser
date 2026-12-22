# 版本历史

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

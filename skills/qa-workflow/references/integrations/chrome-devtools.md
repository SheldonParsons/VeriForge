# Chrome DevTools 与无界面执行

强烈推荐 Chrome DevTools MCP，任何相关操作默认专用 headless Chrome，保留截图、快照和证据；只有用户明确要求时才显式。登录、验证码或上传困难不自动授权切到可见模式，不接管日常浏览器。

需要此能力且已获相应接入／执行授权时，由 Agent 检查宿主、实际工具与配置、Node／npm／Chrome 依赖；缺失则帮助按可信官方来源安装和配置，已有连接直接复用。不能把全局开关或服务名含 headless 当运行模式证明。

官方入口：[Chrome DevTools MCP](https://github.com/ChromeDevTools/chrome-devtools-mcp)、[配置](https://github.com/ChromeDevTools/chrome-devtools-mcp/blob/main/docs/configuration.md)。安装时核对当前要求和真实参数，记录实际版本；批次固定版本，更新后重新检查适用性。

显式启用 headless，使用本任务专用临时或持久目录，保留已有配置。临时目录关闭后的登录态不保证恢复；已有可见实例不会因传入 headless 自动转换。模式不明先停止对应页面动作，继续独立工作。

资源占用时核对归属，不删除他人锁或结束不明进程。新隔离目录不会自动登录；SSO 登录本身是测点时执行真实认证和回跳，不能用登录态注入替代。

配置就绪后先做实际模式及最小只读检查，再进入用户授权的业务范围。文件上传路径需对浏览器所在机器可见，下载需核对实际文件；tool 返回已选文件或点击完成不等于业务成功。

优先宿主原生 MCP，保留工具权限和停止机制。当前 CLI 不会自动配置浏览器或转发 MCP；可用工具和用户范围明确后由 Agent 执行，不以文档中的方案冒充内置适配器。

## 多会话启动冲突

服务名相同不表示不同聊天共享同一个 MCP 服务进程。若多个服务进程启动 Chrome 时共用同一个用户目录，可能在新建标签前就遇到 profile 占用；此时 `new_page` 的 isolatedContext 不能解决底层启动冲突。

先按实际版本检查启动参数。支持时优先调用 `browser.profile.create` 为当前任务分配受管的临时 `--user-data-dir`（位于系统临时目录，`args_hint` 给出 `--headless --isolated --user-data-dir=...`），任务结束由 `browser.profile.cleanup` 仅清理本工具创建的临时目录；用 `browser.profile.list` 查看残留目录。保留原配置与其他会话的浏览器，不删除他人锁、不杀未知进程、不自动改成可见浏览器。

涉及辅助认证 Token 时，使用 `auth.session.acquire/status/release` 按账号串行加锁管理本机 `0600` 加密会话（区分 `api_prefix` 如 `Bearer` 与 `browser_prefix` 如 `bearer`，防并发刷新互踢）；SSO 或登录链路本身为测点时传入 `sso_under_test:true` 硬性禁止注入，必须走真实浏览器登录。独立实例需要重新核对登录身份。

记录实际 MCP 版本、启动模式、实例和临时文件位置。不要把本机 npm 缓存的绝对路径当成通用安装说明；在其他机器上按已安装包或可信官方安装入口重新解析。原生工具无法访问但允许启动独立 MCP 服务时，说明采用的接入方式与范围；不能据此声称所有宿主都已自动配置。

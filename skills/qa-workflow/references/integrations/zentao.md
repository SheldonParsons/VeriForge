# 禅道 API 方式

按项目的真实实例协议、认证和字段映射使用。默认 API 创建及关闭，用户另有明确方式时按其要求；方法约定不扩大本次 BUG 范围。本包未内置通用提单客户端，有合适现有工具时才在授权内执行。

已登录同源会话和独立 Token 是不同认证配置，分别核对身份及权限。同源会话承载 API 时仍遵守 headless；不导出 Cookie，不把 safeStorage 密文当密码，也不从旧样本复制公司对象 ID。

典型 v1 路由基线为：身份 GET user；Token POST tokens；图片 POST files；创建 POST products/{productId}/bugs；读取 GET bugs/{id}；补齐 PUT bugs/{id}；关闭 POST bugs/{id}/close。实际前缀、编码和支持字段按实例核对，不能失败后自动换 v2 重发。

旧实例中有同一认证会话、同一事务 uid 的 REST 上传与创建图片绑定经验，关闭曾使用 multipart comment + uid；这是适配线索，不是所有部署的保证。事务上下文从实际受控来源取得，不随机生成或复用用户正在编辑的表单 uid。

操作顺序（由 Agent 通过 `http.execute` + `bug.transition` 驱动，不要求用户手写配置或脚本）：
1. 核对本地稿（`bug.draft` / `bug.update`）、身份、必填字段映射及查重；
2. 取得独立事务 `uid`（`bug.transition` → `uid_acquired`）；
3. 用 `http.execute` 的 `multipart` 上传真实标注图（`files_uploaded`）；
4. 使用同 `uid` 表单/REST 单次建单，并立即 GET 回读全字段（`submitted`）；若“所属计划”等字段被接口静默丢弃，仅对同一单号单字段 PUT 补齐（`fields_patched`），绝不重复建单；
5. 用 `http.execute` 的 `no_store:true` + `expect_image:true` 绕缓存核验图片真实 Content-Type、解码宽高与 SHA-256（拒绝 HTTP 200 HTML 错页），通过后登记 `image_verified`；
6. 复验关闭时按实例要求优先用 `form` / `multipart` 传递 `uid` 与备注截图，先向用户预览简短备注与配图，获授权执行并回读后登记 `closed`。

验证图片区分文件上传、正式绑定、保存后可读取和有权限独立账号可见；仅 HTTP 200 可能是错误 HTML，需检查类型和解码等实际内容。独立可见性按首次接入、链路变化和用户要求核对，不继承上传者缓存结论。

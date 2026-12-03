# 调用约定

Node.js 20.19+；在 Skill 目录执行 `npm ci --omit=dev` 安装锁定依赖；`<skill>` 是包目录，`<workspace>` 是用户明确的工作目录。

```sh
node <skill>/scripts/qa.mjs --workspace <workspace> --request /path/to/request.json
```

也可从标准输入传入一个 JSON 对象。成功返回 ok:true；校验错误 ok:false、退出码 2；IO 错误退出码 3，先回读确认是否部分保存。普通请求不含口令、Cookie 或授权头；`secret.put` 的秘密仅通过受控本机标准输入传递。

只了解本包能力时可运行 `node <skill>/scripts/qa.mjs --capabilities`、`--version` 或 `--help`，或传入 `{"action":"capabilities"}`。这些信息模式无需 `--workspace` 或先安装依赖，不读取或创建用户工作空间；缺依赖时执行其他动作会返回 `DEPENDENCIES_MISSING` 与安装提示；`--request` 文件不存在返回 `REQUEST_FILE_NOT_FOUND`；`screenshot.annotate` 无需工作空间；其余命令明确指定目录。

## 通用字段

- action 为下表名称；项目级请求有 project；需求级请求同时有 project、requirement。
- 任务级写入有 task、actor。actor 是协作标签，不是宿主认证。
- 更新有最新读取的 expected_revision。创建固定对象使用修订 0，重复创建不会产生另一个同号对象。
- 标识为 1—64 位小写字母、数字、下划线或连字符；名称可中文。
- 回执时间为 UTC，展示给用户时按其时区转换。

## 接入、读取与状态

| action | 参数（? 表示可选） | 说明 |
| --- | --- | --- |
| capabilities | 无 | 只读本包版本与能力说明 |
| workspace.init | title, actor | 创建空间与维护者，已有空间不覆盖 |
| workspace.upgrade | actor, expected_revision, source_execution_stopped:true, note | 旧空间升级格式 3；活跃任务、未知操作或资源占用时拒绝，旧修订保留 |
| project.create | project, title, actor, systems?, coordinator? | systems 如 `{"client":"客户端"}` |
| requirement.create | project, requirement, title, actor, systems?, coordinator?, next? | 系统引用如 `[{"project":"orders","system":"client"}]` |
| list | project?, requirement?, query?, include_archived?, offset?, limit? | 元数据分页 |
| record.read | path, revision? | 读取回执中的相对路径或历史版本 |
| record.history | path, limit? | 查看可达历史 |
| resume | project, requirement, task?, offset?, limit? | 恢复摘要，检查分页和警告总数 |
| index.rebuild | 无 | 重建派生索引 |
| lock.inspect | 无 | 查看锁，不清除 |
| state.update | actor, project, requirement, expected_revision, stages?, next?, systems? | 协调者维护阶段 |
| requirement.archive | actor, project, requirement, archived, reason, expected_revision | 标记归档或重新开启 |
| summary.write | actor, project, requirement | 协调者生成摘要，不覆盖人工 README |

阶段：analysis/page_evidence/cases/review/execution/defects/retest/knowledge/closeout。review 保留旧资料及团队真实评审记录，不是新版必经关卡。状态：not_started/in_progress/ready_for_review/completed/blocked/skipped。completed、blocked、skipped 须说明 basis。

```json
{"action":"state.update","project":"orders","requirement":"12345","actor":"lead","expected_revision":1,"stages":{"analysis":{"status":"completed","basis":"已取得用户确认，依据见已保存结论"},"cases":{"status":"in_progress"}},"next":"补齐审批场景"}
```

仅在真实依据满足时使用，不能把示例文字当成业务确认。

## 共享

| action | 参数 | 说明 |
| --- | --- | --- |
| shared.publish | actor, shared, kind, title, projects, source, content, overridable_keys?, expected_revision? | kind 为 guidance/template/rule/capability/config；仅 config 允许覆盖字段 |
| shared.attach | actor, project, shared, revision, expected_revision, overrides? | expected_revision 对应项目记录；固定共享版本 |
| shared.resolve | project, shared?, include_content? | 展开正文须指定单个 shared，默认摘要 |

## 任务、资源与操作

以下操作均包含 project、requirement：

| action | 其他参数 | 说明 |
| --- | --- | --- |
| task.create | actor, task, owner, scope, run?, cases?, inputs?, context?, session_ref? | inputs 为来源快照标识列表；context 可保存 environment/build/roles/data_refs/systems；不创建真实会话 |
| task.pause | actor, task, note, expected_revision | 保存暂停与在途事项，不证明外部进程停止 |
| task.resume | actor, task, note, expected_revision | 明确继续；未知操作或场景冲突未解除时拒绝恢复 |
| task.finish | actor, task, status, note, expected_revision | closed/blocked 须先核实并释放资源；paused 按 task.pause 处理，不表示全通过 |
| task.transfer | actor, task, new_owner, previous_owner_stopped:true, note, expected_revision, session_ref? | 核实停止后记录交接 |
| resource.acquire | actor, task, resource | 返回资源修订，相同真实资源一致命名 |
| resource.release | actor, task, resource, expected_revision | 先处理未知操作 |
| operation.prepare / dispatch / resolve | （兼容旧工作空间，新流程统一使用下方 `action.*`） | 旧版操作日志，保留向后兼容 |

## 产物、结果和备份

| action | 参数 | 说明 |
| --- | --- | --- |
| artifact.import / artifact.import.batch | actor, project, requirement, artifact, source_path, purpose, sensitive?, task?（批量传 `items`） | 保存授权文件快照；已有标识不覆盖 |
| case.record / case.record.batch | actor, project, requirement, task, case, status, basis, evidence?, bugs?, expected_revision, case_title?（批量传 `items`） | passed/failed/blocked/not_run；格式 2 另支持 running/needs_verification/skipped/not_applicable。通过、失败、跳过、不适用须证据；首次 expected_revision=0 |
| case.sync / case.sync.batch | actor, project, requirement, task, case, receipt, expected_revision（批量传 `items`） | 任务负责人或协调者登记实际回执，receipt 是快照标识 |
| run.summary | project, requirement, run, retest_runs? | 用例与去重 BUG 分开统计；传 `retest_runs` 保留原失败并计算复验后有效结果 |
| backup.create | actor, destination, include_sensitive?, allow_partial? | 本地 ZIP，目标父目录存在且文件不存在，位于工作空间外 |
| backup.verify | archive | 校验清单、格式、摘要和快照关系 |
| backup.restore | archive, destination | 只恢复到新目录 |
| restore.activate | actor, source_execution_stopped:true, note, expected_revision | 在恢复目录调用，修订对应 `.qa/recovery.json` |

case.record 首次为 sync:pending。实际写回并回读 Mind 后保存回执，再 case.sync；不能以本地标记代替远端写入。

## 独立事实、交付物和遗留事项

以下写入需格式 3，仅由需求协调者维护，归档后须先明确重开；所有新建／更新使用 expected_revision（首次 0）。完整状态与例子见[记录与升级](workflow-records.md)。

| action | 主要参数 | 说明 |
| --- | --- | --- |
| workflow.record | project, requirement, actor, facts, expected_revision | 每项事实为 status/basis/evidence；只合并传入键，不自动更新阶段或发请求 |
| workflow.read | project, requirement, include_details? | 默认简洁摘要及证据数量；完整依据可显式展开。无记录返回 revision:0，不写文件 |
| deliverable.set | project, requirement, actor, deliverable, role, title, artifact, basis, expected_revision, status?, external_ref? | 固定已登记快照，status 为 draft/ready/superseded；外部引用不证明远端验证 |
| deliverable.list | project, requirement, role?, offset?, limit? | 交付物分页 |
| followup.record | project, requirement, actor, followup, title, status, basis, expected_revision, next?, evidence?, owner_ref? | open/waiting 要 next；done/cancelled 要证据；不通知责任人 |
| followup.list | project, requirement, include_completed?, offset?, limit? | 默认未完事项，返回全部状态数量 |

resume 追加 workflow、deliverables、followups；后两者用独立 deliverable_offset／followup_offset 翻页。新记录和历史纳入备份，旧版运行器会拒绝格式 3 空间；不要手改根标记降级。

`case_title` 在执行交付时必须与已固定的身份清单一致，旧记录缺少时交付核对会明确提示。

## 错误和边界

REVISION_CONFLICT 先比较新旧记录；RESOURCE_BUSY 继续独立工作；PENDING_WORK 回查原操作；EVIDENCE_REQUIRED 补实际证据；BACKUP_INCOMPLETE 核对缺口；RECOVERY_REVIEW 先核对恢复。细节见 [信息保全](preservation.md)。

同一空间的写入短时串行，读取可并行。HTTP 网络执行由独立命令处理；本版没有加密工作空间备份、定时执行或强制停止其他进程的能力。记录成功与实际业务成功分别判断。

## 候选版本新增入口

详见 [动作衔接](actions.md)、[主动补历史](context-bootstrap.md) 与 [凭据](privacy.md)。

| action | 主要参数 | 结果 |
| --- | --- | --- |
| project.configure | project, actor, integrations, expected_revision | 合并服务映射，不保存秘密 |
| context.plan | project, requirement, stage, question, interface_context? | 宿主只读调用建议 |
| context.record | project, requirement, actor, context, question, entries, expected_revision | 保留来源、范围、结论与快照 |
| context.read / context.brief | project, requirement, scope?（`requirement`/`project`）, query?, environment?, limit?, offset? | 摘要、冲突或背景文本；`scope:"project"` 可跨需求复用同项目已确认规则 |
| secret.put | actor, ref, scope, value, expected_revision | 加密保存，只回 metadata |
| secret.status / secret.list | actor, ref? | 不返回秘密原值 |
| action.prepare | project, requirement, task, actor, operation, provider, effect, resource, payload, authorization_basis | 固定输入与资源 |
| action.dispatch | 同一任务、operation、expected_revision | 返回待宿主实际执行的 host_call |
| action.record | 同一任务、operation、expected_revision、status、tool_result、note，写操作另需 effect_result/readback_artifact | 保存真实回执 |
| action.continue | 同一任务、operation、expected_revision、pending_reference、preview_artifact、user_confirmation、arguments | 原确认交互续接 |
| action.read | project, requirement, operation | 当前动作记录 |
| binding.set / binding.list | project, requirement；写入另需 actor,binding,carrier,artifact,locator,basis,expected_revision，case? | 场景与载体映射 |
| mind.plan / mind.plan.batch | 任务、operation、binding（或 `bindings` ≤20）、window_key、document_revision、authorization_basis | 基于通过/失败生成单节点或小批节点标记计划；`action.record` 回读自动校验零 `\uFFFD` 乱码 |
| sample.record / sample.list | project, requirement, actor, sample, entity_type, entity_id, environment, readonly_protected?, protection_reason?, exclusive?, t0_timestamp?, cleanup_status?, basis, expected_revision（列表支持 `scope:"project"`） | 活跃单据、精确时间起点 `T0` 与只读保护样本台账 |
| handoff.card | project, requirement | 只读生成 6 要素“30 秒交接卡片”（结构化 JSON + 紧凑 Markdown） |
| knowledge.write.plan | 任务、operation、tool、arguments、authorization_basis，early_write_basis? | 初始知识预览计划 |
| http.execute | 任务、operation、expected_revision、authorized:true，system?,role? | 实际受限 HTTP 调用与读回 |
| ui.module.register / read / list | 登记版本化 UI 契约（支持 `environments`/`roles` 多范围）、读取单个或按条件列出只读索引 | 优先复用高频只读查询/详情核对模块 |
| ui.plan | 任务、operation、module、parameters（支持整串与字符串内 `${param}`）、page_verified:true、page_evidence、authorization_basis | 生成宿主页面操作计划 |
| screenshot.annotate | input, output, annotations（支持防重叠布局、中英文折行、小控件序号圆标）, redactions?, synthetic? | PNG、标注清单及摘要（含 CJK 字体提示） |
| prototype.extract / file.inspect | `source_path`（单页或多页 HTML 目录）；`path`（本地文件大小/SHA-256/图像元数据） | 无需工作空间；多页原型全量只读抽字（含隐藏面板/嵌图/外链/逐页覆盖表）与附件暂存核验 |
| workspace.doctor | 无 | 只读一键体检：锁、恢复守卫、在途动作、残留浏览器目录、待同步、快照完整性与跨机源路径提示 |
| bug.draft / bug.update / bug.list / bug.transition | 建草稿、修订草稿、列表查询、推进缺陷状态机（`uid_acquired/files_uploaded/submitted/fields_patched/image_verified/retested/closed/reopened/withdrawn`） | 预提交 Markdown、远端绑定与验图关单全生命周期 |
| auth.session.acquire / status / release | `session_ref`, `scope`, `value`（仅受控输入）, `api_prefix?`, `browser_prefix?`, `expires_at?`, `sso_under_test?` | 仓库外 `0600` 加密串行会话分发，防并发刷新互踢，硬禁 SSO 测点注入 |
| browser.profile.create / list / cleanup | `profile`, `task`（清理需归属或 `owner_stopped:true`） | 任务级临时无界面浏览器 `--user-data-dir` 分配与安全清理 |

缺少参数按具体错误补齐，不通过试错循环执行写动作。工具计划需要核对当次宿主工具 schema；一个工具的参数变化不授权重新发出未知写请求。

`delivery.audit`：project、requirement、case_map_artifact、runs；可选 case_ids、require_sync、bugs、custom_bug_format_basis。只读核对交付，不执行页面或写入状态。输入格式与边界见 [执行落盘与交付核对](execution-checkpoint.md)。

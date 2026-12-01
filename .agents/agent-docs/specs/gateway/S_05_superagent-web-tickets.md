---
id: S_05_superagent-web-tickets
title: SuperAgent Web 工单插件契约
type: S
author: leemine
author_email: leewanlong@gmail.com
modules: [gateway/extensions/superagent]
files: [gateway/extensions/superagent/extension.py, gateway/extensions/superagent/api.py, gateway/extensions/superagent/workbench.py, gateway/extensions/superagent/service.py, gateway/extensions/superagent/platform_executor.py, gateway/extensions/superagent/orchestrator/main.ts]
---

## 装配与所有权

- Gateway 显式启用应用插件，登记一个非默认 Code 项目及其可信账号清单。Web 写接口校验同源，所有读写逐次校验身份、试点成员与目标工单的归属。
- SQLite 由每个 Gateway 数据目录内单一协调进程写入。固定版本的 SuperAgent Engine 管理 Trigger、Ticket、Assignment 和输入投递，事务同时持久化领域状态和执行意图。平台 Session 和 OpenCode 原生 Session 的关系由平台 Runtime 保存。
- Router 通过平台声明式 Agent Process CLI 使用配置模型和空工具清单。输出通过结构校验后才能接单、忽略或关联。关联目标来自当前用户的候选工单，再由 Core 校验有效委托。
- 创建 Worker 会话时默认绑定 `opencode-direct`，并读取平台返回的项目 ID 和目录。属于该工单的每个执行轮都显式带回该目录，Worker 复用同一会话。项目目录由服务端绑定。Workbench 首条消息可引用服务端目录中的资产版本、章节和用例，Worker 收到提交时固定的正文。
- `execution_provider` 默认 `opencode-direct`。插件为普通 Router 路径的旧 Worker 会话签发 `full_access`，每轮签名绑定会话、账号、项目、Provider、请求 ID 和输入。Runtime 验证签名及适配器能力后才应用权限，并保存独立的会话绑定作为恢复依据。普通权限配置刷新后仍保留 Worker 策略。普通会话继续使用原权限策略。无会话权限能力的 Provider 拒绝执行该 Worker 请求。

## 原界面与会话

- 网关发布原管理面板和 Workbench 两个入口。原管理面板展示当前账号的编排记录、线程及工单。原管理面板和 Workbench 均链接到 Ticket 已绑定的 WorkSwarm Session。工单验收入口仅随 `superagent.acceptance_page: true` 发布。
- WorkSwarm 确认当前 Session 属于 SuperAgent 工单后，切换到 Code 模式，并隐藏输入区的「永续会话」标记。会话持久化、原 Ticket 和审批照常使用。
- Workbench 的普通新话题按正文送 Router。已有话题根据账号和话题记录定位到原 Ticket，显式追问由 Core 直接投递。WorkSwarm 已绑定会话的人工文本走相同跟进接口。Router 只处理新请求，已绑定的跟进保持原平台 Session 和 OpenCode 原生 Session。
- Workbench 业务裁定属于 Worker 报告中的等待项，绑定有效的资产引用和注意事项 ID。工具许可和提问仍由 WorkSwarm 原生控件处理。
- 原面板和 Workbench 输入固定来源。Build 生成宿主适配产物。插件构建与运行使用 WorkSwarm、Node 和平台 OpenCode Provider。

## 执行与恢复

- 同一身份以同一请求键和相同正文重试时返回已登记结果，复用键提交不同正文返回冲突。同一工单最多有一个在途 Worker 操作。两条 Worker 消费循环允许不同工单并发，向 Runtime 的初始派发和停止共用原有协调锁。
- 原生审批按身份、Ticket、Session 和交互 ID 关联。答复请求是单独的控制输入。原生审批卡按平台交互标识同步。重新进入会话会更新该插件的待处理卡，保留其他原生交互。Worker 完成依据原执行流的终态与合规结果；控制确认和流结束各自保留原语义。
- 停止请求撤回工单委托。Gateway 在派发前重查委托，等待 Runtime 的首条业务响应再并发停止已发出的执行。收到 Runtime 停妥确认后显示已确认停妥。控制应答失败或执行状态未知时保留核对状态。重启后继续派发已排队操作，已派发的未知 Worker 操作等待核对。已知原 Session 时，用户可显式重试未知的停止请求。
- Worker 报告通过原工单与 Workbench 话题展示。原渠道回报与主动规则触发属于后续范围。

## 专家、团队与协作室

- 显式派工保留 Core 的接单事务，跳过模型 Router。专家配置映射到平台 Skill。只有原指派专家及相同配置版本可以继续主 Worker，其他已配置专家在独立 Session 中协助并向同一 Ticket 回写。显式派工遵守普通平台权限。会话接管属于后续范围。
- Native Team 在首派时创建。原生 Task 快照以绑定 Session 为作用域，完整报告要求 Team 的业务终止帧。原生群在首次建票时通过 GroupService 创建，先确认群消息登记，再按原生成员名发送结构化点名。群消息和成员登记的权威记录由 GroupService 保存。
- 协作室可读范围以房间成员记录为准，单票的原生 Session 仍由平台账号保护。房间负责人可更新房间成员，负责人或裁定人可以确认业务规则和交付版本。四票的依赖基于已验收的版本，后置工单收到所依赖版本的快照。最后一次验收归档房间与上述版本。

- Code 会话绑定校验平台实际返回的项目 ID、目录和工作模式。云部署由 CloudWorkspace 与 AgentOS Router 负责账号容器和项目设施。云端后台派工复用逐次核验的账号上下文，会话凭据只保留在 Gateway 内存，重启后已有队列等待所属账号重新认证。
- 原生群的定向回复以本轮目标专家成功发出的公开群消息为准。Workbench 按群历史核验原始点名、目标和原生消息 ID 后记录回执。Team 暂时空闲或成员的私有 final 均无法确认公开回复。
- 新建和恢复原生群时均在组装阶段将平台中文语言码 `zh` 映射为 Core 群上下文目录所用的 `cn`。点名沿用原生群消息调度。
- scheduled Team 首派可由实例配置指定，并在工单创建时记录。正式 Review 由 WorkSwarm 原生 Task 验证配置和投票管理。

### 协作室聊天与已读位置

- 单 Agent、Team 的宿主群入口通过已启用的 Workbench 插件清单打开同一个房间。群资源键沿用 room ID。请求从 Gateway 认证结果取账号，从插件配置取项目，读取详情、归档及写入都核验这两个范围和房间成员资格。客户端可携带 URL 编码的 `x-workbench-actor` 绑定界面所在账号，认证身份变化时返回 403。
- 既有 `projects/{room_id}/message` 可附真人账号 ID 数组 `mentions`。相同房间、账号与客户端消息 ID 的相同语义重试返回相同消息和序号，内容不同返回冲突。打开或发言均不生成工单。`GET projects/{room_id}/history?after=0&limit=100` 按升序返回指定序号之后的记录，`hasMore` 表明仍有后页，调用方按最后一条实际序号续读。新接口与旧尾页均从原消息记录读取。`GET projects/{room_id}?includeMessages=false` 可只取成员和业务元数据。
- `POST projects/{room_id}/read` 只更新认证账号自己的游标。其他账号发送且在该游标之后的消息计入未读，真人点名另计。原生群的专家名册与这里的真实账号名册分别执行原有权限。现有协作室采用全历史可见政策，新成员从加入时的高水位计算未读，移出后列表、旧链接及写入都受成员资格约束。
- 房间普通成员的工单投影仅暴露已验收摘要，指定裁定人在验收前可读取待验收 ready 报告。共享群仍使用 Gateway 单协调进程和原 tickets.sqlite。Worker 会话所有权和控制入口沿用原有权限。

### 群回执与 Worker 会话只读授权

- 项目的 Gateway 以 `superagent.worker_receipt_rooms` 中的完整房间 ID 控制入口，默认为空。群主从已确认所属项目、账号、工单、操作及原生会话的完成回执中选择发布；同一工单的主操作与协助操作分别核对绑定。历史记录缺少绑定时保留原摘要。
- 群库保存已发布摘要、操作来源及会话级只读授权。同房间的不同 Worker 可以独立授权。同一 Worker 的多条回执共用同一份授权。房间成员资格、裁定角色和可读工单摘要各自有原有用途。
- 前端按回执 ID 向 Gateway 请求最新页或历史页。服务端逐次核对登录身份、项目、房间成员资格、灰度名单及授权版本，以自己的服务通道读取原 Worker 的历史。远端数据返回后，Gateway 在交付该页前再次核对权限。列表和读取均使用私有禁止缓存响应。没有新建执行会话或派发新轮次的操作。
- 权限变更带有命令 ID 和预期授权版本。移出群、重新加入及显式撤权均阻止旧授权继续读取。用户已经保存的记录不在服务端撤回范围。云端原实例不可用时返回不可用状态。
- 云 Gateway 重启后若缺少内存路由，使用现有账号持久绑定的物理实例 ID 查询元戎。状态为运行中且实例 ID、工作区、镜像、运行用户和代次身份挂载一致时，以独立 RPC 连接读取指定页。握手、发送及交付各自核对环境绑定。已授权成员保留自己的登录身份，群主可离线。该连接不占用推送通道，也不进入实例的分配、重建或清理流程。

### 群输入框显式派工

群消息发送和显式派工是两个命令。「请 AI 办事」沿用当前群的 route 接口、账号前置条件与原请求 ID 重试。投影中的 groupDispatch 标记来自根请求受验证的群成员关系，结果取与该请求关联的操作报告。续办等待期间应能显示既有工单号，新结果须等本次操作回报。成员在群内查看自己的最近提交，向其他成员展示交付使用既有回执权限。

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


## 产品线月度建房、运行绑定与配置更新

- 项目由已认证 Workbench 插件确定。GET `/api/superagent/v1/workbench/projects?view=setup` 返回当前项目的授权成员、产品线、专家及可绑定的技能与资产修订。以 `productLineId`、`month`、`status` 查询时，列表只返回当前身份可见的房间。无月份的原有房间继续支持原项目入口。
- POST 同一路径可带 `id/title/productLineId/month/configuration`。房主取自当前登录，成员角色、专家技能和资产修订分别按项目允许目录校验。同月可有多间房。同次操作的不同内容触发冲突，同一内容重试可恢复未完成的建房。用 `/projects/{roomId}/configuration` 和当前编辑版本更新配置，成员撤权仍由原房间权限执行。
- 创建或更新先在协调器预留，复用房主账号容器及已登记的 Code 项目，在受认证 Worker 内核验实际模板和技能、持久化房间版本文件并独立读回后，再原子公布房间与初始权限。服务端收据关联房间、项目、账号环境、代次、物理实例和文件摘要。普通成员查看房间沿用群成员权限。
- 内部 `project.room.configuration` 调用只接受房间配置通道、已认证的账号实例和匹配的项目、owner、环境及 epoch。Worker 在自己的持久工作区按房间和摘要管理文件名。月度工单提交执行前重新检查生效配置，运行环境恢复时可以向同一逻辑环境重新下发。

### 月度房间 PM 澄清与拆单

- 成员 POST 房间的 `pm-request` 可登记原消息和点名请求；仅房主可用 `pm-start` 授权该消息。消息 ID、正文、请求人、房间成员资格与固化配置须匹配。同一操作重试复用原票。月度 PM 派工复用房主的运行校验。成员可读公开问题；原生会话仍受原权限约束。
- 裁定人沿用 `decide`，房主沿用 `pm-followup` 送回原会话。仅房主可用当前 `pmVersion` 执行 `split`。协调器校验报告来源、正式裁定、子票唯一编号和无环依赖；月度房间要求每个执行专家已绑定技能。采纳后的草案、子票号与依赖保存在房间。
- 工单实际创建会话时使用房间内业务号、选定专家名称和任务标题。内部定位继续使用 ticketId 和原生 sessionId。历史会话保留原关联。

### 联合贷月度房间的交付版本

已采用 PM 计划且绑定 UC-LCP-037 的房间，可在原工单提交结构化原型、设计及清单。Gateway 只从原 Worker 的最终报告提取正文。协调器在报告事务内核验账号、项目、话题、会话绑定，保存正文、报告时间、采纳前置、裁定及交付版本。缺少有效正文的报告不能签认。WB-104 除人工审阅外还校验两份前置的通知口径、原型三次累计金额、去重结果及通知次数。

登录态 GET `/api/superagent/v1/workbench/projects/{room_id}/tickets/{ticket_id}/deliverables/{version}` 返回该工单当前可读的交付。房主和裁定人可读待验稿，普通成员仅可读已签稿，过时或无权读取的版本返回 404。房主响应可以带原生 sessionId。签认提交 ticketId、报告 version 和 artifactVersion。过期、正在续办或清单存在冲突时返回 409。成功签认幂等。月榜归档引用和 archive-v1 章节指向首次采纳的版本。

月度归档索引返回实际章节标题和固定版本。章节读取复核登录账号、房间成员资格和资产修订；签认人、时间取自已存签认。前端使用返回的工单 ID 和版本打开只读产物。纯摘要章节保留原文，缺少月度属性的历史房间继续使用原资产入口。

### 已签原型的补充演练

成员从房间和月度归档的同一原型预览发现补充版本。Gateway 用 `loan_callback_sources` 将房间绑定到完整的已签原型摘要；只有已归档、采用逐笔通知口径并匹配此签认的房间提供 v1。原交付读取与原归档引用保持既有语义。补充集合挂在原交付网址的 `/supplements` 下。创建演练的 POST 使用客户端 UUID 对同一成员幂等，后续所有操作重新校验成员、签认、配置与演练归属。每个演练保存自己的回调流水和独立 MockSender 回执。演练只使用固定的 A、B 合成样例，发送重试不会产生第二笔入账。

### 协作室版本化执行模板

群主在已批准的本群清单上定义模板。模板版本固定输入名称、步骤、单 Agent／指定专家或 Native Team，以及可签认的角色。启用范围取 `execution_template_rooms` 与清单群权限。成员预览时选择具备该角色的具体账号。预览校验版本、必填值和验收人，不写工单或执行记录。

同一次确认关联发起成员当次入群资格和预览内容。协调器在同一事务内新建一张群工单并记下派工结果。Gateway 根据持久草案解析执行能力，指定专家还核对房间配置版本。能力不可用时保留待派草案。后续确认重新校验群成员、验收人、启用范围和清单状态；既有成功确认返回原结果。

工单发起人及当前指定验收人可在草案中核对 Worker 的 ready 摘要。签认按验收项记录结果、人员和报告版本。非指定人员、退群后重新加入的旧验收人和过期报告版本均不能签认当前交付。查看完整会话仍使用原有的逐会话授权。

模板预览按本群专家配置和项目目录解析执行者姓名。就绪的模板交付和已发布的 Worker 回执可返回 `executor`，仅含专家 ID 与派工时的档案版本。主交付取工单绑定会话的根请求，协助回执取该次协助绑定的请求，两者均核对执行账号及会话归属。前端按 ID 和版本解析回执姓名，缺少匹配名称时展示 ID 和原版本。Gateway 按 execution_template_rooms 向验收群开放这项展示。个人分享仍只公开成员选定的摘要。

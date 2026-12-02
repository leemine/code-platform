# SuperAgent 原界面插件

插件由 code-platform Gateway 装载。用户在 WorkSwarm 的 Workbench 提交显式工单，平台无工具 Router 产生接单、忽略或关联决定。插件复用固定提交的 SuperAgent Core 和策略，并以 SQLite 保存工单、执行请求与会话关联。常规 Worker 默认通过平台现有 OpenCode 执行，运行无需 DSH。

构建运行产物后随平台 wheel 安装，按英文说明在隔离 Gateway 配置中启用。试点配置必须绑定已登记的 Code 项目、平台账号和 OpenCode 兼容模型。安装时需要现有平台 Native 能力供声明式 Router 使用。

停止回执丢失时，工单保留为待核对。已有平台会话的工单可使用「重试停止」确认原会话的状态。

WorkSwarm 侧栏提供 **SuperAgent** 原管理面板和 **Workbench**。在 Workbench 发首条消息后，选择原话题继续输入，或打开绑定的 WorkSwarm 会话追问。两条入口沿用已有 Ticket、平台 Session 和 OpenCode 会话。OpenCode 工具许可在 WorkSwarm 的原生审批卡提交，Workbench 的业务裁定用于 Worker 报告提出的业务问题。临时工单页仅在配置 `superagent.acceptance_page: true` 时出现。

原管理面板展示 WorkSwarm 的来源、线程、Router 决定和工单信息。部署配置只读，原宿主的配置写入、持久 Router 主会话和主动触发留待后续。Workbench 的内置目录来自原型快照，版本正文和用例在接单时固化。所有原始界面输入均按 `frontend/vendor/SOURCE.json` 核验。

## 协作室联验入口

- 主会话的「专家协作」初始留空，直接发送继续走既有 Router。选择历史话题和已配置专家即可提交同票协助。其他专家使用关联执行会话，回执回到原话题，主会话入口仍可打开原平台 Session。点名专家和 Native Team 沿用平台权限流程。
- `superagent.expert_skills` 将 Workbench 专家 ID 映射到已安装的 Skill 名称。联合贷演练使用 `w-usecase`、`w-proto`、`w-data`、`w-review`。点击「指派 Team」从新话题启动 Native Team。管理员启用 `native_team: true`，默认 `team_provider` 为 `harness`。
- 配置 `superagent.group_experts` 可从新话题新建原生 Team 协作会话。值包含已安装的 `definition_id`、`kind`、`member_name`，可选 `display_name`。从群成员列表点名，邀请、投递和回执由原生 GroupService 提供。
- 在「创建联合贷协作室」添加已授权账号，设置业务裁定人。选择通知口径后提交 WB-101 至 WB-104。WB-101 验收后开放 WB-102 和 WB-103，两者验收后开放 WB-104。最后一次人工确认固定归档版本。Watchdog 下方的「需求原型」可点击复演三次回调，金额和通知为演练数据。

### Code 项目和云端容器

Workbench 使用实例配置中的 `superagent.project_id` 指向已登记的 Code 项目。工单创建会话后校验宿主返回的项目 ID、绝对目录和 `workMode: code`，再绑定会话和派发。界面沿用 WorkSwarm 的 Code 工作模式和原生会话导航。

部署启用 CloudWorkspace 时，Web 入口调用 `environment/ensure`。账号工作区由 `EnvironmentStore.prepare` 准备，`CloudInstancePolicy.plan` 生成 `/data` 挂载和镜像启动参数，AgentOS Router 调用 YuanRong 创建或复用账号运行实例。Git 项目准备走已有的 `project.environment.prepare`。云端后台操作使用已认证账号的内存上下文，派发前复核账号，重新登录后可继续先前仍排队的操作。

Team 的正式复审沿用 WorkSwarm 原生调度。试点实例开启 `modes.team.jiuwen_team.enable_task_verification: true` 后，设置 `superagent.team_dispatch_mode: scheduled` 可让新派发的 Native Team 工单使用 scheduled 调度。调度模式随新工单记录，已有工单沿用自己的会话配置。

在原生群点名专家时，Workbench 按本轮专家的 `group_send_message` 调用和原生群历史校验回复。工单保存公开正文和原生消息 ID。阅览「Team 原生回执」可核对群历史。

### 协作室共享群聊

在原生单 Agent 或 Team 会话中打开「协作室」，即可选择当前账号可读的群，进入同一份 Workbench 聊天。进入群、发言和点名真人均不会派工。Gateway 在当前配置项目内复用原有成员和消息记录，按账号保存已读位置，分别显示未读消息和点名数。房主直接添加成员后，该成员可回看群历史，未读从本次加入时计算。移出成员后群访问权限随即失效。

负责人和指定裁定人可查看相应的待验收交付，普通成员可看已验收版本。群链接本身不授予 Worker 执行记录的查看权。

### 从群回执查看 Worker 会话

`superagent.worker_receipt_rooms` 默认为空列表。灰度时从协作室 URL 取得群 ID，仅把试点群的完整 ID 写入配置，通过部署原有的配置加载或重启流程生效。Gateway 与 Worker 实例须使用支持只读查看的版本。

在试点群的「群回执」中，群主选择已完成的 Worker 操作，发布回执，再为指定群成员授予只读权限。同一工单可以有主 Worker 和协助 Worker。授权以所选 Worker 会话为单位，涵盖其已有和后续可共享轮次。成员可由 Workbench 或原生群入口打开同一查看页。撤销授权或移出群后，后续读取和已有分页链接失效。用户已经读到、截屏或另行保存的内容无法收回。

会话历史保存在所属账号原有 Code 容器中。群库保存回执摘要、来源关联与授权。Gateway 重启后，已获授权的成员可以直接读取仍在运行的原实例。Gateway 核对物理实例与持久绑定，通过独立的只读 RPC 取页；群主无需上线。原实例或读取服务不可用时，页面提示读取失败。已有回执缺少可核验来源、原生群消息只有投递确认时，继续显示摘要。

共享宿主直连时，为 Gateway 和 AgentServer 配置原有的 `JIUWENSWARM_APPLICATION_WORKER_KEY_FILE`，仅这两个服务可读。账号云容器沿用原有的实例级服务认证。

群路由、个人试算与摘要回群使用独立的 `superagent.scoped_trial_rooms` 名单，默认为空。每个试点群也须在 `worker_receipt_rooms` 中。移除试点后，新操作被拒绝，已发布回执仍按原成员权限读取。

在试点群输入框填写任务，点击「请 AI 办事」。群 Router 可以新建群工单、续办本人在该群的原工单或判断无需派工。「我最近提交的任务」显示工单号及本次 Worker 返回的结果，刷新页面后仍可查看。按 Enter 或点击发送可照常向群成员发消息。向其他成员发布交付仍使用「群回执」。

### 为试点群的 Code Worker 授予模型使用权

在专属 Gateway 的模型目录中配置支持 HTTPS 的 OpenAI 兼容模型。给 `superagent.worker_model` 设置已有的 `model_id`、`rooms` 和 `grants_file`。其中 `rooms` 是 `scoped_trial_rooms` 的子集，`grants_file` 是仅运维可写的 Gateway 绝对路径。文件格式如下，账号使用认证主体 ID。

```json
{"<room-id>": ["<actor-id>"]}
```

成员经群输入框派工或从回执发起个人试算时，账号自有的 `opencode-direct` 会话通过临时绑定访问指定模型。上游密钥保存在 Gateway。Gateway 在每个模型请求开始时验证登录、实例绑定、工单操作、Worker 会话、群成员资格和模型授权。原子替换授权文件即可撤销后续请求。已开始返回的响应可以完成。查看回执与使用模型分别授权。

此配置要求 Linux x86-64 或 arm64、Landlock ABI 3 以上，以及由 Gateway 和对应 Worker 共享的实例认证目录。Worker 需要可写的独立项目和会话运行目录。启动器限制 Code CLI 及其后代的文件访问；未能应用限制时启动失败。验收群新建的托管会话支持按原工单续办。按成员灰度时，用 `canary_actors` 列出 Worker 已就绪的项目账号。省略该字段时，配置群内的所有账号均进入托管模型流程。每次调用仍核对授权文件。续办历史 Code 会话时，Gateway 必须确认原模型配置与已保存的绑定完全一致；不一致时，本轮在调用 OpenCode 前终止。

### 产品线与月度版本协作室

从已登录的 Workbench 进入「版本协作室」，选择产品线和月份，点击「新增」，填写房名。随后选择项目成员及其角色、专家、技能和具体的资产修订/章节。保存后进入原有共享群。获邀成员可以用自己的账号从同一月度列表进入。一个月可建多房，未设置月份的历史房间仍可从项目进入。

月度建房使用 CloudWorkspace 的账号实例和插件配置的 Code 项目。为承担执行的账号准备好项目、模板及技能。Gateway 可配置以下条目，项目成员继续由 `superagent.members` 授权，其他已有角色映射可保留。

```yaml
superagent:
  room_product_lines:
    - id: pl-credit
      name: 零售信贷产品线
  expert_skills:
    w-pm: [aet-req-analysis]
    w-proto: [aet-req-design]
```

`w-pm` 对应已安装的 `product-decision-expert` 1.0.0 和模板内置的 `product-decision-agent`。将外加技能装入执行账号的技能目录。联合贷向导提供 `UC-LCP-037@1` 及三步回调样例 1.0。建房提交会创建或复用房主的运行容器，向 Worker 发送本次配置及资产正文，读回后才发布房间。缺少装备时，修复账号环境后可重试。Gateway 和承担执行的 Worker 需要同时升级。

### 在协作室点名产品经理并采用拆单草案

联合贷月度房间选择中文产品决策专家、用例生成官、原型设计师、架构师和验收专家，并绑定联合贷用例和回调样例。产品经理使用模板内置的 `product-decision-agent` 和房间选定的 `aet-req-analysis`。架构师使用产品提供的 `loan-solution-architect` 1.0.0 模板，在执行账号安装该模板，并为 `w-architect` 配置及选择 `aet-req-design`。

成员在协作室输入需求，点击「@中文产品决策专家 · 请求澄清」。房主在原消息上授权产品经理执行。业务裁定人在房间查看公开问题，选择通知口径，房主点击「将答复交给产品经理」。产品经理在原工单和原会话里继续工作。房主核对草案版本、专家、前置、交付物和验收标准后确认拆单。建单后在原工单列表查阅业务号。原型设计师与架构师实际执行时，原生会话标题分别使用 `[WB-102] 原型设计师` 和 `[WB-103] 架构师` 开头。已启动 PM 时房间执行配置随该次规划固定，成员权限继续由房主管理。

在已采用产品经理草案的联合贷月度协作室，原型、概要设计和最终清单从原工单行打开。裁定人可复演三步回调，阅读设计全文，并签认当前交付版本。成员可读取已签认内容，房主还可从工单进入相应的执行会话。最终清单引用两项前置签认版本；通知口径或回调结果不符时，房间保留待处理状态。旧归档继续展示已保存的摘要。

月度版本列表中的「查看归档」直接打开已验收章节。可逐章阅读用例、原型、概要设计和最终验收清单，核对签认人、版本及前置引用，再进入原协作室。仅存摘要的旧章节按原文显示。

### 续办首次启动状态待核实的产品经理工单

将月度房间 ID 同时加入 `superagent.worker_model.monthly_rooms` 与 `superagent.worker_model.rooms`。使用 `canary_actors` 限定账号，并在 `grants_file` 为该房主授权。使用独立 Gateway 模型目录时，以 `catalog_file` 指向仅 Gateway 服务账号可读的绝对文件路径。执行账号的 Worker 需具备托管 OpenCode 启动器。

首次启动显示「执行状态待核实」时，房主可输入续办内容，点击「核对失败记录并续办原工单」。Worker 核对原账号、项目及会话，确认历史仅含同一请求的用户输入和错误结束记录，且没有原生 OpenCode 绑定。协调器保留首次失败记录，通过原工单、原会话派发新的输入。证据不足时继续保留待核实状态。

![月度协作室房主的恢复入口](images/monthly-pm-recovery.png)

已归档的逐笔通知原型可以挂接一个单独的四页补充交付。在 `superagent.loan_callback_sources` 中将房间 ID 映射到已签原型的完整交付摘要。成员从房间或月度归档打开原型，点击「开始补充演练」后会获得自己的一次新演练。在同一演练网址刷新可继续操作。流水与模拟送达回执保存在 Gateway 持久目录下的独立 SQLite 账本中；原工单和归档版本继续按原签认记录读取。

### 群内验收清单

先为验收群启用回执和群路由，再将群 ID 加入 `checklist_rooms`。成员从已发布的摘录或签认章节提炼清单，裁定人复核，群主批准本群试用。「引用验收清单」只保存工单草案，「确认派发」才开始新的群任务。可用 `checklist_recommendation_rooms` 单独启用当前任务匹配。停用版本后停止新采用和待派草案派工，原验收记录仍保留版本。

在已启用清单的群中，将完整群 ID 加入 `execution_template_rooms` 可开启执行模板。群主在协作室点「引用验收清单」，展开已批准的版本，选「据此创建执行模板」，填写输入名称、步骤、单 Agent／已配置专家或 Native Team，以及验收角色。成员选模板、填写参数并指定符合角色的验收人。预览展示执行者、输入、步骤和验收项。点「确认新建工单」后创建独立群工单；同一次确认重试返回原工单。若执行能力暂不可用，可在原草案重试。指定验收人在草案中查看 Worker 交付摘要，逐项反馈；交付版本变化时须重新核对。Native Team 的内部复核与群成员在 Workbench 的签认分别留档。

点名专家时，预览在「执行专家」处显示姓名。任务完成后，在工单草案的「Worker 交付摘要」或已发布的群回执查看「实际执行」，例如「岩评 · wb-review-v1」。协助结果显示该次协助专家。历史执行版本已移出目录时，用专家 ID 和原版本辨认。

### 普通工单待核实

在 Workbench 的原话题或协作室点「处置待核实工单」，再点「核实本次执行」。工单负责人可以对照上一条报告、本次缺确认的操作和原 Worker 的最后记录。对于单 Agent 的 Code 工单，原会话已确认本次输入单独以错误结束时，可以输入新的指令并点「续办原工单」。有工具活动、会话绑定缺失、旧 Worker 未提供核实能力或证据不完整时，可以查看记录并停止。协助专家在主办已交付后失去确认时，只停止对应的协助会话。处置不会发布群回执。

在 Gateway 配置的 `superagent.ticket_review_rooms` 中登记试点群 ID，缺省为空。配置仅接受已启用群回执的群。

在 `native_team_rooms` 列出需要运行 Native Team 模板的群。群还须启用执行模板和托管 Worker 模型。每次工单执行通过 Gateway 校验群授权；主会话仍由原有 Team 开关控制。

群主可从协作室的「引用验收清单」选取已发布清单，点击「据此创建执行模板」，选择「Native Team · 分步派工」。每步填写原生团队执行成员 ID、执行内容、引用的较早步骤及是否需要指定真人验收。成员预览后确认派工。工单收到指定成员的完成记录及对应报告后，由原发起人继续下一步；要求人工验收的步骤须先通过。验收人可以附理由退回，发起人在原工单和原团队会话中重做当前步。最终签认绑定具体报告版本。当前支持按顺序执行，前置引用用于传递已通过步骤的报告摘要。

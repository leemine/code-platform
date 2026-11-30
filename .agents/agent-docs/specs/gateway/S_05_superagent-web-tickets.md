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

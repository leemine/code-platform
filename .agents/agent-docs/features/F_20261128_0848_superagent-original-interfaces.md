---
id: F_20261128_0848_superagent-original-interfaces
title: SuperAgent 原界面接入 WorkSwarm
type: F
author: leemine
author_email: leewanlong@gmail.com
modules: [gateway/extensions/superagent, jiuwenswarm/channels/web/frontend]
files: [gateway/extensions/superagent/extension.py, gateway/extensions/superagent/workbench.py, gateway/extensions/superagent/frontend/build.mjs, gateway/extensions/superagent/frontend/conversation.ts, jiuwenswarm/channels/web/frontend/src/applicationPlugins/managedConversation.ts, jiuwenswarm/channels/web/frontend/src/hooks/useWebSocket.ts]
designs: []
design_note: 用户在任务会话中批准原界面接入方案，原设计 PNG 与任务台账保存在管理仓。
---

## 实施

Gateway 从固定来源装配 SuperAgent 原管理面板及独立 Workbench。管理面板沿用原组件和页面，Workbench 在构建时添加宿主桥接。配置由 WorkSwarm 管理。原宿主的配置写入、持久 Router 主会话、原渠道回报和主动触发留待后续。临时工单页由验收开关控制。

Workbench 新话题由已有 Router 和 Core 接单，跟进沿用绑定的 Ticket 和 OpenCode 会话。Workbench 和平台原输入框共用跟进路径。业务裁定按 Worker 报告的等待项处理，OpenCode 工具审批复用平台原生审批卡和 Runtime 控制入口。

检视时补齐了发布清单的会话接入条件、网关查询故障隔离、原生审批卡恢复，以及普通 HTTP 和回执丢失时的跟进重试。新增回归使用原 WebSocket Hook 检查离开后重进会话、同一提交的处理和停用插件时的行为。

## 验收

安装包来源、固定文件核验、Chrome 与真实 OpenCode 证据保存在管理工作区 `artifacts/superagent-original-interfaces-20261128/evidence/REPORT.md`。按 [插件契约](../specs/gateway/S_05_superagent-web-tickets.md) 解释工单、会话和审批的所有权。

[原管理面板](../../../docs/assets/images/superagent-workswarm-panel.png) · [原 Workbench](../../../docs/assets/images/superagent-workswarm-workbench.png) · [原生审批](../../../docs/assets/images/superagent-workswarm-approval.png)

## 协作室扩展

2026-11-30 的候选为主会话增加了可留空的「专家协作」选择。固定 Ticket 关联已选历史话题，独立专家的结果也归入原话题。联合贷试点串起人员授权、人工裁定、前置工单版本和真实原型复演。新工单支持 Native Team 首次派工与独立的原生群协作入口。会话接管暂缓。实现及证据边界见管理工作区的 Workbench 协作室与 SuperAgent 集成任务台账。

[联合贷协作室演练截图](../../../docs/assets/images/superagent-workbench-room.png)

## 原生群回执和正式 Review 复验

2026-12-01 的复测发现，原生群工具已发布业务回复时，原接线可能用成员的模型 final 当作 Workbench 工单回执。定向群回复改为按点名、本轮工具调用及群历史记录查证，保留原生消息 ID。原生 Team 的 scheduled 首派配置进入原工单执行记录。用同一锁定 Core 的真实实例核对了提交、验证通过票和原工单回写。实机证据另存于管理工作区的 Workbench 协作室与 SuperAgent 集成实施记录。

合入版本的中文原生群复验中，岩评取到了点名消息，但 Core 用平台语言值 `zh` 渲染群上下文时抛出 `KeyError`。候选在 code-platform 的原生群组装阶段将 `zh` 映射为 `cn`。在同一服务器的隔离运行实例保持平台中文配置，发送一次点名后，真实岩评群消息的正文和原生 ID 均回到原工单和原生会话。复验结束后已清理临时运行实例和模型凭据。

## 共享群聊天首批集成

在 PR #71 合入版本上，单 Agent 与 Team 导航透过现有应用清单打开 Workbench 同一房间。Gateway 的协作室历史增加群内序号、真人提及、断线补读和个人已读位置。历史兼容沿用原消息 ID、排序和房间成员记录。项目与账号范围、普通成员的报告可见性见[共享聊天契约](../specs/gateway/S_05_superagent-web-tickets.md)。

本机测试用两个真实账号及临时数据库验证了收发、游标、重启、撤权和零执行记录。另在隔离的 Web、Gateway、AgentServer 试点用两个测试身份，从两个真实原生会话打开协作室并回帖。命令与证据见管理工作区 `artifacts/workbench-shared-groups-20261201/evidence/VALIDATION.md`。跨账号共享完整 Worker 执行记录、双云容器实测和发布另行验收。

## 从协作室回执读取原 Worker 会话

群主可以发布指向具体操作的回执，并授予某个成员该 Worker 会话的只读权限。Gateway 先解析授权，再从原生执行会话逐页读取。发布、授权和撤权均复用现有协调器事务。新查看入口按房间灰度，默认关闭。其验收条件为两个独立账号和实际 Code 容器、同工单多 Worker 定位、只读与撤权，以及灰度外对照群。

在独立元戎池使用两个账号、两个 Code 容器和两个浏览器完成联验。主 Worker 与协助 Worker 经 OpenCode 调用 DeepSeek，原生日志均有模型用量。仅授主会话后，成员与群主读取的公开记录一致。后续轮次可见，撤权使已打开页面、旧游标和重新打开均停止提供原始会话。对照群始终关闭。

## 产品线月度房间与运行配置

以既有 Workbench 房间为唯一房间记录，产品线、月度、授权成员、选定专家及技能、资产章节版本随建房保存。向导位于已登录入口，房名由用户填写，同月可以建立多间房。建房后仍进入原共享群。历史项目房继续使用原入口。接口与可见性见[Workbench 契约](../specs/gateway/S_05_superagent-web-tickets.md)。

采用“预留操作、Worker 送达并读回、公布可见房间”的顺序，处理冷启动、失回执重试和配置更新竞争。账号容器沿用原生命周期，房间配置按房间 ID、内容摘要写入该账号持久工作区。通用 Web 代理对月度建房及更新配置的 POST 使用覆盖冷启动和两次 Worker 请求的超时，普通查房和消息仍沿用原请求期限。

联合贷双登录联验使用隔离组织账号、真实 Workbench 和 Gateway、Node/SQLite 协调器、真实账号 Docker Worker。房主选择产品经理和原型设计师、两个外加技能、用例与回调样例修订。成员从月度列表找到同一房并互发消息，独立读取容器文件核对配置内容。记录位于管理工作区 `artifacts/workbench-monthly-20261201/evidence/`。该批次范围为建房和配置，公网发布与业务工单执行独立验收。

### 联合贷协作室的需求澄清与草案采用

成员的点名写入原群消息，由房主显式授权给自己的 Worker。复用同一个 PM 工单和话题承接正式裁定。协调器从原生报告读取草案并验证版本，房主采用后按实际依赖建单。房间保存执行模板和技能，提供概要设计架构师模板。实际会话标题引用本房间业务编号，跨房关联沿用内部工单标识。沿用原协作室工单区及既有权限，版本化交付物和最终归档属于后续批次。

联验复现了 Worker 工具调用失败后自行修正、最后正常提交报告的场景。Gateway 过去将该工具结果的 success=false 当成整轮失败，真实会话继续运行而协调器提前关流。接入层现保留该工具观察并等待原生终态；传输错误和显式终态错误仍拒绝交付。月度技能在正文后提交报告时支持独立的 WORKBENCH_REPORT 标记，正文中的示例 JSON 不构成成功。覆盖证据包括工具失败后提交最终报告的回归，以及月度成员点名、重复授权和同票裁定测试。

### 联合贷交付、签认与最终验收

交互原型由本票 Worker 生成的三步结构化回调驱动，前端按步呈现金额、通知数、重放标识。概要设计保存去重、事务、通知三段全文。选用结构化报告使正文能够与原会话的报告在同一事务内定版，避免执行模型提供的脚本。最终验收引用前置版本，服务端对不同通知口径和未通过项拒绝签认。原工单内预览和签认沿用房主、业务裁定人和成员权限。旧的摘要归档保持可读。

回归入口为 orchestrator/tests/room-deliverables.test.mjs、frontend/tests/workbench-deliverables.test.mjs 及 tests/test_room_http.py。真实联验使用三个独立账号和账号 Worker，具体版本、结果和留存证据见管理仓 WORKBENCH_DELIVERABLES_20261201。

月度列表的「查看归档」在当前页面按工单展示已采纳章节，使用原资产接口读取摘要并核对版本，复用原工单的交付预览。切换章节后忽略旧请求，账号或成员权限变化时关闭预览并清除章节正文。前端回归覆盖旧摘要、异步切章及撤权。

### 联合贷已归档原型补充版本（2026-12-01）

在已验收原型预览中增加按绑定发现的补充版本，从管理仓已验收四页演练迁入样例账本和界面。成员创建一次个人演练后，URL 可继续访问同一份流水。Gateway 沿用房间授权、完整交付摘要及既有状态目录，原报告 API 与归档章节继续返回原内容。

正式入口 28953 三个测试账号从房间或归档页打开 v1。在各自独立账本复演 A 重放、B 首投失败后重试、B/A/B 乱序和 16 路并发；逐一核对 Gateway 的入账、投递尝试和独立模拟回执。四张工单归档对照一致。八项定向 Gateway 路由测试和两份前端测试文件通过。详细结果归入管理仓联合贷补充交付正式云记录。

### 协作室执行模板 M5

复用已发布清单版本、采用草案、现有群工单和 Code 执行器。协作室清单面板增加群主模板编辑、成员参数预览和确认派工。确认固定模板、清单、输入与验收人的入群资格。在派工前解析真实执行配置，配置不匹配或暂不可用时允许从同一草案恢复。派工操作和草案回填原子写入，重复确认可读回原结果。待验收草案展示 Worker 的交付摘要，服务端限制指定成员按所看到的报告版本签认。

行为回归见协调器 flow.test.mjs、Gateway test_room_http.py 和构建后工作台的 workbench-receipts.test.mjs。两个本机浏览器账号分别运行去重和库存差额，使用已配置的 DeepSeek 及原生 Code / Team 运行时；云端验收和灰度单独记录。

### 点名专家展示

模板预览显示选中的专家姓名。模板交付和已发布的回执复用原请求、会话绑定及目录，按交付类型标识主专家或协助专家。按档案版本解析姓名可回看尚有绑定的旧工单，无需迁移。协调器 21 项、Gateway 插件 57 项（含按群展示）、Workbench 前端 19 项通过。在本机 Chrome 用此前已完成的岩评交付回放了两处展示。候选版的云端联验与发布尚待进行。

## 普通工单人工核实

Workbench 的群任务和主话题均可进入原工单。候选实现把已确认报告和缺确认的操作分别显示，Worker 按操作 ID 读取原 Code 会话的持久化结束记录。恢复只派发新的人工输入，使用原绑定和原工单。Chrome 隔离演练从群内入口验证缺少记录、补齐失败终态、重复提交和旁观成员拒绝。生产首次双专家演练走既有群主停止入口，得到 Worker 停妥确认，群回执计数为零。

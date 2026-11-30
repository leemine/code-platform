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

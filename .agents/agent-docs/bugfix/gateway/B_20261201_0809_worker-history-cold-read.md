---
id: B-20261201-0809-worker-history-cold-read
title: Gateway 重启后从群回执读取原 Worker 会话
type: B
author: leemine
author_email: leewanlong@gmail.com
designs: []
design_note: 沿用群回执的只读授权、元戎物理绑定和 Front RPC 角色。
modules: [gateway]
files: [gateway/extensions/agentos/agentos_router/router_client.py, gateway/services/cloud_instance_policy.py, tests/unit_tests/cloud_workspace/test_cold_worker_history.py]
---

# 现象与原因

验收群的 Gateway 进程重启后，原物理 Worker 仍在运行。首次读取回执返回 503，群主通过原环境入口重挂同一实例后才能读取。原路径只查 AgentManager 内存中的 READY 记录；Gateway 重启后持久绑定仍处于 ALLOCATED，内存快照为空。

# 修复与边界

群回执读取仍由 Gateway 校验成员、授权版本和登录身份。只有内存没有该账号运行时，才按持久绑定中的实例 ID 做一次元戎 GET。校验运行状态、物理 ID、工作区、固定镜像、运行用户和唯一的只读身份挂载。元戎返回操作名称时一并核对。实例的认证文件另行校验所属账号、逻辑环境和代次。

Gateway 通过原元戎 WS 代理打开独立的 Front RPC 连接，使用查看者身份签发一次指定会话的分页请求。该连接既不替代主推送连接，也不写入 AgentManager，不触发资源分配、唤醒或释放。握手、签发及响应交付均检查原环境绑定。读取完成、异常或取消后关闭该 RPC。群权限撤回沿用响应交付前的原有核验。无法确认原实例时保留不可用状态。

# 验证

定向回归在两份合成账号和两个独立环境绑定上重启 Gateway，覆盖群主与成员并发读取、断线、取消、登出、代次及物理实例变化、握手缺失 RPC 能力及保留普通路由行为。群权限变更的交付校验由相邻群回执 HTTP 测试覆盖。真实云验收、版本与上线范围按对应候选的管理验收记录确认。

参见[群回执与 Worker 会话只读授权](../../specs/gateway/S_05_superagent-web-tickets.md#群回执与-worker-会话只读授权)。

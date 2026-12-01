---
author: leemine
author_email: leewanlong@gmail.com
id: S_01_cloud-account-instance
title: 云账号与原实例链契约
type: S
modules: [gateway, server/front]
files: [gateway/services/cloud_environments.py, gateway/services/cloud_instance_policy.py, gateway/services/cloud_opencode_pool.py, gateway/services/cloud_opencode_relay.py, gateway/services/cloud_codex_pool.py, gateway/services/cloud_codex_relay.py, gateway/auth/account_authenticator.py, gateway/extensions/agentos/agentos_router/router_client.py, gateway/common/security/service_auth.py, gateway/common/security/provider_relay_tls.py]
---

# 云账号与原实例链契约

独立 OpenCode Provider 在核对元戎实例归属后，按分配代次确认应用就绪。带认证的 `/global/health` 返回 HTTP 200 且 `healthy: true` 才能获得该代首次中继租约。元戎报告 `RUNNING` 后，在同一就绪时限内重试健康 GET。超时保留原分配，会话创建和消息请求没有内部重放。运行状态缺失时，仍以归属校验和带认证健康结果共同确认就绪。

共用执行池配置 `opencode_provider.account_allowlist` 时，Gateway 以当前已认证 Worker 所属的账号 ID 判断新绑定准入。未列入的账号无法通过模型同步或中继创建绑定。空列表关闭新绑定，已保存绑定仍可按原账号与工作区恢复，普通账号注册独立配置。没有历史绑定且不在名单中的 Worker 在启动时不注入托管 OpenCode 中继和模型策略。省略名单的独占部署沿用原行为。

采用固定中继入口的共池部署显式配置布尔值 `opencode_provider.admit_new_bindings`。开关与旧名单互斥。Gateway 在 Worker 启动时下发固定托管地址，关闭开关后在创建绑定的入口拒绝新请求，并继续服务已有绑定和独立的普通注册。固定路由和旧中继共用原签名、归属、配额与回收链。已绑定的托管会话在同一 origin 和 API 前缀下接受已知路由别名，恢复仍核对原账号、项目和状态卷。

Gateway 可以统一设置 `provider_relay_origin` 和 `provider_relay_ca_file`。同一 Worker 的 OpenCode HTTPS 和 Codex WSS 共用 origin 的主机和端口、API 前缀及同一份只读部署 CA。Worker 使用系统信任并追加配置的 CA，维持证书链和主机名校验。省略统一 origin 时沿用公共 origin。旧 OpenCode 绑定继续核对已保存的中继身份。准入、消息签名和 Provider 分配语义保持原样。

Gateway 启用独立 OpenCode 中继后，通过现有已认证请求通道处理只读 `project.runtime.status`。请求只接受当前账号可访问的具体 `project_id`。Gateway 复用原账号环境、项目路径和共用执行池准入规则，返回固定的执行 Provider 和运行时标识、可选展示名称及准入结果。查询阶段无分配和工作区写入。Web 仅在 Code 普通会话草稿中将当前项目的结果叠加到原 Provider 下拉框，旧 Gateway 沿用原选项。首次实际发送仍由账号 Worker 和中继按原独立容器流程实施准入与分配，同一会话沿用已存的 Provider 与原生会话绑定。

账号级 `cloud.runtime.list` 返回默认运行时、当前账号的命名设备和部署模板。OpenCode 和 Codex 复用 `cloud.runtime.create`、`cloud.runtime.start`。创建提交模板、名称及创建标识，启动提交已有设备 ID。登记按账号、环境、Provider 和创建标识幂等，模板可用性由对应 Provider 准入决定。设备记录与项目无关，每个设备使用自己的 Provider 状态卷。OpenCode 无项目启动沿设备签名路径同步模型并确认健康，项目级的默认设备接口保留。

Codex 可在 `session_model_canary.memory` 按灰度账号指定 MiB 内存。模板和新分配使用相同的有效规格。已有会话选模绑定只在下一代尚未计划时应用新值，运行中的容器和已经计划的重试沿用原分配快照。变更内存保留绑定 ID、会话归属和状态卷。

支持会话选模的命名 Codex 设备公开 `session_models`。账号默认 Codex 通过模板的 `default_session_models` 公开相同能力，并在首次对话时按需申请。Code 普通会话的原模型下拉框从当前账号的 `models.list` 读取模型，按 `cloud.runtime.models` 返回的兼容 ID 筛选。Worker 按原账号目录解析选择，Gateway 在打开签名会话流时校验模型端点。会话保存模型 ID，续聊与恢复沿用。

Codex 设备通过原 Worker 签名 WSS 准备。新设备只用设备标识申请元戎资源、确认 Docker 实例并探测 App Server，不登记原生会话或解析模型。准备操作仅限账号工作区根及该账号已登记的命名设备。固定模型设备在物理回收后可按灰度账号原子迁移，覆盖账号默认绑定与命名设备并保留绑定 ID、状态卷及会话归属。模型密钥由 Gateway 中继使用，不进入设备目录或绑定表。

命名设备用于 Code 普通会话。Worker 校验账号设备、项目及目录，固化 `runtime_id` 和 Codex 的模型选择。后续发送、续聊与恢复沿用原绑定；已有会话的设备不可切换。没有设备 ID 的 Codex 会话使用已有共享账号绑定。命名设备和默认设备使用相同的 Provider 分配锁、持久状态机及回收机制。

OpenCode 和 Codex 用共同初始化器升级 `provider_bindings`。旧记录保留绑定、代次和实例 ID，`display_name` 默认为空。设备名称按账号和 Provider 唯一。两个 Provider 均按列名插入，兼容旧的无名绑定。数据库升级后应使用兼容该列的 Gateway。

`cloud.runtime.list` 在账号范围内只读返回同一名称、准入和绑定状态，端云桥只为这个确切方法开放无项目选择器的转发。项目状态查询继续核验具体项目。状态来自现有持久绑定和当前分配代次的已确认健康结果。Gateway 重启后，已分配但未重新确认的代次显示「待核验」。

`project.runtime.ensure` 接收可见的 Code 项目 ID 与 `provider_id=opencode-direct`。Gateway 使用原用户断言请求账号 Worker 的内部 `project.runtime.prepare`，由 Worker 重新读取项目记录及工作目录，复用首发的模型同步和签名健康中继。健康确认后返回公开状态。申请不创建平台会话、原生会话或 Turn。并行显式申请和首发共享原分配锁、账号绑定、镜像与原生状态卷。Worker 不支持该内部方法时返回可重试的不可用状态，正常首发沿原链路执行。

账号 Worker 经既有认证中继向自己的绑定同步由目录生成的模型。Gateway 仅接受固定 SDK 和字段的私有模型片段；未变化的配置只交换摘要。同步按绑定加锁并比较上一版本，沿用原有归属、空闲和物理回收检查。运行中的请求、待回复的审批或问题会推迟换代。替代实例复用原生状态卷和会话归属。浏览器只读取账号模型和准入结果。 账号目录声明的正整数上下文上限同步为 OpenCode 的 `models.<model>.limit.context`，保留原生输出上限回退。账号改动上下文时只更新私有配置版本，模型标识及凭据继续沿用。

启用 `opencode_provider.shared_runtime` 后，绑定固定启动栈的版本路径。Docker 边界按镜像 ID 校验本节点的授权和资产摘要，只允许只读的 `/opt/yuanrong-python` 挂载。缺失资产的节点在 Docker 创建前拒绝启动。操作员可在完成物理回收且下一代尚未计划时，停写并比较当前镜像后更新绑定快照。迁移或回滚保留绑定、项目授权、原生会话索引和状态卷。

共享版 OpenCode 发布清单同时固定新镜像 ID、启动栈树摘要和原完整镜像 ID。发布工具在所有指定元戎节点完成预置与核验后才输出 Gateway 配置及 Docker 边界参数。新节点先核验同一清单再接入调度。原完整镜像在节点保留，可按现有离线迁移流程回滚。

默认独立 Codex 按认证账号和 Worker 环境 ID 固定执行容器及状态卷。同一 Worker 的多个授权项目可共享容器。Gateway 将每个 Swarm 会话固定到原项目路径，容器为该会话单独持久化 CODEX_HOME。Worker 继续负责模型选择、原生线程映射、审批及取消。Worker 使用签名 WSS 连接 Gateway，Gateway 经带代次令牌的私有中继接到容器内的官方 App Server stdio。Gateway 保留连接令牌和模型 API Key，容器接收令牌摘要及限定模型的 Unix socket。同一绑定固定 Responses 模型连接配置，模型不一致时显式拒绝。已分配实例先核对元戎归属、Docker 物理证明，再完成带令牌的 App Server 初始化探测。

Worker 的签名 WSS 握手、就绪应答和双向帧收发由同一个异步事件循环处理。该循环以异步管道连接官方 SDK 的 stdio，远端关闭时取消仍在等待 SDK 输入的任务。

托管 Codex 完成或确认取消一轮后释放会话传输租约。容器内中继关闭本次 App Server 进程后进入空闲。回收检查 Worker 绑定无活动租约和中继无活动会话，元戎和 Docker 均确认删除后才推进代次。下一代重用状态卷和会话目录，原适配器按保存的原生线程恢复。镜像变更使用同一离线比较并交换流程，目标镜像需要同一 stdio 启动契约。

Worker 从已选账号模型配置解析显式 `context_window`，通过签名 WSS 携带此值。固定模型绑定将上下文容量随模型固定在每一代容器。会话选模的默认与命名设备为每条流分配模型路由，按所选模型生成只读目录，流结束撤销路由并清理目录。同一设备可执行选择不同模型的会话。App Server 通过原生 `model_catalog_json` 加载模型及上下文容量，未配置容量时沿用 Codex 原生默认值。端点和凭据继续由 Gateway 模型中继持有。

Codex 就绪失败时，Gateway 先匹配元戎实例的镜像、用户和挂载，再由 Docker 边界在同一物理槽位锁下核对无创建回执和容器 404，写入禁止迟到创建的该代记录。已写入创建回执或物理结果无法确认的实例继续使用常规回收。Gateway 持久化清退状态供重启后继续。元戎明确返回该实例已接收 kill、仅 Frontend 清理确认未闭合时，可以凭无物理创建的记录推进该绑定代次。其它错误保留待清退状态。新申请沿用原绑定、项目和状态卷。

就绪观测记录首次等待与失败复核，区分元戎 RUNNING 和认证健康检查，按账号、绑定及代次归因。观测不增加等待或更改生命周期。正式 Web 的选模拦截通过原账号认证上报固定原因码，记录 Gateway 生成的事件 ID、认证账号 ID 和原因。两个日志事件都可按事件 ID 去重。上报不写会话，不分配 Provider，Worker 准入保持独立。

独立账号服务是账号库唯一写者；环境库只保存账号引用、固定镜像、注册意图、实例操作回执和代次。注册operation_id在账号权威与环境意图间闭合，密码不进入环境库。首版单控制面写者，不声称分布式租约。

插件保留原HTTP路径及cloud.environment两项兼容RPC，并注册S_04规定的GitHub/GitCode项目操作；原装配层注入服务，不覆盖session.execution.options，不另建创建/轮询/执行连接。原Router/AgentManager唯一持有物理生命周期；通用生命周期策略只注入启动快照、回执和认证。Core、协议、Runtime状态机不复制。

NEW→CREATING→ALLOCATED；未知结果→UNKNOWN，清单零匹配不授权再次创建。READY来自物理running及AgentServer应用ACK，不是持久化权威状态。DELETING只在原实例明确不存在后转DELETED，再增代次/operation_id；固定镜像和工作区保留。删除核验绑定归属/代次，内存清理按预期instance_id比较；迟到回执不能删除新实例。启动清理跳过本控制面旧账号实例；普通网络故障不触发云实例重建。

登录会话与模型OAuth分离。原Authenticator返回的可信主体和可选请求/投递guard经过原WS、队列、HTTP文件出口。身份上下文仅在进程内，Cookie不进入E2A或日志。每代实例断言绑定身份、目标、有效期、用途、防重放及撤权摘要；缺失云角色凭据/工作区绑定时拒绝。维护仅允许明确白名单，已失效用户作用域不能降级成维护。注销权威后写当前代次屏障；直接权威撤销的在途断言上界15秒，Gateway请求/输出重新查权威。已在Runtime执行的任务遵循原取消/结束机制。

每账号独立/data及config目录；凭据只读，UID/GID与0700/0600持久目录匹配，不挂控制/账号库。相对目录越界和符号链接逃逸均按解析后的根包含关系拒绝。原模型/工具权限接口继续路由原执行侧，不引入第二权限引擎。

旧账号缺绑定不新建默认实例。显式导入只接受兼容凭据/归属/代次与指定旧镜像、目录；不自动迁移旧库/六字段凭据。完整UI/跨宿主目标选择/同步与真实部署验收不包含在本契约的已验证范围。使用方法见docs/zh/cloud-workspace.md与docs/en/cloud-workspace.md。

实例请求的认证拒绝在Front传输边界明确关闭WS（1008），不得让后台解析任务异常变成客户端静默等待；格式损坏/撤权文件不可读均按拒绝处理。Runtime/协议不新增状态。三角色候选共享按锁依赖层，具体元戎runtime/SDK兼容性必须独立实测。

部署身份契约：元戎rootfs.user使用POSIX登录名，不接受Docker式UID:GID文本。Gateway在准备默认快照前解析账号并确认uid/gid与私有卷创建者一致；角色镜像提供相同登录名及数值UID/GID（候选agentos=1000:1000）。固定镜像核验必须覆盖该映射；已有绑定的镜像/身份快照不被新默认配置覆盖。

对账兼容：元戎GET不返回name时不以名称缺失否定真实回执，但必须同时精确匹配私有工作区、代次认证目录的只读挂载、固定镜像及运行用户；返回name时仍校验一致。多候选或缺失任一必要字段保持UNKNOWN，不能重发POST。元戎FATAL按明确失败处理。

容器卷准备必须包含私有agent/config/home。数据卷会遮蔽镜像预建目录，HOME=/data/home必须在基础设施启动器导入前存在；已有HOME数据保留，符号链接和宽权限拒绝。单实例关闭应以传输错误唤醒连接等待者，不把资源回收误当作取消业务HTTP任务；进程关闭仍保留原取消语义。

原实例策略为账号运行实例注入 `CODE_PLATFORM_ROLE=account-instance`。该角色首次生成账号配置时，在原配置写锁内确认目标文件缺失，从随包模板写入 Codex 和 Claude Code 的初始启用项。配置已存在时，启动、重试及复用原数据卷重建均沿用账号选择，包括明确关闭两项后的空列表。本地角色走原模板。执行器可用性仍受镜像依赖和会话模式约束，执行时按原接口验证所选模型。

账号云端网页的 Codex 与 Claude 设置读取经原账号路由转发的 `config.get` 执行器目录。目录中的 `disabled` 表示账号关停，允许沿用 `config.save_all` 的开关。明确的 `sdk_not_installed` 与目录未返回分别显示缺少 SDK 和状态不可用。云端内置执行器的探测不执行浏览器提供的路径，也不调用桌面安装器。本地设置沿用原检测和安装路径。

- Web/FastAPI 适配层必须保留完整 AuthResult 扩展，通过原 `apply_auth_result_to_ws` 传递请求及回包校验回调。账号模块显式贡献 `routing_user_id`，Web路由优先使用该可信身份；未贡献时沿用旧 IAM 用户名映射，不把所有 IAM UUID 改作工作区标识。
- 实例 WebSocket 握手拒绝应映射为环境不可用（HTTP503），保留ALLOCATED回执，重试不得重复创建。
- HTTP插件贡献为可选能力；既有仅贡献WebSocket的插件没有 `http_routes` 方法时仍可装配。元戎代理租户必须匹配部署实际租户，不把任务标签当成租户权限边界。

云文件边界：启用账号实例策略时，原 `/file-api` 读、写、列表、mkdir 经既有 Router/E2A 与实例认证进入 `WorkspaceFileAdapter`，不调用元戎 SDK 文件端点，也不在失败时回退。未启用账号实例策略的旧客户端保持原契约；这不代表旧元戎文件路径已得到同等加固。

执行根由启动策略注入 `JIUWENSWARM_CONTAINER_FILE_ROOT=/home/agentos`，不得由请求覆盖；缺失配置/平台不支持安全描述符时拒绝访问。逐级目录 FD + `O_NOFOLLOW` 打开根、父目录和目标，读写只接受普通且单链接文件；目录列表不跟随/返回链接。禁止 `..`、NUL 与根外路径。打开后的父目录被改名并替换为链接时继续持有原目录 FD，不重新按字符串打开。此约束针对文件接口，不等价于同 UID 任意代码执行隔离或容器逃逸防御。

`file.workspace.read/write/list/mkdir` 为现有 ReqMethod/codec 的增量方法；当前锁未提供该成员，沿现有 `common/schema/message.py` 最小兼容注册方式补齐，不复制枚举、信封或状态机，不修改依赖安装文件。每块最大512KiB，列表最多10000项/递归64层；上传保留原路径与返回格式，使用原 E2A 分块，不新增文件服务、存储或队列。Gateway/Agent须匹配该能力；旧固定镜像不自动升级，不支持时安全失败。

范围：本次闭合云账号绑定的 `/file-api` 越界；附件、URL导入、工具文件操作、签名资产下载各有独立契约，不能将本次结果外推为所有文件入口或跨账号共享日志隔离验收。实际候选及验证结论见故障记录 B_20261110_0135_cloud-file-boundary。

基础设施验收边界：平台请求的私有工作区/凭据挂载不是实际容器全部挂载的证明。云端账号实例不得看到其他账号或平台日志；集中采集归宿主运维，必须独立核验实际追加挂载及进程权限。未接入私有日志部署边界的Docker底座不满足该要求；不向Gateway加入另一日志服务，不把Supervisor专属私有日志设置用于Docker。

## 预建执行池绑定契约

运维可设置resource_pool_id，将池标识及原frontend_endpoint/namespace/function_version_urn固化至已有环境profile。读取、注册恢复或导入遇到不一致即拒绝；旧无池绑定不会自动归入新池，移除配置也不能绕过检查。此项仅防止重定向，当前单Gateway仍使用一个原Router端点，不创建或选择元戎资源池，不代表日志隔离通过。启用需独立状态或另行审核迁移；不得原地改旧部署。此契约不声明已实现真实多池调度。

## 可替换的日志部署边界

平台的稳定契约是账号环境日志隔离结果；Gateway/Router/Runtime及账号/环境库不依赖日志代理类型、端点或目录映射。部署可暂用deploy/cloud-workspace/docker_log_boundary.py，以受管/data工作区为键替换已配置共享日志bind源并保持目标路径；原Router/元戎保有创建/回收权威。

命名规则由可信部署侧必填workspace-name-pattern提供，仅匹配目录名，无隐式env_/u_默认。平台实例生成环境ID的既有规则不变，由装配传入相应正则。直接父根、规范路径、无链接、属主0700、明确镜像/非root用户及唯一/data约束独立于名称规则。配置错误或缺失安全失败；兼容规则调整不改变同工作区日志映射，不增加数据库记录或自动迁移。

当前代理仅向可信宿主控制进程开放Unix端点，不是通用Docker授权或所有挂载过滤。采集/配额/保留归运维；日志随持久工作区保留，不按epoch清空。替代机制必须先验证同一组实际挂载/读写隔离/生命周期/故障拒绝结果，再切换部署接线；已有容器不因配置自动改变挂载。停发/对账后才退出代理，历史日志保留，失败不得回退未隔离共享根。旧账号、固定镜像、凭据及数据不因替换日志实现自动改变。

完整部署参数和可执行装配示例由deploy/cloud-workspace/LOG_BOUNDARY_CONTRACT.md维护；本契约不声明上游原生替代机制或生产可靠性配套已实现。

部署侧运行保障不改变本契约的状态权威：日志适配器只限制连接/IO资源、清理自己的socket并交由原生服务管理器恢复进程，不重试Docker创建/删除。代理断开时，原实例链可在结果未知时保留原回执，或在删除完成条件满足后记DELETED；启用physical_verification的绑定必须同时取得原API404和物理完成确认，只有DELETED允许后续显式ensure推进epoch。观察回执时须考虑原链异步清理，不把“当次未就绪”等同于永久保留ALLOCATED，也不凭代理恢复判定实例已恢复。

历史缺口：仅凭元戎API404不足以证明物理缺席，曾出现created残留及下一代重复创建；旧候选证据见PLATFORM_CLOUD_LOG_ADAPTER_RELIABILITY_20261110。当前显式启用绑定按下节要求补物理完成确认，隔离修复结果见PLATFORM_CLOUD_PHYSICAL_RECONCILIATION_20261110。

## 物理删除完成确认

显式配置 `resource_reconciler_socket` 的新绑定固定 `physical_verification=true`；禁止运行时静默关闭或给旧绑定自动补入。原Router两个删除入口均在元戎确认不存在后调用可选 `confirm_deleted`，成功才注销/移除内存实例并落DELETED。策略使用持久绑定校验instance_id/epoch/DELETING，向受限部署接口提交工作区、凭据目录、固定镜像、执行用户和实例ID；未确认时保持DELETING，ensure继续原回收步骤，不新建。SDK/Runtime/账号权威不变；无该能力的历史部署沿用旧行为，不能宣称已获得物理保护。

部署实施与退出契约见 `deploy/cloud-workspace/LOG_BOUNDARY_CONTRACT.md`。Gateway 通过受限接口请求确认。部署侧使用工作区唯一容器名、代次标签和持久回执防止重复分配。元戎原实例返回 404 后，可清理归属匹配、从未启动的容器，以及回执记录的同一已退出 Worker。清理使用非强制删除，保留数据卷，并核对原容器 ID 已不存在。归属不符、派发未确认或容器仍运行时保留原代次。

所有用户消息入队（包括补充输入、演进审批回答和自动审批派生消息）必须复用现有 publish_user_messages / publish_user_messages_nowait 身份捕获入口；出队恢复原作用域，发送时仍查账号权威。无作用域的后台事件不借用其他请求身份，令牌不写入消息或持久化。

## 云端 Web 账号入口

云插件沿用 `/api/v1/auth/organization` 默认路径。状态的 `session_revision` 为当前会话 token 的 SHA-256 前 24 位，仅是 UI 变更投影，不授予权限。状态与其他账号响应均 no-store，cookie 保持 Secure/HttpOnly/SameSite=Strict。Web 静态服务、HTTP 及 WS 对外使用同一 HTTPS origin，与 public_origin 一致。

Web 复用 codeswarm 登录、注册、凭据失效清理和退出行为。身份确认和环境 READY 后挂载 App/WS。首次分配由用户发起，已有 ALLOCATED 经原 ensure 确认应用就绪后恢复，DELETING 通过同一入口继续对账。Gateway 按账号合并并发 ensure，单个请求取消后仍可完成共享操作。ensure 的 503 保留 `ENVIRONMENT_UNAVAILABLE`，可附 `reclaiming`、`allocation_failed`、`worker_not_ready`。页面在等待回收或 Worker 就绪时自动退避重试，分配失败可手动重试。

已确认云账号后，权威不可用不得退回匿名/本地模式；挂起旧界面并关闭连接，重试重新核验。身份或会话版本变化通过整页导航丢弃原内存状态，仅同一已核验主体可保留会话 URL。退出未确认成功明确报错，不显示退出成功。

## Web 恢复与部署失败契约（2026-11-11 修订）

同身份仅指服务端新探测返回的 actor、authority、subject、session_revision 全部一致且认证有效；故障前 ready 状态恢复时不清偏好、不整页导航、不重复 ensure。环境已 READY 而身份复核失败，恢复仍复用这一就绪结果，执行请求继续由原服务端鉴权。主体/会话版本变化、撤销仍清理隔离缓存并走原入口；不能用旧身份缓存放行。持续故障仍卸载 App，未发送草稿保存不在本次保证范围。

Web RuntimeResume 将有 worker_instance/cursor/dispatches 的权威快照作为重放覆盖边界：已终态或快照范围内已缺席 dispatch 的旧重放不重新开启 UI 输出；必要时发出既有 runtime.history_required，由原历史加载与元数据链对账。首次空闲且无待交互快照可推进恢复游标，避免从零回放整个旧日志；运行中、待审批和已经观察到的输出保留原游标语义。工作进程变化重置边界；缺元数据的旧协议保持兼容，不伪造时间/终态，不重发 chat.send。

云端首次进入通过 `POST /api/v1/auth/organization/environment/ensure` 验证已绑定实例就绪。该路径使用 Web 代理的175秒长等待，浏览器仍使用150秒，普通接口使用30秒。

Web/TLS 失败恢复只属于可替换部署层 deploy/web/proxy_switch.py。停服前检查材料/哈希/镜像/归属/证书/语法；旧容器保留 ID，失败仅移除本次替身并恢复原角色；补偿失败明确报需人工恢复，不把其记作成功。账号/环境/Runtime 不依赖该脚本。单操作方、有界停机与保留容器代价见 deploy/web/README.md。

云实例角色尚未装配分享导出的Agent文件链。Gate通过可选shareExportDisabledReason装配原App/ChatPanel；控件禁用并显示原因，启动恢复不发送/share-api查询，不删除已有导出任务记录。本地角色未传入该限制，保持原行为。此项是UI能力声明，不替代服务端既有拒绝；完整云导出实现与旧runner链接访问仍不在已支持范围。

### 首次待审批页面恢复

WebClient仅在Worker完整执行快照确认全部未结束执行等待已有控制、且页面尚未观察运行事件时，可从快照游标订阅并恢复原pending_interactions。缺少快照、运行或排队执行仍走原增量重放；已观察输出不跳游标。较新事件推进后的旧快照不得重新激活控件；等待控制不因handler已返回或片段终态被当成执行完成。历史来自原持久历史接口，用户输入不得因恢复重发。


## 可选部署运行安全装配

私有Docker入口可选调用独立runtime_security模块，固定清单与操作员文件摘要、非特权、CapDrop=ALL、no-new-privileges及专属AppArmor／seccomp；只装配原请求，原物理回执附加策略摘要，不新增环境库或生命周期。完整契约由deploy/cloud-workspace/RUNTIME_SECURITY_CONTRACT.md维护。

业务层权限映射不变；workspace-write仅限制写入，不提供同UID控制凭据读取保密性。新装配的启用须在可信服务与命令凭据边界验证后，不能以命名空间探针成功替代完整验收。当前候选未启用，旧部署无此防护，不宣称已完成沙箱修复。


可选目录同步接缝：原Router的send_existing_request只复用READY且物理ID匹配的实例和原签名传输，不创建、重建或在网络失败时回收实例；普通send_request保持原行为。原EnvironmentStore.guard_binding在短同步提交期间串行化原绑定变更，锁内不等待网络。原实例ServiceAuthenticator仅公开账号、逻辑环境、epoch及工作区摘要，不暴露签名秘密；account-instance角色校验实际数据根后导出显式所选项目元数据。目录来源生命周期与实例生命周期分离，细则及验证限制见S_03_data-sync-directory和F_20261112_1545_platform-directory-sync；不新增实例创建器或后台执行调度。


P1S-02本地UI通过固定HTTPS目标复用本账号服务；同源HttpOnly同步Cookie不替代执行账号或原云登录入口。目录同步专用连接的原账号鉴权结果限制RPC前缀，原WebChannel不为其上报执行连接/断连，因此不预热或触发延迟回收；普通Web/TUI生命周期不变。逐请求和交付前账号校验仍保留。当前契约和限制见S_03_data-sync-directory。

## 部署证书生命周期

证书签发/续期归部署层标准CA客户端，见 `deploy/tls/README.md`。账号session有效期与证书有效期相互独立，证书轮换不修改账号库、权限或Runtime状态。内部TLS可在同网络命名空间的专属代理终止；跨主机连接必须验证正确SAN和可信CA，应用只持有CA公钥。

续期成功须验证实际服务新握手的证书，不能仅以文件更新或reload退出0判定。版本化证书目录整体挂载，错误候选不发布，加载失败回退并告警。CA根信任持久化且不自动替换；到期/续期/加载故障和监控停摆应由部署监控捕获，不在业务热路径增加缓存授权或权限豁免。

账号服务本机提供测试账号运维重置命令。运维在属主私有配置的 `resettable_test_user_ids` 中指定测试主体，并提供匹配的 authority 和 user ID。命令复用 scrypt 密码格式，在同一事务中替换密码、撤销该主体仍有效的登录并写入运维记录。登录签发时再次匹配已校验的密码哈希。账号 ID、实例代次和项目归属沿用原绑定。配置默认关闭此能力，交互或管道输入的密码只在进程内处理。用法见 `deploy/cloud-workspace/README.md`。

单账号镜像维护使用原绑定库。已启用物理核验的账号在回收到 DELETED 后可以按账号、环境、代次和原镜像匹配更新固定镜像。离线运维命令持有既有单写锁，在同一事务中写绑定及幂等回执。原调度器负责下一代次与原工作卷挂载。回滚使用新代次、反向镜像和新的请求 ID。

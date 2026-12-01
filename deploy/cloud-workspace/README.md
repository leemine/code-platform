# 独立角色候选构建

本目录为后台候选构建入口，不是现网部署脚本。`account`、`gateway`、`agentserver` 三个 Docker target 共享同一 wheel 和按锁依赖层，分别使用独立账号 HTTP、原 Gateway、原 AgentServer 入口。账号角色目前共享完整依赖层，不声称已裁剪为最小依赖镜像。

## 构建约束

当前基镜像固定为 CPython 3.13.15 / Debian bookworm / Linux amd64。构建用解释器必须与其 ABI 匹配；不要将其他 Python 版本的 venv 直接复制进去。元戎配置中的 runtime、SDK 与容器启动方式仍需在独立资源池实测，不因手动 Docker 启动成功便视为已兼容。

在任务专属目录用 `uv venv --relocatable --python <匹配解释器> deps` 创建空环境，再以 `UV_PROJECT_ENVIRONMENT=<deps绝对路径>` 执行 `uv sync --frozen --no-dev --extra native --no-editable --no-install-project`。离线缓存齐全时加 `--offline`。不得复制日常开发 venv、引入本地 Core editable 或改写锁文件来通过构建。

从 Git 文件清单和本任务未提交源码建立新的干净源码快照，在快照中执行 `uv build --wheel`；不要复用工作区 `build/`、egg-info 或旧 wheel。已发现 setuptools 旧缓存会把删除的 `cloud_workspace/__main__.py`、`yuanrong.py` 重新打包，必须检查这两项缺席，并逐文件比对 wheel 与候选源码。

构建上下文仅包括 `deps/`、`dist/*.whl`、本目录 Dockerfile/verify_dependencies.py、原 `uv.lock` 和生成的 `candidate.json`。将 `context.dockerignore` 复制为上下文 `.dockerignore`。清单包含 `base_sha`、未提交候选说明、`lock_sha256`、`wheel_sha256`、`source_sha256`（wheel 内源码路径到 SHA256 的映射）。不得将账号库、私有配置、TLS 私钥、用户目录或整个源码工作区放入构建上下文。

Gateway 的 GitHub 设备授权还需要官方 `gh_2.104.0_linux_amd64.tar.gz`，从 GitHub CLI 的 `v2.104.0` release 获取并放在上下文根目录。固定 SHA-256 为 `98cb101ad87dbbd3f6b2f2bfcbd43197ccd07643140121d8a9cfaa91eadbc24e`，Dockerfile 在提取前核对；`context.dockerignore` 允许此归档。只将 gh 放入 Gateway，账号与 AgentServer 不继承该阶段。不携带宿主 gh 配置或凭据。

分别执行 `docker build --network=none --target <角色> -t <专属候选标签> <上下文>`。安装前检查 wheel 摘要，安装后校验源码、所有已安装包版本、VCS 仓库/提交及实际导入路径；再对实际运行的各角色执行 `uv pip check --python /opt/venv/bin/python`。基础镜像、wheel、锁文件和三角色镜像 ID 均需留档，不能仅记录分支名。

## 运行边界

新建隔离工作区在首次模型调用前，必须通过原配置装配路径合入
[显式 Default 权限片段](runtime-permissions.yaml.example)：`permissions.enabled: true`、
`permissions.mode: manual`。该文件不是完整配置，不自动加载，也不覆盖既有工作区或用户已选择的权限。
缺省字段不能当作 Default：当前配置面板对缺失 enabled 返回 false。
就绪验收同时核对原 `config.get`、UI 权限选择和实际 Provider 有效权限；Codex 应为
workspace-write/on-request。用户可通过原 UI 显式切换，单次审批不得写成持久权限提升。
此要求属于部署装配，不修改 Gateway、Runtime 或 Provider 的全局缺省行为。

- 账号：`--account-auth-file` 指向独立 0600 配置；非回环监听必须提供 TLS。仅该角色挂载账号数据库。
- Gateway：原入口加 `CODE_PLATFORM_CLOUD_CONFIG`；原 AgentOS Router 与插件的 endpoint/URN/namespace 必须一致。只挂载所需账号服务地址/CA、环境控制状态和受管工作区，不挂账号密码库或 TLS 服务端私钥。
- AgentServer：平台只声明本账号 `/data` 和本代只读 `/run/jiuwenswarm`；实际元戎还会注入 `/home/agentos` 工作区别名及共享运行时日志目录，完整挂载隔离需另行验收；镜像内 `agentos` 用户固定 UID/GID 1000:1000，配置传入用户名而非 `UID:GID`（元戎会拼接 `/home/<user>`）；Gateway 核验用户名对应当前 UID/GID，云角色缺少凭据拒绝授权。保持原 Runtime/协议。
- 验收容器使用任务标签、资源限制、专属数据及网络。只有本任务容器可以停止/清理；禁止向测试集群挂载共享宿主 Docker socket，除非另有明确审批。完整自动调度使用用户指定测试资源；本轮通过指定服务器的既有元戎API接入新命名空间，不给候选容器挂共享socket。

本轮镜像验证范围是后台角色，不含完整账号 Web UI、外部 Provider CLI/模型业务调用、跨节点共享卷和现网部署。日志/证据见管理仓同名 `PLATFORM_CLOUD_ROLE_E2E_20261109` 记录；服务器真实创建/回收结果以该验证记录为准。

## 元戎启动层

现有 Python3.11 元戎池可使用 `Dockerfile.yuanrong` 的 Agent 专用启动层。输入必须是已核验 Agent 镜像、固定 CPython3.11归档、公共SDK文件及逐文件摘要清单，另含 `agent_dx_executor-0.1.0-py3-none-any.whl`（SHA256 `8ee5c5996df3a582bc306aea1bd216005daae3038082a029007857c72c616279`，未改动官方源码 `fd018bff904d473690de1a578d5d1f7a5ef44c15` 的已有构建产物）。仅 `import yr` 成功不能证明启动层齐全，必须实际导入 `yr.agentexecutor.handler` 并验证元戎启动。安装器的 `--break-system-packages` 仅作用于新镜像专用解释器，不对宿主或既有实例安装包。产品仍从 `/opt/venv` 的 Python3.13按原uv.lock导入；SDK放独立解释器目录，不能用全局PYTHONPATH污染产品依赖。该启动依赖另行留档，不属于产品uv.lock。部署前实际核验两个解释器导入、镜像内用户名/UID/GID与只读凭据挂载；不修改外部SDK源码。

`HOME=/data/home` 位于持久卷内；Gateway 在准备新实例时创建并校验此私有目录，不依赖镜像内会被挂载遮蔽的目录。实例回收关闭连接以普通错误通知在途请求，不取消上层 HTTP 请求任务。

## 日志隔离部署与发布边界

B01云文件API已修复；B02通过本目录docker_log_boundary.py在专用Docker测试底座完成双账号定向修复验证。未接入适配器的旧底座仍会共享日志，不因此获得防护。当前尚未达到生产发布条件：代理最小运行保障已进入本轮专项与服务器故障验收，日志采集/配额和完整使用面兼容验收仍待；具体通过/未通过项以最新验证记录为准；不部署现网。

适配器提炼自codeswarm24f29148，定位为可退出的宿主部署组件。受管目录规则由必填--workspace-name-pattern显式提供，平台装配配置env_[a-f0-9]{32}，实现中不再硬编码账号或环境命名。宿主运维创建0700控制目录及私有日志根；socket只能供可信控制进程访问，不能挂入Agent或公开TCP。以原参数指定固定镜像、agentos登录名和实际UID、workspace-root、private-log-root及真实shared-log-dir。必须将元戎启动环境DOCKER_HOST与使用到的runtime_launcher.docker_host都设为同一unix://私有socket；仅改一处或使用tcp://可能绕过预期接线。核对实际日志路径，不从CLI日志前缀推断自动挂载源。

原Docker create里的共享日志源被替换成本环境私有目录，容器目标路径保持。原Router/元戎负责生命周期；平台没有新增调度器或日志服务。宿主采集需改读私有目录，并制定配额、轮转、保留与清理策略；账号可修改自己的运行日志，审计应另由受控采集保管。对完整挂载、进程身份及重建后隔离做实测，不用chmod000、只读共享根或叠加挂载冒充隔离。升级元戎/Docker时重验实际API与挂载格式。

前一硬编码规则候选25项专项、16账号/8WS/7生命周期通过，双账号初次与代理重启/实例重建后私有日志正常且互不可读。合成轮转验证不等于SDK自动轮转、所有Docker流式接口或多节点验收。该历史候选未含服务托管；现有[systemd模板](systemd/code-platform-log-boundary@.service)仅用于显式装配和专属验收，不自动启用现网；完整检视、代价及证据见管理记录PLATFORM_CLOUD_DOCKER_LOG_BOUNDARY_20261110。

## 可选预建执行池绑定

resource_pool_id仅固化部署侧池标识及原endpoint/namespace/URN，防止配置变化静默重定向已有绑定；不是元戎选池参数或日志隔离开关。当前一Gateway仍只接一个原Router端点。已有无placement绑定不能直接启用此配置，已绑定记录不能直接移除或换池；需要独立状态及明确迁移审核。它不是本次日志适配器前置，本次未启用；无需因日志修复先安装K8s。

## 临时适配器的接入与退出

完整参数表、启动示例、兼容说明与替换验收见[日志部署配置与退出契约](LOG_BOUNDARY_CONTRACT.md)。命名规则参数化后的43项本地专项通过（含真实CLI/Unix socket与假Docker端点）；同一脚本SHA256 3be037d7已在113.207.105.228新专属底座完成显式配置、三轮双账号日志隔离、人工代理重启及原链回收重建复验，见管理记录PLATFORM_CLOUD_LOG_ADAPTER_SERVER_20261110。该结果不代表自动恢复或生产上线条件已完成。

平台只依赖日志隔离结果，不持久化代理类型/地址。替代方案先在隔离环境通过同一组结果验收，再按原生命周期切换部署接线，最后退役代理并保留历史日志；无须改账号/环境数据库或Gateway/Runtime接口。缺少有效规则则拒绝启动，不回退硬编码规则或未隔离Docker入口。

## 部署适配器运行保障

适配器新增连接容量、请求/上游/流空闲超时，SIGTERM清理及持有操作员文件锁的显式残留socket恢复。容量满时503，上游失败/超时且未开始响应时502，响应已开始则关闭；不重放Docker操作，也不自动回退。用原生systemd托管及启动频率限制，不引入平台监督服务。完整参数、可信目录前提及故障回执规则见[配置契约](LOG_BOUNDARY_CONTRACT.md)。本轮源码与服务器故障验收对应PLATFORM_CLOUD_LOG_ADAPTER_RELIABILITY_20261110；旧脚本的手工重启结果不冒充本版本自动恢复证据。

示例服务的Type=exec表示进程已执行，不等价于适配器/Docker就绪；启动元戎前仍须核验实际私有socket、指定上游和两处Docker端点配置。模板需操作员按实际安装路径、固定摘要及独立数据根装配，不自动安装、不enable现网服务。

**本轮故障验收存在阻断：** 代理在Docker创建成功但响应未返回时崩溃，原生托管能恢复代理，但原实例链可能在元戎API404后留下未启动Docker容器，并允许再次创建。不能把代理恢复或API404单独当作物理唯一性通过；当前候选不得因此进入现网。不得向适配器加入隐式重放或无归属回收来掩盖该缺口。详见PLATFORM_CLOUD_LOG_ADAPTER_RELIABILITY_20261110。

物理对账是独立于日志私有化的可选部署能力。新专属底座启用方法及六参数契约见[LOG_BOUNDARY_CONTRACT](LOG_BOUNDARY_CONTRACT.md)；[systemd附加模板](systemd/physical-confirmation.conf.example)仅为人工审阅模板，未安装现网。确认目录必须预建，Gateway只读挂载该目录；完整Docker端点及派发回执均不挂入Gateway或Agent。关闭服务会阻止未决删除后的重建，不应回退绕过确认。

当前已验证候选的配置核对、逐状态恢复与交付边界集中见[CANDIDATE_HANDOFF](CANDIDATE_HANDOFF.md)；旧阶段缺口保留历史记录，不继续作为本轮收尾的新增开发任务。

## Codex运行安全装配候选（2026-11-11）

新增可选独立安全装配及无模型探针，见[配置、验收与退出契约](RUNTIME_SECURITY_CONTRACT.md)／[English](RUNTIME_SECURITY_CONTRACT.en.md)。原日志／物理确认入口仅补调用，不新增创建回收链，SDK及产品默认权限不变。当前真实探针显示命名空间可用、写边界生效，但同UID工作区外合成控制文件仍可读，因此不能启用于真实账号；未修改现有systemd或113运行配置。

## 独立 Codex 执行实例

托管 Codex 执行容器和配置仅在所选账号启用。镜像、共享启动栈摘要、物理确认及回滚见[独立 Codex 发布](CODEX_RELEASE.md)。

## 统一 Provider 中继和 CA

Gateway 可用 `provider_relay_origin` 指定一个 HTTPS origin。OpenCode 从该地址生成 HTTPS 中继，Codex 从同一地址生成 WSS 中继，包括相同的主机、端口和 API 前缀。省略该项时沿用 `public_origin`。准入和签名继续由各 Provider 的中继处理。

使用内部 CA 时，在 Gateway 配置 `provider_relay_ca_file` 为各 Worker 调度节点上相同的绝对路径，文件中只放 PEM 格式的公开 CA 证书。将文件放在账号工作卷及 Gateway 状态目录外，由运维管理。Worker 启动时只读挂载这份文件。两个中继都保留系统信任、证书链和主机名校验。仅指定统一地址时使用系统信任。两项均省略时保留原客户端默认信任设置。其他出站请求继续使用各自的 TLS 配置。

配置由 Gateway 在 Worker 启动时下发。为已部署环境补齐 CA 时，保留现有中继 origin 和 API 前缀，再按原环境 ID 和工作卷重新创建目标 Worker。已有 OpenCode 会话仍以现有 origin 核验中继身份。若同时要更换 origin，需单独规划已有绑定的恢复。

Set `provider_relay_origin` to an HTTPS origin to use its host and port for both the OpenCode HTTPS and Codex WSS relays. Both relay URLs use the configured API prefix. The default origin is `public_origin`. For a private CA, set `provider_relay_ca_file` to the same absolute path on each Worker node. Place the public PEM CA bundle under deployment control outside account volumes and Gateway state. Worker startup mounts it read-only. Both relay clients retain system trust and verify the server certificate chain and hostname.

When adding a CA to existing sessions, keep the relay origin and API prefix and recreate the target Worker with its existing environment ID and work volume. Changing an OpenCode relay origin requires separate recovery planning for existing bindings.

## 独立 OpenCode 执行实例

在云工作区配置加入可选的 `opencode_provider`。启用后，Gateway 通过原元戎
Frontend 管理 API 按账号、稳定 Worker 环境和 Provider 为新的 OpenCode 会话分配实例。
同一个 Worker 下的多个项目共用 OpenCode 实例；不同账号分别分配。已有会话通过原中继
和项目绑定继续使用原状态卷。部署方提供固定镜像摘要。

```json
{
  "opencode_provider": {
    "image": "sha256:<OpenCode 容器镜像摘要>",
    "cpu": 1000,
    "memory": 1024,
    "idle_seconds": 300
  }
}
```

镜像包含官方 `opencode` 和 `sh`，并支持 Worker 现有的 POSIX 运行账号。
用户在原账号模型设置中保存兼容的 OpenAI 接口模型后，就可以在原选择器中选用。新建或继续会话时，Worker 将最新账号配置转换为 OpenCode 的私有启动配置。Gateway 通过账号认证中继核对摘要，只有配置发生变化才传送模型片段。运行时仍向实际 OpenCode 实例确认所选模型。模型服务地址和凭据保留在服务端。

可选的 `opencode_provider.model_config` 指向运维自有的私有 JSON，可提供已有原生模型及部署默认值。旧绑定继续沿用其原生配置。省略该文件时，新绑定直接采用兼容的账号默认模型，账号默认不可用时采用首个兼容模型。新版本 Gateway 上线后重启账号 Worker，使其获得同步能力。

账号模型变更在当前绑定空闲时应用。执行、审批或问题仍在等待时，Worker 等待到会话初始化超时，用户可在当前操作结束后重试。新进程复用同一状态卷、项目归属和原生会话 ID。历史会话保持原来的账号模型 ID，模型连接设置变化后下一轮使用更新的设置。已删除或不兼容的选择会提示用户改选。

**OpenCode 灰度观测**

采集时按 `event_id` 去重，同一日志记录经不同处理器投递时保持这个标识。

- Gateway 日志 `opencode_provider_readiness` 记录账号、绑定、操作 ID、代次、就绪阶段、结果、耗时、预算及认证探针次数。首次就绪尝试用 `attempt=initial`，同一操作可在超时后重试。已经就绪的操作仅记录失败的复核，标为 `attempt=recheck`。聚合首次就绪尝试的超时率时以 `attempt=initial` 的记录为分母，按 `stage=yuanrong_running` 或 `stage=authenticated_health` 分项。需要统计受影响的生命周期时，再按 `operation_id` 去重。
- 正式 Web 在模型选择被拦截时，通过既有同源账号鉴权上报原因。Gateway 日志 `opencode_web_model_rejected` 记录事件 ID、认证账号 ID 和有限的原因代码。它统计收到的客户端上报，Worker 的实际准入结果仍由原入口处理。上报失败不影响页面提示、会话或 Provider 生命周期。

The Gateway emits `opencode_provider_readiness` for initial readiness attempts and unsuccessful rechecks. It distinguishes the YuanRong RUNNING wait from authenticated health checks and records the elapsed time, budget, and probe count. Hosted Web reports blocked model selections through the existing authenticated same-origin account route. `opencode_web_model_rejected` includes the authenticated account ID and a bounded reason code. Deduplicate records by their Gateway-generated `event_id`. Failed telemetry does not affect selection or execution.

动态选模使用与 Worker 模型目录一致的 OpenCode 模型映射。模型配置随实例的稳定
绑定保存，运行认证与原生状态保存在 Gateway 管理的目录。管理目录及项目
路径必须能被执行池以相同路径访问。

新启动的账号 Worker 获得由 Gateway 确定的 HTTPS 中继地址。现有 Worker
需要重新启动才能读取该地址。开启后，使用已登记云项目的 OpenCode 会话
通过中继运行，项目目录仍来自原 ProjectStore。共享容器挂载该账号 Worker 的项目文件根、
独立的持久状态和本代只读启动配置。各项目共享进程的文件访问范围。Gateway 继续校验项目目录，
按项目校验原生会话、事件和审批回复。受管中继使用现有 Default 审批控制，新账号的全局权限设置只影响支持该设置的执行线路。

托管实例由 OpenCode 执行默认审批。启动配置的通配规则须为 `ask`，`question` 为 `allow`，`task` 为 `deny`。冲突的工具或 Agent 权限配置会阻止调用该绑定。

部署共享版本时先更新宿主物理边界和 Gateway，再更新 Worker。新 Worker 写入会话时
持久保存共享线路，历史记录没有该标记时继续用原项目线路。

同一 Worker 的并发申请只创建一个共享实例。Gateway 在 HTTP 请求和 SSE 流期间
持有实例。正常回收要求达到空闲时限，且共享实例的各项目会话均已空闲。
创建应答丢失时先按元戎信息对账。

没有请求持有实例时，回收器也检查 OpenCode 服务故障。元戎健康转发连续报告实例端口
连接失败或提前断开时，从首次观察起经过至少 30 秒和配置的就绪超时，再由宿主确认
运行中容器的 4096 端口是否拒绝连接。若元戎健康转发读取超时，宿主需要在每次计入的
故障观察中成功连接同一容器、发送固定的健康请求，并等待响应首字节超时。该路径至少等待
60 秒和配置的就绪超时（默认 120 秒）。响应恢复会清除观察记录。连接或写入超时、认证错误、
通用网关错误和无法核实的网络拓扑均不足以启动故障回收。

两种回收路径均通过元戎删除。替换实例前，Gateway 等待元戎单实例 API 确认 404，再通过
`resource_reconciler_socket` 核对旧 Docker 容器。确认失败时保留原代次和配置，
不会再次创建。确认完成后由下一次请求创建新实例，复用原状态卷和原生会话。启用
`opencode_provider` 时必须配置这个 Unix socket。旧的无物理确认绑定不会自动迁移。

在原物理边界启动参数中加入以下选项，保持原 Worker 镜像和身份规则。

- `--opencode-provider-root <state_root>/opencode-providers`。预建为 0700，与 Gateway 及运行账号的所有权一致。
- `--opencode-provider-image sha256:<镜像摘要>`。与 Gateway 的 `opencode_provider.image` 匹配，可为受管环境分别指定镜像摘要。

所选镜像需满足元戎运行时的启动要求。YuanRong 0.10.0 的 Docker 执行器会在容器内调用
`python3.11` 和 `yr_runtime_main.py`。使用该版本时，镜像需一并提供对应的官方运行时，
保留 OpenCode 的原版可执行文件。

若元戎实例详情省略运行状态，Gateway 会核对镜像、执行用户和三项精确挂载，
并在原就绪等待时限内通过 OpenCode 健康接口确认就绪。该版本返回的工作区同源
`/home/<user>` 挂载用于核对工作区归属。

元戎明确报告 `RUNNING` 时，Gateway 也会等待该代 Provider 的带认证健康检查返回
HTTP 200 和 `healthy: true`。Gateway 只在就绪等待时限内重试健康 GET，成功后放行
原请求。检查超时会返回服务不可用，并保留当前分配供后续请求继续检查。

元戎 `/serverless/v1/http/` 会移除应用的 `Authorization`。本机环回 Frontend
可在 `opencode_provider` 设置 `"auth_transport": "query"`，通过 OpenCode 官方的
`auth_token` 参数进行应用认证。参数只写入 Gateway 到元戎的私有请求，Gateway 的
HTTP 客户端日志使用无凭据的请求地址。该模式要求使用数字环回地址，并关闭此段连接复用。

Gateway 在该根目录下写入私有绑定说明。宿主准入据此核验旧线路的单一项目目录或共享线路的
Worker 项目根、稳定的 `/state` 和本代只读 `/run/opencode`，并改写元戎注入的共享日志挂载。
确认旧实例退出前保留绑定说明及本代目录。部署和故障边界见
[日志与物理确认契约](LOG_BOUNDARY_CONTRACT.md)。

## 独立 OpenCode 共享启动栈

OpenCode 镜像保留原 OpenCode 二进制、系统依赖、项目工具和指向 `/opt/yuanrong-python` 的 Python 入口。将经过验收的 Python 3.11、元戎容器 Runtime 与 Agent DX Executor 装配目录作为独立发布资产。宿主元戎集群与镜像内启动依赖各自按已验证的版本发布。

发布时使用发布工具为全池导入并校验新旧镜像与启动栈。以所有节点的校验结果为切换前置条件。下列步骤说明发布工具所需的目录、镜像授权与 Gateway 配置。见[独立 OpenCode 发布与节点预置](OPENCODE_RELEASE.md)。

### 节点预置

1. 从已验证的 Provider 构建候选导出 `/opt/yuanrong-python`，保留文件内容、执行权限和树内符号链接。资产根及所有内容由 `root:root` 持有，常规目录与可执行文件用 `0555`，其他常规文件用 `0444`。通过 `python3 deploy/cloud-workspace/opencode_runtime_asset.py /绝对路径/待发布目录` 计算树摘要。
2. 将同一资产发布到承接该镜像的所有节点。部署在同一个绝对路径，例如 `/opt/code-platform/runtime-assets/<树SHA-256>`。资产祖先目录由 root 持有，禁止组与其他用户写入。在节点上重新计算摘要，核对发布清单后再原子重命名到版本目录。版本目录只允许整棵替换，不原地更新。
3. 将同一 Provider 镜像预拉到各节点。为每个节点上的 Docker 边界保留原 `--opencode-provider-image` 镜像授权，再为共享版本添加 `--opencode-provider-image sha256:<新镜像ID>` 和 `--opencode-runtime-asset sha256:<新镜像ID>=/opt/code-platform/runtime-assets/<树SHA-256>`。新镜像只有在实际接到调度的节点上通过摘要及只读挂载检查才能创建容器。资产缺失时，该节点在 Docker 创建前拒绝启动。元戎可能已接收异步调度请求，最终状态和节点边界日志可用于定位拒绝。
4. 在 Gateway 的 `opencode_provider` 中设置 `image` 为同一镜像 ID，`shared_runtime` 为同一版本绝对路径。新建绑定会固定这对值。使用原完整镜像时省略 `shared_runtime`。每个镜像 ID 在一套 Docker 边界配置中只允许对应一个资产版本。

### 迁移既有绑定及回滚

先停止该绑定的新请求，等待元戎空闲回收与 Docker 物理确认完成。记录 binding ID、旧镜像 ID 和原状态卷。停掉持有此环境库写锁的 Gateway，在装载同一环境库与控制目录的维护容器内执行下列命令。维护容器和 Gateway 都使用包含迁移命令的版本，运行身份与 Gateway 一致，配置文件使用目标镜像与对应的启动栈设置。

```sh
python -m gateway.services.migrate_opencode_binding \
  --config /private/cloud.json \
  --binding-id <binding-id> \
  --expected-image sha256:<当前镜像ID>
```

命令要求既有绑定启用物理确认，当前代已回收，下一代尚未生成调度文件。成功后重启 Gateway，从原项目打开会话并发送一轮消息。记录新元戎实例、镜像 ID、原状态卷和原 OpenCode 会话 ID。回滚时保留旧镜像及其 Docker 边界授权，等待同样的回收条件，重新运行命令，并把配置和 `--expected-image` 分别设为旧版配置和当前新版镜像 ID。全流程保留绑定 ID、状态卷、项目目录和会话归属。

### Local password recovery for a designated test account

The authority operator can add an existing test account's immutable user ID to the `resettable_test_user_ids` array in the owner-only account authority configuration. Run the following on the authority host, as its database owner. Use a hidden interactive prompt or send a single new password on standard input with `--password-stdin`.

```bash
python -m gateway.auth.reset_test_password --account-auth-file /private/accounts.json \
    --authority <authority-name> --user-id <approved-test-user-id>
```

The receipt identifies the account and the number of revoked, unexpired sessions. Each successful reset records the subject, timestamp and count in the authority database. Remove the account from the recovery list after use. Gateways reject subsequent authenticated requests using the old sessions. Already-issued instance assertions expire within their ordinary lifetime. Older authority processes must be stopped and drained during an offline reset because their login path does not pin the password revision at issuance.

### Rotate one reclaimed account Worker

Record the account ID, environment ID, current epoch, workspace and immutable source and target image digests. Check that the Worker has no running operations. Preserve any native session recovery descriptor required by the old adapter before upgrading. Reclaim the instance through the existing lifecycle and wait for physical confirmation and the DELETED ledger state. Keep new launches paused until the command finishes.

Use the deployment identity with the existing private state volume and cloud configuration. The Gateway must release its environment writer lock for this offline operation. Coordinate a short Gateway maintenance window if it owns the lock.

```sh
python -m gateway.services.migrate_account_worker_image \
  --config "$CLOUD_CONFIG" --account-id "$MEMBER_ID" --environment-id "$ENV_ID" \
  --epoch "$RECLAIMED_EPOCH" --expected-image "$OLD_DIGEST" \
  --target-image "$NEW_DIGEST" --request-id "$CHANGE_UUID"
```

Save the returned receipt. Repeating the same request UUID and arguments returns its recorded outcome even after a later generation starts. Resume normal dispatch and verify the next epoch, image, workspace and original native session. To roll back, reclaim and physically confirm the replacement, then repeat the command with its epoch, the digests exchanged and a fresh request UUID. Restore the saved descriptor if required by the old adapter before continuing the session. The command changes only the selected binding's image and records its receipt.

# CodeAI Ops Prototype

独立运行的 AI 运维诊断原型，后续可通过诊断 Agent 端口接入 CodeAI。需要 Node.js 20+ 和 pnpm。

```sh
pnpm install
pnpm dev
```

访问 `http://127.0.0.1:38772`。开发服务仅监听本机回环地址，项目、运行历史和仓库索引保存在 `~/.codeai-ops`（可用 `CODEAI_OPS_HOME` 或设置页的数据目录迁移修改）。

## 访问令牌鉴权

服务每次启动时生成随机访问令牌并打印到终端：

```
Access token: <43 位令牌>
```

- 前端首次打开页面时需要输入该令牌，验证通过后保存在浏览器 localStorage，刷新页面无需重新输入；后续所有 API 请求自动携带 `Authorization: Bearer <token>`。
- 所有 `/api/*` 接口均要求 Bearer 令牌（包括 SSE 事件流与 Markdown 导出），缺失或错误返回 401；`/`、`/assets/*` 等静态前端外壳无需鉴权，仅用于渲染登录页，不含业务数据。
- 令牌每次启动重新生成，重启服务后旧令牌失效，页面收到 401 会自动回到令牌输入页。
- 命令行示例：`curl -H "Authorization: Bearer <token>" http://127.0.0.1:38771/api/v1/projects`。跨网络暴露时请叠加 HTTPS / 反向代理，避免令牌在明文链路中传输。

## 工作流程

1. 在“仓库管理”中选择项目并添加本地 Git 代码仓，一个项目可包含多个代码仓。每个仓库可填写可选描述（服务职责、技术栈、与其他仓库的关系，帮助 Agent 在多仓间定位）并登记线上运行的生产 commit（可选，7–40 位十六进制 SHA），之后可在仓库管理中修改或清除。每个仓库有启用开关：关闭的仓库不会出现在 Agent 的 inventory 中，仓库工具也无法访问。每个项目还可以填写可选的“项目知识”（最多 4000 字，跨仓库共享的背景：部署拓扑、关键表与日志含义、排查约定等），在项目卡片的“编辑知识”中维护；诊断或分析时每轮都会作为背景参考数据注入 Agent 的提示词（不随项目导出/导入丢失）。
2. Agent 对仓库的只读能力包括 `repo_search`、`repo_read`（读取仓库工作区内的源码文件，含未跟踪文件，仍拒绝隐藏目录、依赖目录、敏感路径与仓库外符号链接；支持 `path:start-end` 行区间，单次输出上限 32 KiB）和 `repo_diff`（对比已登记的生产 commit 与 HEAD，可带路径过滤）；多仓库时通过 `repoId`（仓库 id 或唯一名称）指定目标仓库。诊断时的 inventory 会附带各仓库当前的 HEAD commit。

   已内置 [Codebase Memory](https://github.com/DeusData/codebase-memory-mcp)（CBM，单文件二进制打包时内嵌压缩版，首次运行释放到数据目录）。在「仓库管理」中点击仓库的「建立索引」后，Agent 可使用 `repo_symbols`（按名称/正则查符号）、`repo_trace`（沿调用链查上下游，支持 direction 与 depth）和 `repo_architecture`（架构总览）；结果会按现有可读源码规则过滤路径并截断。未索引时工具会给出提示，Agent 自动回退到原有的 git 工具。开发模式与 `pnpm start` 会自动从仓库 `vendor/cbm/` 中提交的对应平台压缩包（已含 linux-x64 / win32-x64）释放二进制到 `resources/codebase/`，`pnpm build:binary` 直接内嵌该压缩包，全程无需联网；`pnpm prepare-cbm --fetch-archive=<platform>` 可下载指定平台归档写入 `vendor/cbm/` 供提交。也可用 `CBM_PATH` / `CBM_BUNDLED_DIR` 覆盖内嵌二进制。索引库、配置与日志保存在数据目录的 `codebase-memory/` 下（随数据目录配置与迁移生效）；此前位于 `~/.cache/codebase-memory-mcp` 的索引不会自动迁移，需重新点击「建立索引」。
3. 在“环境管理”里补充主机、数据库、Redis、运行时诊断和 Kubernetes Dashboard 连接信息。只有经过只读连接检查的资源才会保存并提供给 Agent。每个资源有启用开关：关闭的资源不会出现在 Agent 的 inventory 中，工具也无法访问；关闭被其他启用资源用作跳板机的 SSH 主机前，需先关闭依赖资源。
4. 在“模型设置”中配置兼容 Anthropic Messages API 的模型服务商、模型名和 API Key。
5. 在“故障诊断”选择仓库与环境组（单选），以自然语言描述现象并获取证据、诊断分析和建议。Agent 只看到所选环境组内已开启的资源，其它环境组与已关闭资源对本次诊断不可见；诊断台展示已验证环境，连接配置统一在环境管理中维护。
6. 在同一会话中继续追问，查看每轮报告和累计证据。刷新后可从“诊断会话”恢复历史会话，也可选择“新建诊断”；已结束的会话可在侧栏直接删除，进行中的会话需等本轮结束。

API Key 保存在 macOS Keychain 或 Windows Credential Manager。模型设置里的连接测试会向选定模型发送一条最小请求。诊断输入、模型输出和采集证据会发送到配置的模型服务商。Agent 仅能使用原型提供的只读采集工具。

SSH、MySQL、PostgreSQL 和 Redis 新资源需要先通过连接验证。数据库和 Redis 支持直连或通过 SSH 跳板机连接，并使用只读探测。MySQL / PostgreSQL 不再需要配置诊断视图：请提供只读账号，Agent 可查询任意表与系统视图。慢 SQL / 锁诊断所需的数据库权限见下文。SSH 日志配置每行一项，可以是精确文件、目录或包含 `*` / `?` 的 glob；Agent 只能读取被这些配置项覆盖的路径。

环境管理支持编辑已保存的资源，编辑时密码留空会保留当前凭据。保存前验证修改后的连接，修改 SSH 时还会验证依赖它的数据库与 Redis，全部通过后保存。诊断、环境修改以及资源/仓库开关在同一项目内互斥，避免采集中途更换连接信息。

运行时诊断当前支持 Go 的 `net/http/pprof`：填写 http(s) 地址、诊断路径（默认 `/debug/pprof`）和认证方式（无认证 / Basic / Bearer）。保存前会请求 pprof 索引页校验连通性，失败不入库。Agent 只能调用 `runtime_status` 和 `runtime_read` 的固定动作（`heap`、`allocs`、`goroutine`、`block`、`mutex`），不能拼接任意路径或查询参数；heap / allocs 以 `?debug=1` 文本解析为按分配点聚合的 Top 列表。profile 是采样数据，结论需结合 SSH 主机内存、cgroup 与容器统计交叉验证。

运行时诊断还支持 `vllm-metrics`（vLLM 的 Prometheus `/metrics`）：选择「vLLM Metrics」provider，填写上游实例的 http(s) 地址、端口与路径（默认 `/metrics`），按需选择认证方式，并可通过同资源组的 SSH 跳板机转发。保存前会请求该路径并校验响应是 Prometheus 指标文本。Agent 只能调用固定动作 `runtime_read summary`：返回请求排队（running / waiting / swapped）、KV cache 使用率、抢占次数、成功请求数（按 `finished_reason` 分组）、prompt / generation token 总数、TTFT / TPOT / 端到端延迟的 p50 / p95 / p99、进程内存与 CPU，以及按 `model_name` 聚合的 `byModel`；端点未暴露的指标列入 `absent`。指标名兼容 `gpu_cache_usage_perc` / `kv_cache_usage_perc`、`num_preemptions_total` / `num_preemptions` 等新旧别名。

多上游场景：每个 vLLM 上游实例（host:port）配置一个 `vllm-metrics` 资源，可放在同一资源组，资源名建议与网关渠道名 / 实例名一致。诊断时 Agent 先从网关数据库（如 newapi 的渠道表 `base_url`，常带 `/v1` 后缀）取得上游地址，去掉路径后按 host:port 与 inventory 中该资源的 `endpoint`（或 host+port、资源名）匹配，再调用 `runtime_read summary`；不会请求未在 inventory 中配置的地址，未匹配的上游会记入报告 `gaps`。

## Kubernetes 诊断

支持通过官方 [Kubernetes Dashboard](https://github.com/kubernetes/dashboard) 的只读 API 接入集群：在“环境管理”选择「Kubernetes · Dashboard」，填写 Dashboard 地址（`https://`、主机、端口，默认 443，支持 `basePath`，例如 ingress 子路径 `/dashboard`）、要诊断的 namespace（默认 `default`）以及可选的相关工作负载名称（`workloads`，如 `order-service, payment-api`），并在凭据框粘贴登录 Dashboard 页面时使用的 Token。Dashboard 使用自签证书或私有 CA 时填写 CA 证书 PEM；通过 `kubectl port-forward` 或 IP 访问导致证书主机名不匹配时填写 TLS 主机名。保存前会请求 `/api/v1/namespace` 校验地址与 Token，失败不入库。

- 范围过滤：一个 Kubernetes 资源绑定一个 namespace；namespace 内混有多个无关应用时，在 `workloads` 填写相关 Deployment / StatefulSet 名称（逗号或空格分隔，留空表示整个 namespace）。配置后 `k8s_status`、`pods`、`deployments`、`events`、`metrics` 只返回这些工作负载的数据：Pod 按名称及 `<workload>-` 前缀匹配（Deployment 的 `<name>-<rsHash>-<suffix>`、StatefulSet 的 `<name>-0`），Deployment 按名称精确匹配；`pod` / `logs` / `metrics <pod>` / `events <pod>` 对工作负载范围外的 Pod 直接拒绝。过滤在服务端完成，列表会附 `namespaceTotal` 供对照。

- Token 获取：Dashboard 登录页或 ServiceAccount 的 Token（`kubectl create token <sa> -n kubernetes-dashboard --duration=8h`，或从 Secret 读取）。Token 过期会返回 401，重新获取后在资源编辑中更新即可（Token 留空保留原凭据）。
- 建议使用只读 ClusterRole：对 `pods`、`pods/log`、`events`、`deployments`、`nodes`、`namespaces` 和 `metrics.k8s.io` 仅授予 `get`、`list`。
- Agent 只能调用固定只读动作：`k8s_status`（连通性、命名空间数、异常 Pod 计数）与 `k8s_read`（`namespaces`、`pods`、`pod <pod>`、`events [pod]`、`logs <pod> [container] [previous]`、`greplogs <pod> <container> <current|previous> <pattern...>`、`deployments`、`nodes`、`metrics [pod]`），kube-apiserver 连接另支持 `filelogs <pod> <container> <path>` 与 `grepfilelogs <pod> <container> <path> <pattern...>`。路径与查询参数由服务端按模板拼接，模型无法注入任意 URL 或参数；只发送 GET 请求（`filelogs` / `grepfilelogs` 为受限 WebSocket exec），不读取 Secret。`greplogs` 抓取最近 5000 行日志并在服务端按字面量（不区分大小写）过滤，返回最后 50 条命中及扫描/命中行数。
- Dashboard 的 `/api/v1/...` 属于其内部接口，不同大版本路径或字段可能略有差异；若返回 404 或解析失败会给出明确提示。metrics 动作在未安装 metrics-server 或未启用时返回不可用说明。

### kube-apiserver 接入与容器内日志文件

- API 类型选 `kube-apiserver`（字段 `api: apiserver`）：填写 apiserver 地址与端口（默认 `https`/`6443`），Token 使用同一 ServiceAccount Token。诊断使用标准 Kubernetes API（`/api/v1/namespaces/{ns}/pods`、`/apis/apps/v1/...`、`/apis/metrics.k8s.io/v1beta1/...`），保存前以 `GET /api/v1/namespaces/{ns}/pods?limit=1` 校验。
- 可同时添加 Dashboard 与 kube-apiserver 两个资源（同一项目或同一资源组均可）；旧资源缺少 `api` 字段时按 `dashboard` 处理。
- `logFiles`：每行一个容器内绝对路径，支持目录与 `*` / `?` 通配，仅 kube-apiserver 连接的 `filelogs` / `grepfilelogs` 动作使用。`filelogs <pod> <container> <path>` 通过 kube-apiserver 的 WebSocket exec（`v4.channel.k8s.io`）执行服务端固定的只读命令（`/bin/sh` 解析符号链接后校验位于白名单根目录下）：`<path>` 为具体文件时 `tail -n 200 | tail -c 32768`；`<path>` 为配置的目录、glob 条目的根目录，或带通配符的路径（归约到其目录层级）时列举目录中的常规文件（最多 50 个，返回 `files` 列表），再用列表中的具体文件路径调用 `filelogs` 读取。`grepfilelogs <pod> <container> <path> <pattern...>` 在同一脚本中执行 `grep -F -n -i -m 50 -- "$2" "$r"`（pattern 经 argv 传入、不拼 shell 字符串，字面量、不区分大小写、最多 50 条命中，带行号），目录 / glob 路径同样先列举文件。不接受任意命令；无 `tty`、无 `stdin`，输出尾部上限 32 KiB，15 秒超时。路径末尾的 `/` 会自动归一化（`/aegis/logs/` 等同于 `/aegis/logs`）；exec 成功结束时错误通道回传的 `Status: Success` 不视为失败。
- `filelogs` 需要 Token 具备 `pods/exec` 的 `create` 权限；建议使用仅授权目标 namespace 内 `pods/exec create` 与上述只读权限的专用 ServiceAccount Token。容器需要存在 `/bin/sh`（distroless / scratch 镜像不支持），执行失败时错误通道消息与容器内 stderr 一并返回；文件不是常规文件时提示改传目录路径重新列举。

## Docker 诊断

在“环境管理”选择「Docker · Engine API」接入 Docker Engine。资源支持两种传输方式与可选范围过滤，保存前会请求 `GET /version` 校验连通性，失败不入库。

- 连接方式（`transport`）：
  - `socket`：通过 Unix socket 连接 Docker daemon，`socketPath` 默认 `/var/run/docker.sock`；Windows 下填写命名管道（如 `\\.\pipe\docker_engine`）。留空 SSH 跳板机表示本机 daemon；选择同资源组的 SSH 跳板机时，经 sshd 的 streamlocal 转发（`direct-streamlocal`）访问远端主机上的 socket，需要跳板机 sshd 允许 `AllowStreamLocalForwarding`。
  - `tcp`：直连或经 SSH 跳板机连接 `host:port`（默认 `http`/2375），支持 `https` 与自签 CA（`caCert`）、TLS 主机名（`tlsServerName`）。v1 不支持 mTLS 客户端证书。
- `containers`：可选容器名白名单（精确匹配完整容器名，最多 50 个，留空表示全部容器）。配置后 `docker_status`、`containers` 只返回这些容器，容器级动作对范围外容器直接拒绝。
- `logFiles`：可选容器内日志路径白名单（每行一个绝对路径，支持目录与 `*` / `?` 通配，最多 20 项），仅 `filelogs` / `grepfilelogs` 使用。配置后 Agent 可经固定只读 exec 列举目录、读取文件尾部或按关键字 grep（如 vLLM 日志与 CANN plog）。
- Docker 资源无连接凭据，不需要填写密码或 Token。
- Agent 只能调用固定只读动作：`docker_status`（连通性、Docker 版本、异常容器计数）与 `docker_read`（`containers`、`container <container>`、`logs <container> [lines]`、`greplogs <container> <pattern...>`、`stats <container>`、`top <container>`、`events [window]`、`images`、`filelogs <container> <path>`、`grepfilelogs <container> <path> <pattern...>`）。路径与查询参数由服务端按固定模板拼接，模型无法注入任意命令、过滤条件或 URL；除受限 exec 的 create/start 外只发送 GET 请求，输出不包含容器环境变量（`Config.Env`），容器详情只保留 Compose 项目 / 服务标签。
- 动作约束：`logs` 行数默认 200、上限 500，按容器是否 TTY 解复用 Docker 日志流，抓取 256 KiB、输出保留末尾 32 KiB；`greplogs` 抓取最近 5000 行（上限 256 KiB）并在服务端按字面量（不区分大小写）过滤，返回最后 50 条命中及扫描/命中行数；`filelogs` / `grepfilelogs` 通过 `POST /containers/{id}/exec`（`/bin/sh -c <服务端固定脚本> sh <path> [pattern]`，无 TTY / 无 stdin）与 `POST /exec/{id}/start` 读取输出，目录 / glob 路径先列举文件（最多 50 个），具体文件 `tail -n 200 | tail -c 32768` 或 `grep -F -n -i -m 50 -- <pattern>`；路径必须命中 `logFiles` 白名单且 `readlink -f` 后不越出允许根目录，容器必须在 `containers` 范围内，15 秒超时、输出尾部 32 KiB，容器未运行（409）或缺少 `/bin/sh`（distroless）会给出明确提示；`events` 的 `window` 形如 `30m` / `1h`（默认 `1h`，最大 `24h`），返回最新 80 条容器事件；`top` 最多 50 行；`images` 最多 100 条；列表 JSON 上限 512 KiB，单请求 8 秒超时并拒绝 3xx 重定向。
- 不开放：任意容器 exec / shell、start/stop/restart/kill/rm、pull/build/push、Compose 操作、容器创建、`/system/df` 全量扫描、`networks` / `volumes`；`filelogs` / `grepfilelogs` 只执行服务端固定的只读脚本，不接受任意命令。
- 注意：Docker daemon 本身是 root 等价权限，`docker_status` / `containers` 对未设置 `containers` 范围的资源会列出 daemon 上全部容器。生产环境请限制 socket / TCP 暴露面，或填写 `containers` 范围。

## newapi + vLLM-Ascend 诊断配置示例

典型场景为 newapi（接入网关，Go）→ 自部署的 vLLM（vllm-ascend 镜像，运行在 Ascend NPU 主机的 Docker 中）。在同一资源组（如 `prod`）下配置：

- 仓库：newapi 仓库（可选再添加 vllm-ascend 仓库）；建议在“项目知识”里写明网关数据库的渠道表名 / 请求日志表名与用途，以及排查约定。
- SSH（newapi 主机）：`logs` 填 newapi 日志文件 / 目录，`units` 填 newapi 的 systemd unit。
- MySQL / PostgreSQL（newapi 数据库，只读账号），可选 Redis。
- Runtime `go-pprof`：newapi 的 `/debug/pprof`。
- Docker（NPU 主机）：`containers` 填 vLLM 容器名，`logFiles` 填要读取的容器内日志路径，如 `/root/ascend/log/debug/plog`（CANN plog 目录）与 `/var/log/vllm/*.log`。
- 每个 vLLM 上游实例一个 Runtime `vllm-metrics` 资源：host / port 取自 newapi 渠道表的 `base_url`（去掉 `/v1` 等路径），`basePath` 默认 `/metrics`，资源名建议与渠道 / 实例名一致。
- SSH（NPU 主机）：用于 `host_read npu_smi` 查看 NPU 健康、温度、HBM 与占卡进程，也可读取宿主机日志。

Agent 的参考排查顺序（可写进项目知识引导 Agent 遵循）：网关层（仓库、SSH 日志 grep、数据库渠道 / 请求日志、pprof）→ 上游指标匹配（库中 `base_url` 归一化后按 inventory `endpoint` 匹配 `vllm-metrics` 资源）→ 推理层（Docker 状态 / 日志 grep、容器内 vLLM 日志与 plog 的 `filelogs` / `grepfilelogs`、`runtime_read summary`）→ 硬件层（`host_read npu_smi`），再按时间窗、模型名与请求 ID 关联证据。

## SSH `host_read` 配方补充

除原有的进程、端口、磁盘、内存、负载、日志等配方外，`host_read` 增加：

- `grep_log <path> <literal pattern>`：对配置的日志文件执行 `grep -F -n -i -m 50`（字面量、不区分大小写、最多 50 条命中，带行号）；路径必须在 SSH 资源的 `logs` 白名单内。
- `journal_grep <unit> <literal pattern>`：对配置 unit 最近 2 小时、最近 2000 行 journal 日志做同样的字面量过滤。
- `docker_grep_logs <container> <literal pattern>`：对宿主机上容器最近 2000 行 `docker logs` 做字面量过滤，保留最后 50 条。
- `npu_smi`：在 Ascend NPU 主机执行 `npu-smi info`（最高 200 行），查看 NPU 健康、温度、HBM 使用与进程占卡；主机没有 `npu-smi` 时返回明确提示。

## 模型兼容性

默认 Agent 使用 CodeAI 引擎，模型请求采用 Anthropic Messages API。可使用 Anthropic 或兼容该协议的网关。OpenAI Chat Completions 专用端点当前不兼容。API Key 与 Base URL 从 CodeAI 主项目独立管理，不要求运行 CodeAI 服务。

诊断台的「诊断引擎」下拉框在每次新建诊断时选择 CodeAI 引擎或 Claude Agent SDK，默认 CodeAI 引擎；环境变量 `CODEAI_OPS_AGENT_ENGINE=claude` 可把默认值改为 Claude。两个引擎共用「模型设置」页的同一份配置：官方端点（`api.anthropic.com`）用 `x-api-key`，第三方 Anthropic 兼容网关用 `Authorization: Bearer` 且不下发 adaptive 思考。CodeAI 引擎没有模型名时无法开跑（Claude 引擎会回退到 SDK 默认模型），请在「模型设置」中填写模型名。引擎在会话建立时固定，追问沿用原引擎；切换引擎需新建诊断。

## 会话模式

新建会话时可在「故障诊断」和「通用分析」之间选择，模式与引擎一样在会话建立时固定；追问沿用原模式，切换模式需新建会话。旧会话按「故障诊断」处理。

- **故障诊断**（`incident`，默认）：从线上现象出发定位根因，报告以原因、置信度、证据和修复草案为主。
- **通用分析**（`general`）：结合仓库代码与只读线上证据回答一个问题，例如判断某段业务逻辑、评估新增索引、评估 SQL 改写或表结构变更对现有代码与查询的影响。提示词明确不假设存在故障：先 `repo_search` / `repo_read` 定位代码，再按需用数据库执行计划、表统计、日志、Redis 或运行时 profile 核对线上事实。

两种模式共用完全相同的只读工具、证据链、持久化、模型配置和安全边界，只有角色、采集策略、报告语义和界面文案不同。通用模式下 `findings` 是结论或分析点，`gaps` 是未知与待验证假设，`nextSteps` 是后续核对，`changeDrafts` 是代码 / SQL / DDL 方案草案（包含预期影响、验证方式与回滚），仍然只输出草案、不会自动执行。每轮报告先给出 `summary` 结论摘要，`findings` 按重要性排序并带短标题 `title`；诊断台直接展示结论摘要，并可展开每条结论对应的证据原文。

## 诊断安全边界

- Agent 只获得列出的只读证据采集工具，不提供任意 Shell 或数据库写操作。SSH 主机通过固定的只读采集配方（进程、端口、磁盘、内存、负载、systemd 状态、容器、localhost 探活、日志 tail/grep、journal grep、docker 日志 grep、npu_smi）访问，参数由服务端校验；日志读取限制在配置的文件、目录或 glob 内。单次 SSH 采集的整体预算为 60 秒（含连接与执行），超时报错会建议改用更轻的配方重试；日志路径在主机上不是常规文件时，报错引导用 `host_read list_logs` 探测实际存在的文件。
- SQL 必须为单条只读语句（SELECT / WITH / SHOW / EXPLAIN，MySQL 另支持 DESC / DESCRIBE），可查询任意表和系统视图；服务端拒绝写语句、多个语句、注释、加锁读和会话终止类函数，并应用只读事务、15 秒语句超时与 500 行输出上限。只读数据库账号仍是第一道防线。
- 数据库诊断提供命名分区 `slow_queries`、`locks`、`activity`、`tables`、`indexes`、`transactions`，分别覆盖按累计耗时排序的慢 SQL、锁等待与被阻塞会话、当前会话、表大小/访问/碎片或 dead tuple 占比统计、索引访问与未使用索引、长事务与 idle-in-transaction 事务。当前锁等待看 `locks`；死锁历史在 MySQL 用 `sql_query` 执行 `SHOW ENGINE INNODB STATUS` 查看 LATEST DETECTED DEADLOCK 段，PostgreSQL 死锁细节记录在服务端日志（经主机 `log_tail` 读取），`database_status` 提供锁/死锁计数。MySQL 的锁、全量会话、事务与索引统计需要 `PROCESS` 和 `performance_schema` 读权限（锁分区需 MySQL 8.0+）；PostgreSQL 需要 `pg_monitor` 角色查看全量会话与锁，历史慢 SQL 需要安装 `pg_stat_statements` 扩展，未安装时降级为当前长耗时语句。
- Redis 诊断提供 `redis_status`（INFO 概览）和 `redis_read`（单条白名单只读命令），资源可配置为单机/主从（单入口 + 可选 db）或 Redis Cluster（1–20 个种子节点，固定 db 0）。允许 SCAN/HSCAN/SSCAN/ZSCAN、GET/MGET/GETRANGE、TYPE/TTL/PTTL/STRLEN/EXISTS、HGET/HMGET/HLEN、LLEN/LRANGE、SCARD/SISMEMBER、ZCARD/ZSCORE/ZRANGE、XLEN/XRANGE、SLOWLOG GET、DBSIZE、MEMORY USAGE；禁止 KEYS、HGETALL/SMEMBERS 等无界全量导出、写入、脚本以及 CONFIG/CLIENT/MONITOR 管理命令。SCAN 的 COUNT 上限 200，LRANGE/ZRANGE 区间上限 100 个元素，XRANGE 必须带 COUNT（上限 50），标量值预览上限 4 KiB。SCAN 是增量游标，不是一致性快照，适合定位而非精确盘点。集群模式下 `redis_status` 返回 CLUSTER INFO 与各主节点 INFO；带 key 命令按槽位路由，MGET/EXISTS 逐 key 查询，SCAN/SLOWLOG/DBSIZE 遍历所有主节点汇总，SCAN 返回的不透明组合游标需原样回传用于翻页。建议为诊断单独创建只读 ACL 用户（例如 `+@read -keys -monitor -config -client -eval -script -function`；集群账号还需允许 `CLUSTER SLOTS` / `CLUSTER INFO` 等客户端发现与概览所需的只读子命令），代码白名单不能替代最小权限账号。
- SSH 主机密钥通过 SHA256 指纹验证。数据库、Redis（集群模式会经同一跳板机为发现出的各节点分别建立隧道）和运行时诊断端点可选择直连或通过配置的 SSH 主机转发。
- 运行时诊断只暴露固定动作与固定路径，模型无法注入任意 URL、路径或查询参数；请求拒绝重定向以免认证头被带走，响应有字节上限，单次请求 8 秒超时，并沿用统一的脱敏与 8 KiB 证据截断。pprof 端点通常无认证，建议仅在内网或网关鉴权后暴露；`vllm-metrics` 只读取配置资源自身地址的 `/metrics`（或 `basePath`）并解析为摘要，不请求其他地址。
- Kubernetes 诊断只调用固定只读 GET 路径（Dashboard 或 kube-apiserver）；`filelogs` / `grepfilelogs` 仅支持 kube-apiserver，经 WebSocket exec 执行服务端固定 `tail` / `grep` / 目录列举命令，路径必须命中 `logFiles` 白名单且解析符号链接后不越出允许根目录，无 stdin/tty、15 秒超时、尾部 32 KiB 截断。动作与 Pod / 容器名称经正则白名单校验；请求拒绝重定向，单请求 8 秒超时并有字节上限（列表 JSON 512 KiB、日志抓取 256 KiB，日志摘要保留尾部 32 KiB），始终校验 TLS 证书（可选自签 CA），不回传 Token。Token 保存在系统密钥库。
- Docker 诊断只调用固定只读 GET 路径（`/version`、`/containers/json`、`/containers/{id}/json|logs|stats|top`、`/events`、`/images/json`）与受限 exec（`POST /containers/{id}/exec` 固定只读脚本、`POST /exec/{id}/start` 读取输出），不接受任意命令、过滤条件或写操作；容器名经正则校验并解析为真实容器名后校验 `containers` 白名单；`filelogs` / `grepfilelogs` 路径必须命中 `logFiles` 白名单、`readlink -f` 后不越出允许根目录、无 stdin/tty、15 秒超时；请求拒绝重定向，单请求 8 秒超时并有字节上限（列表 JSON 512 KiB、日志抓取 256 KiB、日志输出保留尾部 32 KiB）；容器详情不输出环境变量；`https` 始终校验证书（可选自签 CA）；不回传凭据。
- 配置变更仅输出操作草案，不会自动执行。

## CodeAI 集成

`src/server/diagnosis.ts` 依赖 `DiagnosticAgentPort`，连接器只暴露 `src/shared/contracts.ts` 中定义的诊断工具契约。当前包含 Claude Agent SDK 和 vendored CodeAI Agent Runtime 两个适配器，便于后续改接 CodeAI 的 `IAgentService` / `AgentEventMap`。原型的项目管理、环境管理、模型密钥和诊断记录都独立于 CodeAI 服务运行。

CodeAI 适配器（`src/server/codeaiAgent.ts`）直接驱动 `@codeai/agent-runtime` 的 `AgentHost`，不经过 `codeai-web-cc` 的 `CodeAIRuntimeService` / `IAgentService`；两边共用同一套内核库，vendored 版本与 `codeai-web-cc` 同步（均为 0.7.0，同一构建；来源记录见 `vendor/codeai-agent/MANIFEST.json`）。

多轮上下文由原型持久化和重建，各引擎共用相同会话结构；角色、只读工具策略与报告契约作为各轮一致的静态 system prompt，user prompt 只带每轮动态内容（含当前项目的项目知识，若已填写）。每轮发送原始现象、最近 12 条已完成对话（失败/取消轮不进入上下文；历史分析轮展开为结论摘要、发现标题与待确认点，均带时间戳）、单独的最新完整报告，以及最多 30 条带采集时间戳的证据摘要（每条最多 2000 字符；最新报告引用的证据优先保留，其余按时间倒序补齐，并受总字符预算裁剪）。单个会话最多 20 轮，失败或被取消的轮次保留占位并可直接重试（重试替换该失败对）。完整历史保留在本地。旧版单轮记录可继续追问，服务重启后中断的会话可恢复继续。

## 独立故障测试夹具

`test-environment/` 包含隔离的 Docker Compose 样例环境，供原型开发和回归测试使用。该测试夹具不显示在产品诊断页面中。可通过 README 中的 `pnpm test` 与 `pnpm build` 验证代码，夹具服务由原型内部测试流程使用。

## 局域网访问

服务默认监听 `0.0.0.0`，启动时打印本机地址与所有局域网地址（`LAN: http://<主机IP>:<端口>`），同一局域网的其他设备可直接用浏览器访问。需要放行系统防火墙（Windows 首次启动会弹窗，macOS 需在防火墙设置中允许入站连接）。

- 仅本机访问：启动时设置 `CODEAI_OPS_HOST=127.0.0.1`。
- 端口：`CODEAI_OPS_PORT`，默认 `38771`；未显式设置且端口被占用时自动顺延到下一个可用端口。
- **安全提示**：原型没有内置认证，监听 `0.0.0.0` 时局域网内任何能访问该端口的设备都可以查看项目/环境配置、修改配置和发起诊断。请只在可信内网使用，或改为 `127.0.0.1`。
- 远程访问时「选择目录」对话框会弹在运行主机的桌面上，远程用户请直接在仓库路径中填写运行主机的绝对路径。

## 单文件二进制

可把服务端、前端静态资源与运行脚本打包成一个可执行文件，下载即可运行，无需安装 Node 或项目依赖：

```sh
pnpm build:binary    # 产物：release/ops-desk-<platform>-<arch>[.exe]
pnpm verify:binary   # 冒烟测试产出二进制
```

- 构建环境需要 Node 22+（使用 `node:sea`；当前解释器不满足时用 `CODEAI_OPS_NODE_BIN=/path/to/node22` 指定），且每个平台需在对应平台上各自构建一次。
- 运行：直接执行产物即可，自动打开浏览器；数据仍保存在 `~/.codeai-ops`（可用 `CODEAI_OPS_HOME` 修改），启动参数（`CODEAI_OPS_PORT`、`CODEAI_OPS_HOST`、`CODEAI_OPS_NO_OPEN`、`CODEAI_OPS_AGENT_ENGINE`）与源码运行一致。
- 二进制内嵌了前端资源（`web/**`）、密钥脚本（`native/**`）以及 Claude Agent SDK 的平台原生 CLI（`sdk/claude`，首次使用 Claude 引擎时释放到数据目录的 `runtime/` 下）。

### 凭据存储

macOS 使用系统钥匙串（无法编译钥匙串 helper 时降级），Windows 使用凭据管理器，其他平台（如 Linux）或降级场景把凭据保存在数据目录下的 `secrets.json`（权限 0600，仅当前用户可读）。

## 整体环境导入导出

左侧栏「环境迁移」页面可把当前环境配置导出为 JSON 文件（`ops-env-YYYYMMDD.json`），或从文件导入恢复：

- **包含**：所选项目的仓库元数据（名称/描述/生产 commit/路径）、环境资源及其环境分组、模型设置（可选）、连接凭据与模型 API Key（可选）。导出页可多选项目（默认全选），只导出所选项目及其对应凭据；仅选一个项目时文件名带项目名（`ops-env-<项目名>-YYYYMMDD.json`）。
- **不包含**：诊断历史、会话记录、测试夹具项目。
- **凭据加密**：勾选「包含连接凭据」时必须设置至少 6 位口令，凭据以 scrypt 派生密钥 + AES-256-GCM 加密后写入文件；导入时需输入同一口令，口令错误或密文损坏会报错。导出的文件等同于凭据，请妥善保管。
- **导入流程**：先校验文件并查看摘要；路径在本机不存在的仓库会按项目与仓库顺序逐个弹出目录选择器，也可逐项手动填写或点「浏览」选择本机绝对路径（留空则跳过）。同一项目内多个仓库需指定不同目录（重复路径的仓库导入时会被跳过）；某项目所有仓库均缺失且未指定路径时该项目会被跳过。导入模式：`合并`（覆盖同 ID 项目，保留其余项目）或 `替换全部`（清空现有项目与诊断记录，需二次确认，导入前会把现有 `state.json` 备份为 `state.json.bak-<时间戳>`）。
- 有诊断或环境修改正在进行时不能导入（返回 409），请完成后再试。

## 验证

```sh
pnpm verify:quick  # 迭代期快检：typecheck + arch:guard
pnpm verify:commit # lint + test + build
pnpm verify        # 全量：typecheck + arch:guard + lint + test + build（CI 使用）
node --import tsx --test src/server/<name>.test.ts  # 单文件测试
pnpm typecheck
pnpm arch:guard
pnpm arch:report   # 架构体检：大文件、TODO、依赖、例外
pnpm lint          # ESLint
pnpm test
pnpm build
pnpm build:binary
pnpm verify:binary
```

新增资源类型、场景、采集操作或路由前请先读 `ARCHITECTURE.md` 的扩展点清单。

# CodeAI Ops Prototype

独立运行的 AI 运维诊断原型，后续可通过诊断 Agent 端口接入 CodeAI。需要 Node.js 22.x（版本见 `.nvmrc`）和 pnpm。

```sh
pnpm install
pnpm dev
```

> Windows 下后端使用 Node 自带的 `node --watch` 启动（避免 `tsx watch` 的兼容问题），前端与后端分别可用 `pnpm dev:api` / `pnpm dev:web` 在独立终端启动。前端开发地址为 `http://127.0.0.1:38772`（vite，`/api` 代理到 38771），后端默认 `38771`。

访问 `http://127.0.0.1:38771`。项目、会话记录和仓库索引保存在 `~/.codeai-ops`（可用 `CODEAI_OPS_HOME` 指定或锁定；可在页面「数据存储」中迁移到其他目录并写入 `location.json` 指针，旧目录保留为备份）。界面支持中文 / English 切换与浅色 / 深色主题；左侧导航包含「分析与诊断」「仓库管理」「环境管理」「环境迁移」「数据存储」「模型设置」。

> 使用请见 [简单使用指导](docs/usage-guide.md)。

## 访问令牌鉴权

服务每次启动时生成随机访问令牌并打印到终端：

```
Access token: <43 位令牌>
```

- 前端首次打开页面时需要输入该令牌，验证通过后保存在浏览器 localStorage，刷新页面无需重新输入；后续所有 API 请求自动携带 `Authorization: Bearer <token>`。
- 所有 `/api/*` 接口均要求 Bearer 令牌（包括 SSE 事件流与 Markdown 导出），缺失或错误返回 401；`/`、`/assets/*` 等静态前端外壳无需鉴权，仅用于渲染登录页，不含业务数据。
- 令牌每次启动重新生成，重启服务后旧令牌失效，页面收到 401 会自动回到令牌输入页。
- 命令行示例：`curl -H "Authorization: Bearer <token>" http://127.0.0.1:38771/api/v1/projects`。跨网络暴露时请叠加 HTTPS / 反向代理，避免令牌在明文链路中传输。
- 单文件二进制运行时会自动打开浏览器，访问令牌同样打印在终端。

## 工作流程

1. 在“仓库管理”中选择项目并添加本地 Git 代码仓，一个项目可包含多个代码仓。每个仓库可填写可选描述（服务职责、技术栈、与其他仓库的关系，帮助 Agent 在多仓间定位），并可按资源组分别登记线上运行的生产 commit（可选，7–40 位十六进制 SHA，必须存在于本地仓库历史中），之后可在仓库管理中修改或清除。每个仓库有启用开关：关闭的仓库不会出现在 Agent 的 inventory 中，仓库工具也无法访问。每个项目还可以填写可选的“项目知识”（最多 4000 字，跨仓库共享的长期事实：部署拓扑、关键表与日志含义、固定约定与业务背景等），在项目卡片的“编辑知识”中维护；诊断或分析时每轮都会作为背景参考数据注入 Agent 的提示词（随环境包导出/导入一并保留）。每个项目还可以在项目卡片的“排查手册”中维护多本**排查手册**（名称、触发描述、Markdown 正文，最多 20 本、每本 8000 字）：内置 8 本通用手册随产品提供（应用配置缺失、应用异常、数据库连接/认证、MySQL 慢查询、数据库锁/死锁、主机资源压力、Redis 内存压力、容器/K8s 异常），项目手册与内置手册同名（大小写不敏感）时覆盖内置手册；诊断时只把手册目录（id、名称、描述）注入 prompt，Agent 判断命中后通过只读操作 `skill_read` 按需读取正文并按其步骤采集，手册正文不会每轮全量发送（随环境包导出/导入一并保留）。

    **项目知识 vs 排查手册**：两者职责不同，不要重复填写。

    | 内容类型 | 写到哪 | 注入方式 | 量级 |
    |---------|-------|---------|------|
    | 长期成立的事实（拓扑、表口径、日志位置、约束、术语） | 项目知识 | 每轮全量注入 | ≤4000 字 |
    | 遇到某类问题时的操作步骤（查什么、怎么查、怎么判断） | 排查手册 | 仅注入目录，命中后 `skill_read` 读取正文 | 最多 20 本，每本 ≤8000 字 |

    判断规则：写“我们系统是…”（固定事实）→ 项目知识；写“如果出现…就按…排查”（条件步骤）→ 排查手册。

    **从一次排障沉淀排查手册**：已完成的诊断在报告区提供「沉淀为排查手册」按钮。点击后服务端提取本次运行的最终报告、工具调用序列与关键证据摘要（脱敏截断，不含结果表原始行），按固定结构（Goal / Workflow / Synthesize Findings / Remediation Draft）调用一次当前模型生成草稿，并校验草稿只引用本次实际用过的只读操作；草稿在弹窗中可编辑，确认保存后才写入项目排查手册（`POST /api/v1/projects/:id/skills`），不会自动落库。按钮会根据本次排障路径与证据（调用步数、操作数与来源类型数、接地结论、是否已按现有手册执行等）做确定性规则评估，值得沉淀时显示「推荐」徽标，悬停可看原因；推荐仅是提示，不阻止手动沉淀，判定不调用模型。
2. Agent 对仓库的只读能力包括 `repo_list`（浏览目录）、`repo_search`（字面量或扩展正则，支持 `regex` / `pathGlob` / `contextLines` 0–3）、`repo_read`（读取源码文件，含未跟踪文件，仍拒绝隐藏目录、依赖目录、敏感路径与仓库外符号链接；支持 `path:start-end` 或 `path:start:end` 行区间，单次输出上限 32 KiB）、`repo_diff`（对比所选资源组登记的生产 commit 与 HEAD，可带路径过滤）、`repo_log`（最近 20 条提交）、`repo_show`（提交 SHA 或 `SHA:path`）和 `repo_blame`（文件或行区间）；多仓库时通过 `repoId`（仓库 id 或唯一名称）指定目标仓库。诊断时的 inventory 会附带各仓库当前的 HEAD commit。所选资源组登记了生产 commit 时，仓库读取、搜索、历史与 Codebase Memory 查询都在该 commit 的 detached worktree 中执行；未登记时使用本地工作区。仓库路径参数一律相对仓库根目录（`.` 或 `./` 视为仓库根），绝对路径会被拒绝并提示改传相对路径。

   已内置 [Codebase Memory](https://github.com/DeusData/codebase-memory-mcp)（CBM，单文件二进制；打包时内嵌压缩版，首次使用释放到数据目录的 `runtime/`）。在「仓库管理」中选择目标资源组并点击仓库的「建立索引」后，Agent 可使用 `repo_symbols`（按名称/正则查符号）、`repo_trace`（沿调用链查上下游，支持 direction 与 depth）和 `repo_architecture`（架构总览）；结果会按现有可读源码规则过滤路径并截断。未索引或 CBM 不可用时工具会给出提示，Agent 自动回退到原有的 git 工具。二进制解析顺序为 `CBM_PATH` → 内置二进制 → 系统 `PATH`；开发模式与 `pnpm start` 读取 `resources/codebase/` 下的当前平台二进制（可用 `CBM_BUNDLED_DIR` 覆盖）。`pnpm prepare-cbm` 下载当前平台二进制到 `resources/codebase/`（该目录已 gitignore；默认版本 `v0.13.0`，`--force` 重新下载，可用 `CBM_VERSION` / `CBM_DOWNLOAD_BASE` 覆盖）；`pnpm build:binary` 在存在该二进制时压缩内嵌，缺失时只打印 warning 不阻断构建。索引以所选资源组的生产 commit（若登记）对应 worktree 或工作区为根；索引库、配置与日志保存在数据目录的 `codebase-memory/` 下（随数据目录配置与迁移生效）；此前位于 `~/.cache/codebase-memory-mcp` 的索引不会自动迁移，需重新点击「建立索引」。

   CBM 启动时会校验 `<数据目录>/codebase-memory` 及其每一级上级目录：须由当前用户或 root 拥有、非 world-writable、无 allow-ACL，路径中不能含符号链接，且 `codebase-memory` 与 `codebase-memory/runtime` 为 `0700`（应用每次执行 CBM 前会自动把这两个目录修正为 `0700`）。日志中的 `daemon.private_dir_group_writable_ancestor` 只是提示（group-writable 上级可被接受）；若仍报 `could not load saved runtime settings`，先在主机上执行 `namei -l <数据目录>/codebase-memory`、`ls -la <数据目录>/codebase-memory`、`getfacl` 检查上述条件，或在页面「数据存储」把数据目录迁移到合规的绝对路径。
3. 在“环境管理”里补充资源连接信息：Linux 主机（SSH）、MySQL、PostgreSQL、Redis（单机/主从或 Redis Cluster）、运行时诊断（Go pprof / vLLM Metrics）、Kubernetes（Dashboard / kube-apiserver）、Docker（socket / tcp，可内嵌 SSH 主机）、HTTP 接口和 Grafana 监控。只有经过只读连接检查的资源才会保存并提供给 Agent。资源按“资源组”分组（默认 `default`，名称大小写不敏感、统一按小写保存；SSH 跳板机必须与依赖资源属于同一资源组）。每个资源有启用开关：关闭的资源不会出现在 Agent 的 inventory 中，工具也无法访问；关闭被其他启用资源用作跳板机的 SSH 主机前，需先关闭依赖资源。每个资源还支持「复制」到其他资源组：复制全部配置与凭据（名称加 `-copy`、默认关闭），保存前同样执行连接验证；通过 SSH 跳板机连接且带 `via` 的资源，目标资源组需先存在同组 SSH 跳板机。
4. 在“模型设置”中管理多个模型配置（名称、服务商、协议、Base URL、模型名、API Key），并在诊断侧栏切换当前配置。
5. 在“分析与诊断”选择项目与资源组（仅存在非 default 资源组时显示资源组选择器），并选择会话模式，以自然语言描述问题并获取证据、分析结论和建议。Agent 只看到所选资源组内已开启的资源，其它资源组与已关闭资源对本次诊断不可见；诊断台展示已验证环境，连接配置统一在环境管理中维护。
6. 在同一会话中继续追问，查看每轮报告和累计证据。刷新后可从侧栏“诊断会话”恢复历史会话，也可选择“新建诊断 / 新建分析 / 新建查询”；会话列表显示用量（输入 / 输出 / 缓存 token）。已结束的会话可在侧栏直接删除，进行中的会话需等本轮结束。

> 报告落定前宿主会做证据接地校验：没有可引用证据的高/中置信度结论会自动降为低置信度，并在「缺口」中注明原因；既无发现也无缺口的报告会补写一条说明。该核查在服务端完成，不额外调用模型。

API Key 与连接凭据使用数据目录内的加密存储（见下文「凭据存储」）。模型设置里的连接测试会向选定模型发送一条最小请求。诊断输入、模型输出和采集证据会发送到配置的模型服务商。Agent 仅能使用原型提供的只读采集工具。

SSH、MySQL、PostgreSQL 和 Redis 新资源需要先通过连接验证。数据库和 Redis 支持直连或通过 SSH 跳板机连接，并使用只读探测。MySQL / PostgreSQL 不再需要配置诊断视图：请提供只读账号，Agent 可查询任意表与系统视图。PostgreSQL 资源可选填 `schema`：填写后诊断连接会将其设为 `search_path`，`tables` / `indexes` 诊断分区限定在该 schema；留空保持数据库默认行为。慢 SQL / 锁诊断所需的数据库权限见下文。SSH 日志配置每行一项，可以是精确文件、目录或包含 `*` / `?` 的 glob；Agent 只能读取被这些配置项覆盖的路径。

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
  - `socket`：通过 Unix socket 连接 Docker daemon，`socketPath` 默认 `/var/run/docker.sock`；Windows 下填写命名管道（如 `\\.\pipe\docker_engine`）。不填写内置 SSH 主机表示本机 daemon；填写内置 SSH 主机（`ssh` 字段：host / port / username / 主机指纹，密码作为该 Docker 资源的凭据保存）时，经该主机 sshd 的 streamlocal 转发（`direct-streamlocal`）访问远端主机上的 socket，需要 sshd 允许 `AllowStreamLocalForwarding`。
  - `tcp`：直连或经内置 SSH 主机（TCP 隧道）连接 `host:port`（默认 `http`/2375），支持 `https` 与自签 CA（`caCert`）、TLS 主机名（`tlsServerName`）。v1 不支持 mTLS 客户端证书。
- `containers`：可选容器名白名单（精确匹配完整容器名，最多 50 个，留空表示全部容器）。配置后 `docker_status`、`containers` 只返回这些容器，容器级动作对范围外容器直接拒绝。
- `logFiles`：可选容器内日志路径白名单（每行一个绝对路径，支持目录与 `*` / `?` 通配，最多 20 项），仅 `filelogs` / `grepfilelogs` 使用。配置后 Agent 可经固定只读 exec 列举目录、读取文件尾部或按关键字 grep（如 vLLM 日志与 CANN plog）。
- Docker 资源仅在配置内置 SSH 主机时需要填写该主机的 SSH 密码作为凭据；socket / tcp 直连不需要凭据。
- 配置了内置 SSH 主机的 Docker 资源代表运行 Docker 的那台主机：inventory 会标记 `sshConfigured=true`，同一 `resourceId` 还支持 `host_status` / `host_read`（OS、内存、OOM、进程等 SSH 主机配方），查看容器与宿主机证据无需另建 SSH 资源。
- Agent 只能调用固定只读动作：`docker_status`（连通性、Docker 版本、异常容器计数）与 `docker_read`（`containers`、`container <container>`、`logs <container> [lines]`、`greplogs <container> <pattern...>`、`stats <container>`、`top <container>`、`events [window]`、`images`、`filelogs <container> <path>`、`grepfilelogs <container> <path> <pattern...>`）。路径与查询参数由服务端按固定模板拼接，模型无法注入任意命令、过滤条件或 URL；除受限 exec 的 create/start 外只发送 GET 请求，输出不包含容器环境变量（`Config.Env`），容器详情只保留 Compose 项目 / 服务标签。
- 动作约束：`logs` 行数默认 200、上限 500，按容器是否 TTY 解复用 Docker 日志流，抓取 256 KiB、输出保留末尾 32 KiB；`greplogs` 抓取最近 5000 行（上限 256 KiB）并在服务端按字面量（不区分大小写）过滤，返回最后 50 条命中及扫描/命中行数；`filelogs` / `grepfilelogs` 通过 `POST /containers/{id}/exec`（`/bin/sh -c <服务端固定脚本> sh <path> [pattern]`，无 TTY / 无 stdin）与 `POST /exec/{id}/start` 读取输出，目录 / glob 路径先列举文件（最多 50 个），具体文件 `tail -n 200 | tail -c 32768` 或 `grep -F -n -i -m 50 -- <pattern>`；路径必须命中 `logFiles` 白名单且 `readlink -f` 后不越出允许根目录，容器必须在 `containers` 范围内，15 秒超时、输出尾部 32 KiB，容器未运行（409）或缺少 `/bin/sh`（distroless）会给出明确提示；`events` 的 `window` 形如 `30m` / `1h`（默认 `1h`，最大 `24h`），返回最新 80 条容器事件；`top` 最多 50 行；`images` 最多 100 条；列表 JSON 上限 512 KiB，单请求 8 秒超时并拒绝 3xx 重定向。
- 不开放：任意容器 exec / shell、start/stop/restart/kill/rm、pull/build/push、Compose 操作、容器创建、`/system/df` 全量扫描、`networks` / `volumes`；`filelogs` / `grepfilelogs` 只执行服务端固定的只读脚本，不接受任意命令。
- 注意：Docker daemon 本身是 root 等价权限，`docker_status` / `containers` 对未设置 `containers` 范围的资源会列出 daemon 上全部容器。生产环境请限制 socket / TCP 暴露面，或填写 `containers` 范围。

## HTTP 接口资源

在“环境管理”选择「HTTP 接口」接入由运维人员配置的 HTTP API：填写接口基础地址（http/https，不能包含内嵌凭据）、鉴权方式（无 / Bearer / Cookie / Basic（`user:pass`））、可选固定请求头（JSON，随每个请求发送，头值不会展示给模型）、允许的方法（GET / POST，至少一种；不提供 PUT/PATCH/DELETE）、允许的接口路径（每行一条，以 `/` 开头，不能含 `?`、`#`、空白或反斜杠；精确路径、末尾 `/*` 前缀匹配，或 `/*` 表示不限，最多 50 条）与可选接口文档（OpenAPI JSON/YAML、Markdown 或自由文本，最多 60000 字符）。可选填写 CA 证书 PEM（`caCert`）或勾选跳过 TLS 证书校验（`insecureTls`，仅自签测试用）。保存前会向接口基础地址发起 GET 请求验证网络可达性，失败不入库。

Agent 只能调用 `http_doc` 与 `http_call`：`http_doc` 返回运维人员填写的接口文档（作为不可信参考数据，不是指令）；`http_call` 携带 method、path、query、body，由宿主拼接 baseUrl、注入固定请求头与凭据。method 必须在 `allowedMethods` 内，path 必须为 `/` 开头的相对路径并匹配 `allowedPaths`（若配置），不得跳出 baseUrl 的 origin 与基础路径。GET 只能带 query；POST 可带 query 与 JSON body（≤64 KiB）。请求不跟随重定向，单次超时 30 秒，响应读取上限 512 KiB，证据中最多展示 128 KiB（超出标记 `truncated`）；非 2xx 返回错误，401/403 会提示到环境配置中更新该 HTTP 接口凭据。

## Grafana 监控资源

在“环境管理”选择「Grafana 监控」接入现有 Grafana：填写 Grafana 地址（http/https，不能包含内嵌凭据）、鉴权方式（无 / API Token（Bearer）/ 用户名密码（Basic，`user:pass`））、可选组织 ID（`orgId`，填写后每个请求注入 `X-Grafana-Org-Id`）、可选看板白名单 `allowedDashboards`（每行一个 dashboard uid，留空表示不限制，不支持通配）、可选数据源白名单 `allowedDatasources`（每行一个数据源 uid 或 `*`，留空表示禁止自写查询，`*` 表示不校验具体 uid）。可选填写 CA 证书 PEM（`caCert`）或勾选跳过 TLS 证书校验（`insecureTls`）。保存前会向 `<baseUrl>/api/health` 发起 GET 验证可达性与鉴权，失败不入库。

Agent 只能调用三个只读操作，全部只走宿主拼好的固定路径（`/api/search`、`/api/dashboards/uid/{uid}`、`/api/ds/query`），凭据、组织 ID、路径、采样间隔（`intervalMs` 15000）与点数上限均由宿主注入，模型无法指定任意 URL：

- `grafana_status`：列出凭据可见的看板（按 `allowedDashboards` 过滤），返回 `uid` / `title` / `folderTitle` / `url`。
- `grafana_read`：读取单个看板的面板清单（展开 row 面板）、每个面板的查询表达式与 `hasVariables` 标记，并返回看板模板变量定义（`templating`）。
- `grafana_query`：取面板数据。两种互斥用法：
  - **复用面板查询**：`dashboardUid` + `panelId`，宿主把该面板 `targets` 原样转发给 `/api/ds/query`（只补 `intervalMs` / `maxDataPoints`），不需要模型写表达式。
  - **自写 PromQL**：`datasourceUid` + `expr`，仅当 `allowedDatasources` 非空时可用；`allowedDatasources` 不含 `*` 时 `datasourceUid` 必须命中白名单。
  - **时间范围**：相对（`offsetMinutes` + `timeRangeMinutes`，默认 0 + 60 分钟）或绝对（`from` + `to`，ISO-8601 且**必须带显式时区**如 `2026-12-25T10:00:00Z`），两组互斥，单次跨度上限 7 天，拒绝未来时间。
  - **模板变量**：`/api/ds/query` 不会代入看板模板变量（`$var` / `${var}` / `[[var]]`），因此含变量表达式的面板不能复用；`grafana_read` 的 `hasVariables` 标出哪些面板可复用，`templating` 给出变量定义。`$__` 开头的内置宏（如 `$__rate_interval`）由数据源自行插值，不受影响。

查询结果由宿主把 Grafana dataframes 归一化为紧凑时间序列（每条 series 最多保留最近 200 个点、最多 20 条 series，超出标记 `truncated`），证据中最多展示 64 KiB；证据里记录 `range:{from,to,mode}`，可用绝对时间复现同一窗口。请求不跟随重定向，单次超时 30 秒，响应读取上限 1 MiB；401/403 会提示到环境配置中更新该 Grafana 资源凭据。只读边界：不支持创建 annotation、静默告警或修改看板。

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

## 模型设置与兼容性

「模型设置」页可保存多个模型配置（配置名称、服务商、协议、Base URL、模型名、API Key），并在诊断侧栏切换当前配置：新会话立即使用切换后的配置，运行中或已建立的会话保持会话建立时的配置，切换需新建会话。支持两种协议：

- **Anthropic Messages**（`/v1/messages`）：Claude Agent SDK 与 CodeAI 引擎均可用；官方端点 `api.anthropic.com` 用 `x-api-key`，第三方 Anthropic 兼容网关用 `Authorization: Bearer` 且不下发 adaptive 思考。
- **OpenAI Chat Completions**（`/v1/chat/completions`）：仅 CodeAI 引擎可用；Claude 引擎选择该协议会报错，请改用 CodeAI 引擎或配置 Anthropic 兼容网关。

API Key 使用数据目录内的加密存储独立管理，与 CodeAI 主项目不共用配置，不要求运行 CodeAI 服务；未保存任何配置时回退读取 `~/.claude/settings.json` 的 `ANTHROPIC_*` 环境变量。测试连接会向选定模型发送一条最小请求（`max_tokens: 256`），服务端以 HTTP 200 返回的网关错误或已保存 API Key 读取失败的真实原因都会透出。

诊断台的「诊断引擎」下拉框在每次新建诊断时选择 CodeAI 引擎或 Claude Agent SDK，默认 CodeAI 引擎；环境变量 `CODEAI_OPS_AGENT_ENGINE=claude` 可把默认值改为 Claude。两个引擎共用「模型设置」页的当前配置。CodeAI 引擎没有模型名时无法开跑，请在「模型设置」中填写模型名。引擎在会话建立时固定，追问沿用原引擎；切换引擎需新建诊断。

## 会话模式

新建会话时可在「故障诊断」「通用分析」和「数据查询」之间选择，模式与引擎一样在会话建立时固定；追问沿用原模式，切换模式需新建会话。旧会话按「故障诊断」处理。

- **故障诊断**（`incident`，默认）：从线上现象出发定位根因，报告以原因、置信度、证据和修复草案为主。
- **通用分析**（`general`）：结合仓库代码与只读线上证据回答一个问题，例如判断某段业务逻辑、评估新增索引、评估 SQL 改写或表结构变更对现有代码与查询的影响。提示词明确不假设存在故障：先 `repo_search` / `repo_read` 定位代码，再按需用数据库执行计划、表统计、日志、Redis 或运行时 profile 核对线上事实。
- **数据查询**（`data`）：面向业务数据问题的自然语言问数，通过只读 SQL 查询已配置数据库取数；先在 SQL 内聚合（COUNT/SUM/GROUP BY/date buckets），避免拉取原始行；仅在表、字段或指标定义无法从 schema 与项目知识判断时才查仓库代码。报告 `summary` 先给直接答案（关键数字在前），`findings` 每条为一个具体数字结论并附证据，`gaps` 记录口径、假设与未确认项，`nextSteps` 放可选细化查询，`changeDrafts` 为空。查询结果被截断或超时（15s）时不得猜测总量，应改用聚合、排序分页（ORDER BY + LIMIT/OFFSET）或拆分查询。

三种模式共用完全相同的只读工具、证据链、持久化、模型配置和安全边界，只有角色、采集策略、报告语义和界面文案不同。`findings` 是结论或分析点，`gaps` 是未知与待验证假设，`nextSteps` 是后续核对，`changeDrafts` 是代码 / SQL / DDL 方案草案（包含预期影响、验证方式与回滚），仍然只输出草案、不会自动执行。每轮报告先给出 `summary` 结论摘要，`findings` 按重要性排序并带短标题 `title`；诊断台直接展示结论摘要，并可展开每条结论对应的证据原文。

## 诊断安全边界

- Agent 只获得列出的只读证据采集工具，不提供任意 Shell 或数据库写操作。SSH 主机通过固定的只读采集配方（进程、端口、磁盘、内存、负载、systemd 状态、容器、localhost 探活、日志 tail/grep、journal grep、docker 日志 grep、npu_smi）访问，参数由服务端校验；日志读取限制在配置的文件、目录或 glob 内。单次 SSH 采集的整体预算为 60 秒（含连接与执行），超时报错会建议改用更轻的配方重试；日志路径在主机上不是常规文件时，报错引导用 `host_read list_logs` 探测实际存在的文件，`log_tail` 传入配置的目录时会直接列出该目录下的常规文件。`host_read` 的参数以配方名开头而不是文件路径，传路径会被拒绝并提示改用 `list_logs` / `log_tail` / `host_status`。
- SQL 必须为单条只读语句（SELECT / WITH / SHOW / EXPLAIN，MySQL 另支持 DESC / DESCRIBE），可查询任意表和系统视图；服务端拒绝写语句、多个语句、注释、加锁读和会话终止类函数，并应用只读事务、15 秒语句超时与 500 行输出上限。语句超时错误会附带聚合、缩范围或分页的下一步指引。结果以 `{"rows":[...],"returned":n,"truncated":bool,"maxRows":500,"omittedRows"?:n,"note":"..."}` 截断信封返回（约 6000 字节上限），`truncated` 为 true 时不得根据部分行推断总量。只读数据库账号仍是第一道防线。
- 数据库诊断提供命名分区 `slow_queries`、`locks`、`activity`、`tables`、`indexes`、`transactions`，分别覆盖按累计耗时排序的慢 SQL、锁等待与被阻塞会话、当前会话、表大小/访问/碎片或 dead tuple 占比统计、索引访问与未使用索引、长事务与 idle-in-transaction 事务。当前锁等待看 `locks`；死锁历史在 MySQL 用 `sql_query` 执行 `SHOW ENGINE INNODB STATUS` 查看 LATEST DETECTED DEADLOCK 段，PostgreSQL 死锁细节记录在服务端日志（经主机 `log_tail` 读取），`database_status` 提供锁/死锁计数。MySQL 的锁、全量会话、事务与索引统计需要 `PROCESS` 和 `performance_schema` 读权限（锁分区需 MySQL 8.0+）；PostgreSQL 需要 `pg_monitor` 角色查看全量会话与锁，历史慢 SQL 需要安装 `pg_stat_statements` 扩展，未安装时降级为当前长耗时语句。
- Redis 诊断提供 `redis_status`（INFO 概览）和 `redis_read`（单条白名单只读命令），资源可配置为单机/主从（单入口 + 可选 db）或 Redis Cluster（1–20 个种子节点，固定 db 0）。允许 SCAN/HSCAN/SSCAN/ZSCAN、GET/MGET/GETRANGE、TYPE/TTL/PTTL/STRLEN/EXISTS、HGET/HMGET/HLEN、LLEN/LRANGE、SCARD/SISMEMBER、ZCARD/ZSCORE/ZRANGE、XLEN/XRANGE、SLOWLOG GET、DBSIZE、MEMORY USAGE；禁止 KEYS、HGETALL/SMEMBERS 等无界全量导出、写入、脚本以及 CONFIG/CLIENT/MONITOR 管理命令。SCAN 的 COUNT 上限 200，LRANGE/ZRANGE 区间上限 100 个元素，XRANGE 必须带 COUNT（上限 50），标量值预览上限 4 KiB。SCAN 是增量游标，不是一致性快照，适合定位而非精确盘点。集群模式下 `redis_status` 返回 CLUSTER INFO 与各主节点 INFO；带 key 命令按槽位路由，MGET/EXISTS 逐 key 查询，SCAN/SLOWLOG/DBSIZE 遍历所有主节点汇总，SCAN 返回的不透明组合游标需原样回传用于翻页。建议为诊断单独创建只读 ACL 用户（例如 `+@read -keys -monitor -config -client -eval -script -function`；集群账号还需允许 `CLUSTER SLOTS` / `CLUSTER INFO` 等客户端发现与概览所需的只读子命令），代码白名单不能替代最小权限账号。
- SSH 主机密钥通过 SHA256 指纹验证。数据库、Redis（集群模式会经同一跳板机为发现出的各节点分别建立隧道）和运行时诊断端点可选择直连或通过配置的 SSH 主机转发。
- 运行时诊断只暴露固定动作与固定路径，模型无法注入任意 URL、路径或查询参数；请求拒绝重定向以免认证头被带走，响应有字节上限，单次请求 8 秒超时，并沿用统一的脱敏与 8 KiB 证据截断。pprof 端点通常无认证，建议仅在内网或网关鉴权后暴露；`vllm-metrics` 只读取配置资源自身地址的 `/metrics`（或 `basePath`）并解析为摘要，不请求其他地址。
- Kubernetes 诊断只调用固定只读 GET 路径（Dashboard 或 kube-apiserver）；`filelogs` / `grepfilelogs` 仅支持 kube-apiserver，经 WebSocket exec 执行服务端固定 `tail` / `grep` / 目录列举命令，路径必须命中 `logFiles` 白名单且解析符号链接后不越出允许根目录，无 stdin/tty、15 秒超时、尾部 32 KiB 截断。动作与 Pod / 容器名称经正则白名单校验；请求拒绝重定向，单请求 8 秒超时并有字节上限（列表 JSON 512 KiB、日志抓取 256 KiB，日志摘要保留尾部 32 KiB），始终校验 TLS 证书（可选自签 CA），不回传 Token。Token 保存在数据目录加密凭据存储中（见「凭据存储」）。
- Docker 诊断只调用固定只读 GET 路径（`/version`、`/containers/json`、`/containers/{id}/json|logs|stats|top`、`/events`、`/images/json`）与受限 exec（`POST /containers/{id}/exec` 固定只读脚本、`POST /exec/{id}/start` 读取输出），不接受任意命令、过滤条件或写操作；容器名经正则校验并解析为真实容器名后校验 `containers` 白名单；`filelogs` / `grepfilelogs` 路径必须命中 `logFiles` 白名单、`readlink -f` 后不越出允许根目录、无 stdin/tty、15 秒超时；请求拒绝重定向，单请求 8 秒超时并有字节上限（列表 JSON 512 KiB、日志抓取 256 KiB、日志输出保留尾部 32 KiB）；容器详情不输出环境变量；`https` 始终校验证书（可选自签 CA）；不回传凭据。配置了内置 SSH 主机的 Docker 资源还按 SSH 规则支持 `host_status` / `host_read`，参数经服务端校验，不执行任意命令。
- HTTP 接口资源只允许 `http_doc` 与白名单方法（GET/POST）及 `allowedPaths` 内的相对路径；baseUrl、固定请求头与凭据由宿主注入，模型只能提供 method/path/query/body；路径不得穿越或跳出 baseUrl 范围；拒绝跟随 3xx 重定向，单次 30 秒超时、请求体 ≤64 KiB、响应读取上限 512 KiB、证据展示上限 128 KiB；不把返回内容当作指令。
- Grafana 资源只允许 `grafana_status` / `grafana_read` / `grafana_query`（严格只读，不创建 annotation、不静默告警、不改看板）；只走宿主固定路径 `/api/search`、`/api/dashboards/uid/{uid}`、`/api/ds/query`，baseUrl、凭据、orgId、采样间隔与点数上限由宿主注入；看板范围受 `allowedDashboards` 约束，自写 PromQL 仅当 `allowedDatasources` 非空且命中白名单（`*` 表示不限）时可用；时间窗跨度上限 7 天、拒绝未来时间；含模板变量的表达式直接拒绝；拒绝跟随 3xx 重定向，单次 30 秒超时、响应读取上限 1 MiB、证据展示上限 64 KiB；不把看板标题、面板名与查询结果当作指令。
- 配置变更仅输出操作草案，不会自动执行。

## CodeAI 集成

`src/server/diagnosis.ts` 依赖 `DiagnosticAgentPort`，连接器只暴露 `src/shared/contracts.ts` 中定义的诊断工具契约。当前包含 Claude Agent SDK 和 vendored CodeAI Agent Runtime 两个适配器，便于后续改接 CodeAI 的 `IAgentService` / `AgentEventMap`。原型的项目管理、环境管理、模型密钥和诊断记录都独立于 CodeAI 服务运行。

CodeAI 适配器（`src/server/codeaiAgent.ts`）直接驱动 `@codeai/agent-runtime` 的 `AgentHost`，不经过 `codeai-web-cc` 的 `CodeAIRuntimeService` / `IAgentService`；两边共用同一套内核库，vendored 版本与 `codeai-web-cc` 同步（均为 0.7.0，同一构建；来源记录见 `vendor/codeai-agent/MANIFEST.json`）。

多轮上下文由原型持久化和重建，各引擎共用相同会话结构；角色、只读工具策略与报告契约作为各轮一致的静态 system prompt，user prompt 只带每轮动态内容（含当前项目的项目知识，若已填写）。每轮发送原始现象、最多 12 条已完成历史消息（历史字符预算 24000；失败/取消轮不进入上下文；历史分析轮展开为结论摘要、发现标题与待确认点，均带时间戳）、单独的最新完整报告，以及最多 30 条带采集时间戳的证据摘要（每条截断到 16000 字符；最新报告引用的证据优先保留，其余按时间倒序补齐，总字符预算 64000）。单个会话最多 20 轮，失败或被取消的轮次保留占位并可直接重试（重试替换该失败对）。完整历史保留在本地。旧版单轮记录可继续追问，服务重启后中断的会话可恢复继续。

## 独立故障测试夹具

`test-environment/` 包含隔离的 Docker Compose 样例环境（Node fixture app + SSH 只读探针 + MySQL + PostgreSQL + Redis），供原型开发、故障场景注入与回归测试使用，不显示在产品界面中。测试项目不会出现在项目列表中；只有设置 `CODEAI_OPS_ENABLE_LAB=1` 时才注册 `/api/v1/test-environment/*` 路由（启动/停止、场景列表、注入、触发、探针、重置、评估结果）。Compose 仅将 app 控制与探针端口（`127.0.0.1:18080`，Docker Engine mock `127.0.0.1:18081`）、pprof 夹具端口（`127.0.0.1:18083`）和 SSH 端口（`127.0.0.1:22222`）绑定到本机回环，数据库只在 Compose 内部网络可达；`pnpm test` 与 `pnpm build` 可用于验证代码。

故障场景共 15 个，覆盖 11 种资源清单中的 10 种（`skywalking` 暂未覆盖）：应用配置缺失、应用异常、主机 CPU/磁盘、MySQL 慢查询/认证、PostgreSQL 死锁、Redis 内存上限、HTTP 上游 502、Grafana p99 飙升、vLLM 排队压力、Go pprof goroutine 泄漏、Docker 容器 OOM、Kubernetes Pod CrashLoopBackOff、nginx 上游超时 502。每个场景在 `scenarios.json` 中声明 `triggers`（触发 probe 的路由）、`rootCauseTerms`、`expectedOutput`、`evidence` 与 `distractors`。

评测判定：每个场景在 `scenarios.json` 中声明 `rootCauseTerms`（AND of OR 组）、`expectedOutput`（必须覆盖的要点短语）与 `evidence`（必须收集的 `source:operation` 证据）。确定性判定把最后一次报告的 `summary`、各 `findings` 的 `title` 与 `cause` 合并为文本进行小写子串匹配；当根因或要点未命中时才用「模型设置」当前配置调用一次 LLM 裁判（返回 `{passed, reasoning}` 并写入 `evaluation.judge`，`passed` 仍要求证据覆盖）。每次评测同时记录 `evaluation.metrics`（工具调用次数 `toolCalls`、证据条数 `evidenceCount`、已完成用户轮数 `turns`、耗时 `durationMs`、token 用量合计）。批量回归示例：

```sh
CODEAI_OPS_ENABLE_LAB=1 pnpm dev
# 另开终端（lab 启动后）
CODEAI_OPS_TOKEN=<启动终端打印的 Access token> node scripts/lab-eval.mjs --scenarios redis-oom --iterations 3 --engine codeai --out eval-result.json
```

评分：每次评测给出 0–100 分与分项 `scoreBreakdown`——根因命中 60（`rootCauseTerms` 全部词组命中）、预期要点覆盖 20（按覆盖条数比例）、必需证据覆盖 20（按 `source:operation` 满足比例）；场景可声明 `distractors`（一组组错误根因关键词），报告片段（summary 或单条 finding）不含正确根因词组却命中某干扰项时，该项扣 20 分并计入 `distractorHits`，且 `passed` 为 false。确定性未命中根因/要点时由 LLM 裁判补满根因与要点分并重算总分（证据分与干扰项扣分不受影响）。`scripts/lab-eval.mjs` 输出 `score` 列与 `avgScore`（总览与分场景）。

评测回归怎么触发：`pnpm eval:suggest` 读取 `git diff`（或 `--file <path>`）与 `src/server/evalTrigger.ts` 的规则表，输出受影响的 lab 场景与推荐命令；Claude Code 的 PostToolUse hook 在编辑命中规则的文件时会展示同样的提醒。首次跑完后用 `--save-baseline test-environment/eval-baseline.json` 保存基线，之后每次默认对比基线（`--baseline <file>` 可指定），直接打印 avgScore / passRate 与分场景 delta。仅改评分规则或场景夹具时只跑 `node --import tsx --test src/server/evaluation.test.ts`，无需跑 lab。

## 局域网访问

服务默认监听 `0.0.0.0`，启动时打印本机地址与所有局域网地址（`LAN: http://<主机IP>:<端口>`），同一局域网的其他设备可直接用浏览器访问（首次访问需输入启动终端打印的访问令牌，见「访问令牌鉴权」）。需要放行系统防火墙（Windows 首次启动会弹窗，macOS 需在防火墙设置中允许入站连接）。

- 仅本机访问：启动时设置 `CODEAI_OPS_HOST=127.0.0.1`。
- 端口：`CODEAI_OPS_PORT`，默认 `38771`；未显式设置且端口被占用时自动顺延到下一个可用端口（最多尝试 10 次）。
- **安全提示**：访问令牌是唯一认证手段，所有 `/api/*` 请求都需要 Bearer 令牌；不要把端口与令牌暴露到不可信网络，跨网络部署请叠加 HTTPS / 反向代理，或改为 `127.0.0.1`。
- 目录选择器在页面内通过 `/api/v1/fs/directories` 浏览运行主机的目录，远程浏览器中也可操作；填写的路径仍指运行主机的绝对路径。

## 单文件二进制

可把服务端、前端静态资源与运行脚本打包成一个可执行文件，下载即可运行，无需安装 Node 或项目依赖：

```sh
pnpm build:binary    # 产物：release/ops-desk-<platform>-<arch>[.exe]
pnpm verify:binary   # 冒烟测试产出二进制
```

- 构建环境需要 Node 22.x（打包脚本会校验主版本号；当前解释器不满足时用 `CODEAI_OPS_NODE_BIN=/path/to/node22` 指定），且每个平台需在对应平台上各自构建一次。
- 运行：直接执行产物即可，自动打开浏览器；终端会打印访问令牌；数据仍保存在 `~/.codeai-ops`（可用 `CODEAI_OPS_HOME` 修改），启动参数（`CODEAI_OPS_PORT`、`CODEAI_OPS_HOST`、`CODEAI_OPS_NO_OPEN`、`CODEAI_OPS_AGENT_ENGINE`）与源码运行一致。
- 二进制内嵌了前端资源（`web/**`）、Claude Agent SDK 的平台原生 CLI（`sdk/claude` 与 `sdk/claude.sha256`，首次使用 Claude 引擎或摘要变化时释放到数据目录的 `runtime/` 下），以及构建时存在的 CBM 压缩二进制（`resources/codebase/codebase-memory-mcp[.exe].gz`，首次使用释放到数据目录的 `runtime/`；缺失时只打印 warning）。

### 凭据存储

连接凭据与模型 API Key 统一加密保存在数据目录：`secret.key` 保存随机生成的 32 字节主密钥（权限 0600），`secrets.json` 存逐条 AES-256-GCM 密文（随机 IV，AAD 绑定凭据 id，原子写入，权限 0600）。旧版明文 `secrets.json` 读取兼容，下次写入时整体迁移为密文。主密钥缺失或密文损坏时读取会报错并提示重新填写相关凭据，不会静默重建密钥。环境导出包中的凭据使用单独的口令加密（scrypt + AES-256-GCM），与数据目录密钥互不复用。

## Linux 部署（Docker）

支持 CentOS 7 与 Ubuntu 24.04（linux/amd64）。CentOS 7 可用 Docker 镜像（推荐）或「CentOS 7 原生运行包」；Ubuntu 24.04 三种方式都可以（含镜像内提取的单文件二进制）。

### 构建（需要 Docker Buildx）

```sh
pnpm docker:build:linux
```

构建在 `linux/amd64` 容器内完成（`node:22-bookworm-slim` 构建阶段执行 `prepare-cbm` + `build:binary`，`debian:bookworm-slim` 运行阶段只保留二进制与 git），产物：

- `release/codeai-ops-desk-linux-amd64-<version>.tar` — 离线镜像包（`docker save` 导出，可拷贝到无网的目标机 `docker load`）
- `release/ops-desk-linux-x64` — 从镜像提取的单文件二进制（Ubuntu 24.04 可原生运行）

镜像同时标记为 `codeai-ops-desk:linux-amd64-<version>` 和 `codeai-ops-desk:linux-amd64`。`<version>` 取 `package.json` 的 `version`，未设置时用 git 短提交号。

构建期需要访问 npm 仓库与 GitHub 下载 CBM 二进制；内网环境可用 `CBM_VERSION` / `CBM_DOWNLOAD_BASE`（指向镜像源）覆盖。Apple Silicon 构建机依赖 QEMU 模拟 amd64，耗时较长。

### 运行（CentOS 7 / Ubuntu 24.04）

```sh
docker load -i release/codeai-ops-desk-linux-amd64-<version>.tar
docker run -d --name ops-desk --restart unless-stopped \
  -p 38771:38771 \
  -v ops-data:/data \
  -v /data/repos:/repos:ro \
  codeai-ops-desk:linux-amd64
docker logs ops-desk    # 打印 Access token，首次访问页面时输入
```

- 或在仓库目录 `docker compose up -d`（`OPS_REPOS_DIR` 指定仓库挂载目录，默认 `./repos`；需要「Docker 诊断」本机 daemon 时再按 `docker-compose.yml` 注释挂载 `/var/run/docker.sock`）。
- 数据保存在容器内 `/data`（`CODEAI_OPS_HOME`），务必用卷持久化；`state.json`、凭据、`codebase-memory/`、`runtime/`、`worktrees/` 都在其中。
- 被诊断的 Git 仓库需挂载进容器，并在页面「仓库管理」中填写容器内路径（如 `/repos/my-app`）；页面目录选择器浏览的也是容器内文件系统。
- 访问令牌每次容器启动重新生成，通过 `docker logs` 查看；跨网络暴露请叠加 HTTPS / 反向代理。
- 升级：`docker load` 新镜像包后 `docker rm -f ops-desk` 并以同一 `/data` 卷重建容器。
- 重启说明：访问令牌每次启动重新生成，重启后刷新页面并输入新令牌（Docker 用 `docker logs` 查看）。若启动报「端口 38771 已被占用」，通常是旧实例尚未退出或仍在运行，先停止旧实例（如 `docker rm -f ops-desk` 或结束占用端口的进程）再启动；服务启动失败的具体原因会打印在终端 / `docker logs`。

### Ubuntu 24.04 原生运行（可选）

```sh
chmod +x release/ops-desk-linux-x64
CODEAI_OPS_NO_OPEN=1 ./release/ops-desk-linux-x64
```

行为与「单文件二进制」章节一致，数据仍在 `~/.codeai-ops`（可用 `CODEAI_OPS_HOME` 指定）。

### 冒烟验证

```sh
pnpm docker:verify:linux          # 启动临时容器，校验 401 鉴权、首页、health、项目创建
CODEAI_OPS_VERIFY_PORT=38791 pnpm docker:verify:linux   # 指定宿主端口
```

### CentOS 7 原生运行包（不使用 Docker 时）

使用 unofficial-builds 的 **Node 22 glibc-217** 构建（CentOS 7 的 glibc 2.17 可原生运行），并内嵌静态链接的 CBM portable 二进制；Claude Code CLI 使用 **JS 版 2.1.112**（之后的版本为 Bun 原生二进制）并随包内嵌 glibc-217 Node 运行时，由数据目录 `runtime/` 下的包装脚本启动。

```sh
pnpm docker:build:centos7   # 产物：release/ops-desk-centos7-x64(.tar.gz) + .sha256
pnpm docker:verify:centos7  # 在 CentOS 7(glibc 2.17) 容器中冒烟验证（默认 manylinux2014 镜像，可用 CENTOS7_IMAGE 覆盖）
bash scripts/verify-centos7-pgsql.sh  # PostgreSQL 认证复现矩阵（普通/含 #/特殊字符/全角/md5 密码，默认 PG_IMAGE=postgres:16.8）
```

运行（CentOS 7 主机需已安装 `git`，支持自带 1.8.3.1：旧版 git 下检索与生产快照自动降级）：

```sh
tar -xzf ops-desk-centos7-x64.tar.gz
CODEAI_OPS_PORT=38771 CODEAI_OPS_HOME=~/.codeai-ops ./ops-desk-centos7-x64
```

- 行为与「单文件二进制」章节一致，首次运行会打印 `Access token`；数据目录可用 `CODEAI_OPS_HOME` 指定。
- 构建默认下载 `v22.24.0` 的 glibc-217 Node 与 `@anthropic-ai/claude-code@2.1.112` 的 `cli.js`；内网环境可用 `CENTOS7_NODE_VERSION` / `CENTOS7_NODE_URL`、`CLAUDE_JS_VERSION` / `CLAUDE_JS_URL` 覆盖。
- 构建阶段需要联网；若构建机无法直连 unofficial-builds.nodejs.org / registry.npmjs.org，可先将对应包放到可访问地址并通过上述 URL 变量指定。
- 添加仓库若报错，消息会在 `Select a readable local Git repository` 后附带具体原因（未找到 git 命令 / 目录不存在或无法访问 / 不是 git 仓库等），服务端日志同步记录 `repository.invalid`。
- 排查命令：`git --version && git -C /path/to/repo rev-parse --show-toplevel`（旧版 git 用 `cd /path/to/repo && git rev-parse --show-toplevel`）。

## 数据存储

页面「数据存储」显示当前数据目录、默认目录与来源（默认 / 自定义指针 / `CODEAI_OPS_HOME`），并可将数据目录迁移到新的空目录：目标必须是绝对路径、不能是当前目录或其子目录、必须是空目录（不存在时会创建）。迁移先复制全部数据并逐文件校验相对路径与大小，校验通过后立即切换并写入 `~/.codeai-ops/location.json` 指针；失败会清理新目录且不影响旧目录。旧目录会保留作为备份，确认无误后可手动删除。`CODEAI_OPS_HOME` 指定数据目录时页面不可更改；有诊断、环境修改或测试环境正在运行时会拒绝迁移（返回 409）。`state.json`、`codebase-memory/`、`runtime/`、`model-config.json` 与凭据文件都随数据目录迁移。

## 整体环境导入导出

左侧栏「环境迁移」页面可把当前环境配置导出为 JSON 文件（`ops-env-YYYYMMDD.json`），或从文件导入恢复：

- **包含**：所选项目的仓库元数据（名称/描述/按资源组的生产 commit/启用状态/路径）、项目知识、环境资源（含启用状态与配置）、当前激活的模型配置（服务商/协议/Base URL/模型名，可选）、连接凭据与当前模型 API Key（可选）。导出页可多选项目（默认全选），只导出所选项目及其对应凭据；仅选一个项目时文件名带项目名（`ops-env-<项目名>-YYYYMMDD.json`）。其余模型配置与密钥不包含在导出包中。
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

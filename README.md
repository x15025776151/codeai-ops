# CodeAI Ops Prototype

独立运行的 AI 运维诊断原型，后续可通过诊断 Agent 端口接入 CodeAI。需要 Node.js 20+ 和 pnpm。

```sh
pnpm install
pnpm dev
```

访问 `http://127.0.0.1:38772`。开发服务仅监听本机回环地址，项目和运行历史保存在 `~/.codeai-ops`。

## 工作流程

1. 在“仓库管理”中选择并添加本地 Git 仓库。添加时可登记线上运行的生产 commit（可选，7–40 位十六进制 SHA），之后可在仓库管理中修改或清除，诊断时 Agent 会获知该版本。
2. 显式扫描仓库，查看技术栈、部署文件和数据服务线索。
3. 在“环境管理”里补充主机、数据库、Redis 和运行时诊断连接信息。只有经过只读连接检查的资源才会保存并提供给 Agent。
4. 在“模型设置”中配置兼容 Anthropic Messages API 的模型服务商、模型名和 API Key。
5. 在“故障诊断”选择仓库，以自然语言描述现象并获取证据、诊断分析和建议。诊断台展示已验证环境，连接配置统一在环境管理中维护。
6. 在同一会话中继续追问，查看每轮报告和累计证据。刷新后可从“诊断会话”恢复历史会话，也可选择“新建诊断”；已结束的会话可在侧栏直接删除，进行中的会话需等本轮结束。

API Key 保存在 macOS Keychain 或 Windows Credential Manager。模型设置里的连接测试会向选定模型发送一条最小请求。诊断输入、模型输出和采集证据会发送到配置的模型服务商。Agent 仅能使用原型提供的只读采集工具。

仓库扫描只根据已跟踪的部署文件填写服务类型、服务名和默认端口，不会推测主机地址、用户名或凭据。SSH、MySQL、PostgreSQL 和 Redis 新资源需要先通过连接验证。数据库和 Redis 支持直连或通过 SSH 跳板机连接，并使用只读探测。MySQL / PostgreSQL 不再需要配置诊断视图：请提供只读账号，Agent 可查询任意表与系统视图。慢 SQL / 锁诊断所需的数据库权限见下文。SSH 日志配置每行一项，可以是精确文件、目录或包含 `*` / `?` 的 glob；Agent 只能读取被这些配置项覆盖的路径。

环境管理支持编辑已保存的资源，编辑时密码留空会保留当前凭据。保存前验证修改后的连接，修改 SSH 时还会验证依赖它的数据库与 Redis，全部通过后保存。诊断和环境修改在同一项目内互斥，避免采集中途更换连接信息。

运行时诊断当前支持 Go 的 `net/http/pprof`：填写 http(s) 地址、诊断路径（默认 `/debug/pprof`）和认证方式（无认证 / Basic / Bearer）。保存前会请求 pprof 索引页校验连通性，失败不入库。Agent 只能调用 `runtime_status` 和 `runtime_read` 的固定动作（`heap`、`allocs`、`goroutine`、`block`、`mutex`），不能拼接任意路径或查询参数；heap / allocs 以 `?debug=1` 文本解析为按分配点聚合的 Top 列表。profile 是采样数据，结论需结合 SSH 主机内存、cgroup 与容器统计交叉验证。

## 模型兼容性

默认 Agent 使用 Claude Agent SDK，模型请求采用 Anthropic Messages API。可使用 Anthropic 或兼容该协议的网关。OpenAI Chat Completions 专用端点当前不兼容。API Key 与 Base URL 从 CodeAI 主项目独立管理，不要求运行 CodeAI 服务。

## 诊断安全边界

- Agent 只获得列出的只读证据采集工具，不提供任意 Shell 或数据库写操作。SSH 主机通过固定的只读采集配方（进程、端口、磁盘、内存、负载、systemd 状态、容器、localhost 探活、日志 tail/grep）访问，参数由服务端校验；日志读取限制在配置的文件、目录或 glob 内。
- SQL 必须为单条只读语句（SELECT / WITH / SHOW / EXPLAIN，MySQL 另支持 DESC / DESCRIBE），可查询任意表和系统视图；服务端拒绝写语句、多个语句、注释、加锁读和会话终止类函数，并应用只读事务、3 秒语句超时与 500 行输出上限。只读数据库账号仍是第一道防线。
- 数据库诊断提供命名分区 `slow_queries`、`locks`、`activity`、`tables`，分别覆盖按累计耗时排序的慢 SQL、锁等待与被阻塞会话、当前会话和表大小/访问统计。MySQL 的锁与全量会话视图需要 `PROCESS` 和 `performance_schema` 读权限（锁分区需 MySQL 8.0+）；PostgreSQL 需要 `pg_monitor` 角色查看全量会话与锁，历史慢 SQL 需要安装 `pg_stat_statements` 扩展，未安装时降级为当前长耗时语句。
- Redis 诊断提供 `redis_status`（INFO 概览）和 `redis_read`（单条白名单只读命令）。允许 SCAN/HSCAN/SSCAN/ZSCAN、GET/MGET/GETRANGE、TYPE/TTL/PTTL/STRLEN/EXISTS、HGET/HMGET/HLEN、LLEN/LRANGE、SCARD/SISMEMBER、ZCARD/ZSCORE/ZRANGE、XLEN/XRANGE、SLOWLOG GET、DBSIZE、MEMORY USAGE；禁止 KEYS、HGETALL/SMEMBERS 等无界全量导出、写入、脚本以及 CONFIG/CLIENT/MONITOR 管理命令。SCAN 的 COUNT 上限 200，LRANGE/ZRANGE 区间上限 100 个元素，XRANGE 必须带 COUNT（上限 50），标量值预览上限 4 KiB。SCAN 是增量游标，不是一致性快照，适合定位而非精确盘点。建议为诊断单独创建只读 ACL 用户（例如 `+@read -keys -monitor -config -client -eval -script -function`），代码白名单不能替代最小权限账号。
- SSH 主机密钥通过 SHA256 指纹验证。数据库、Redis 和运行时诊断端点可选择直连或通过配置的 SSH 主机转发。
- 运行时诊断只暴露固定动作与固定 profile 路径，模型无法注入任意 URL、路径或查询参数；请求拒绝重定向以免认证头被带走，响应有字节上限，单次请求 8 秒超时，并沿用统一的脱敏与 8 KiB 证据截断。pprof 端点通常无认证，建议仅在内网或网关鉴权后暴露。
- 配置变更仅输出操作草案，不会自动执行。

## CodeAI 集成

`src/server/diagnosis.ts` 依赖 `DiagnosticAgentPort`，连接器只暴露 `src/shared/contracts.ts` 中定义的诊断工具契约。当前包含 Claude Agent SDK 和 vendored CodeAI Agent Runtime 两个适配器，便于后续改接 CodeAI 的 `IAgentService` / `AgentEventMap`。原型的项目管理、环境管理、模型密钥和诊断记录都独立于 CodeAI 服务运行。

多轮上下文由原型持久化和重建，各引擎共用相同会话结构。每轮发送原始现象、最近 12 条对话、最新完整报告和最近 30 条证据摘要，每条摘要最多 2000 字符。完整历史保留在本地。旧版单轮记录可继续追问，服务重启后中断的会话可恢复继续。

## 独立故障测试夹具

`test-environment/` 包含隔离的 Docker Compose 样例环境，供原型开发和回归测试使用。该测试夹具不显示在产品诊断页面中。可通过 README 中的 `pnpm test` 与 `pnpm build` 验证代码，夹具服务由原型内部测试流程使用。

## 验证

```sh
pnpm test
pnpm build
```

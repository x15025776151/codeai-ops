# `test-environment/AGENTS.md` — 故障测试夹具与评测指南

> 配合根目录 `AGENTS.md` 与 `src/server/AGENTS.md` 阅读。详细手工启动参数亦见 `test-environment/README.md`。

## 1. 夹具结构与容器拓扑

本目录提供一个隔离的 Docker Compose 故障测试环境（Compose 项目名固定为 `codeai-ops-diagnostic-lab`），用于端到端回归评测诊断准确度：

| 路径 / 服务 | 职责与端口 |
|-------------|------------|
| `test-environment/compose.yaml` | 编排全部容器；仅回环暴露受控端口，数据库仅在内部 `sandbox` 网络可达 |
| `test-environment/app/`（`app` 服务） | `127.0.0.1:18080` / `18081`；模拟业务应用与带鉴权的故障注入控制 API（仅接受白名单场景 ID，不接受任意 shell） |
| `test-environment/app/scenarios.json` | 15 个故障场景定义与评分口径源 |
| `test-environment/ssh/`（`ssh` 服务） | `127.0.0.1:22222`；与 `app` 共享 PID 命名空间（`pid: service:app`）及只读日志卷 |
| `test-environment/pprof/`（`pprof` 服务） | `127.0.0.1:18083`；Go `net/http/pprof` 诊断夹具 |
| `test-environment/mysql/`、`postgres/`、`redis` | MySQL 8.4、PostgreSQL 17、Redis 7.4（`maxmemory 32mb noeviction`） |
| `test-environment/seed-project/` | 供仓库类场景（`app-config` / `app-exception`）使用的本地种子代码仓 |

当前 15 个故障场景 ID：`app-config`、`app-exception`、`host-cpu`、`host-disk`、`mysql-slow`、`mysql-auth`、`postgres-deadlock`、`redis-oom`、`http-upstream-502`、`grafana-p99-spike`、`vllm-queue-pressure`、`pprof-goroutine-leak`、`docker-container-oom`、`k8s-pod-crashloop`、`nginx-502`。

## 2. 评测触发与执行闭环

1. **判断需要跑哪些场景**：改动诊断链路、采集器、排查手册或本目录夹具后，先执行：
   ```sh
   pnpm eval:suggest
   ```
   规则定义在 `src/server/evalTrigger.ts`：
   - 仅改 `test-environment/app/scenarios.json` 或评分逻辑（`src/server/evaluation.ts` / `evalJudge.ts` / `evalTrigger.ts`）：只需跑单测 `node --import tsx --test src/server/evaluation.test.ts`，无需跑 lab。
   - 改动 `test-environment/app/app.mjs` 或 `test-environment/compose.yaml`：会影响全部场景，推荐跑 lab 回归。
2. **执行 lab 批量评测**：
   - 先以 `CODEAI_OPS_ENABLE_LAB=1` 启动 Ops Desk 服务端，并确保测试环境处于 running 状态。
   - 运行评测脚本并对比基线（若存在 `test-environment/eval-baseline.json` 会自动对比，向用户汇报 `avgScore` 与分场景 delta）：
     ```sh
     CODEAI_OPS_TOKEN=<访问令牌> node scripts/lab-eval.mjs \
       --scenarios <id1,id2> \
       --baseline test-environment/eval-baseline.json
     ```
   - 首次建立或有意更新基线时加 `--save-baseline test-environment/eval-baseline.json` 并提交该文件。

## 3. 安全与环境清理约束

- **凭据管理**：优先通过 Ops Desk 侧车（`src/server/testEnvironment.ts`）生成并加密保存随机凭据；手工 CLI 启动时仅用临时环境变量（`DB_PASSWORD` / `REDIS_PASSWORD` / `SSH_PASSWORD` / `CONTROL_TOKEN`）注入，禁止把明文密码写入仓库文件。
- **精准清理**：停止容器时必须显式指定 `-p codeai-ops-diagnostic-lab -f test-environment/compose.yaml`，禁止在其他目录执行泛化 `docker compose down`。
  - `docker compose ... down`：保留测试数据卷。
  - `docker compose ... down -v`：彻底删除数据卷。

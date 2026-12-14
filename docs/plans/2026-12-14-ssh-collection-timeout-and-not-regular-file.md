# SSH 采集两类报错修复计划

> **执行者必读：** 建议逐步骤执行，每个步骤完成后验证再进入下一步。

**目标：** 修复 SSH 采集中反复出现的两类报错——①「读取主机信息失败：SSH collection timed out or was cancelled」（25 秒整体超时预算过紧且无法区分超时/取消）；②「Remote command exited 3: not a regular file: xxx」（远端守卫报错缺乏引导，模型反复猜路径）。

**架构：** 纯服务端小改动，两处都在 `src/server/connectors.ts`：把 25s 超时放宽到 60s 并让报错信息区分「超时」与「取消」、附重试建议；把远端 `[ -f ]` 守卫的 stderr 从裸路径升级为带引导的提示（用 list_logs 探测可用文件），让 Agent 一次失败后就能自我纠正。同步更新单测与 README 超时文档。

**技术栈：** TypeScript (Node ≥20)、ssh2、node:test。

---

## 1. 需求理解

**核心目标**：消除诊断过程中 SSH 采集的两大高频失败。

**根因（已核实）：**

### 报错 1：`SSH collection timed out or was cancelled`

定位：`src/server/connectors.ts:65`（`readCommand` 内的 abort 回调）。

**有超时，且有两层：**

| 层 | 位置 | 当前值 | 说明 |
|---|------|--------|------|
| 采集整体预算 | `connectors.ts:319` `AbortSignal.timeout(25_000)` | 25s | 覆盖「openSsh 连接 + exec + 流读取」全程，超时即触发 abort → `readCommand` reject 该消息 |
| SSH 握手 | `connectors.ts:56` `readyTimeout: 5000` | 5s | 只管握手，本次不动 |

用户已决策：整体预算 **25s → 60s**，握手保留 5s。

问题点：
- `docker_stats --no-stream`、`journalctl -n 80`、大日志 `grep_log` 在真实主机上常超 25s。
- 该消息同时承接 `AbortSignal.timeout`（超时）与用户取消（`POST /api/v1/runs/:id/cancel` 调 `controller.abort()`）两种来源，**无法区分**，模型拿不到「该换轻配方重试」的信号。

### 报错 2：`Remote command exited 3: not a regular file: xxx`

定位：`src/server/connectors.ts:234` 与 `connectors.ts:240`（`logFilePrelude` 生成的远端 shell 守卫）。

触发链：模型传入的路径通过了**本地白名单**（`requireLogEntry`：精确文件 / 目录前缀 / glob 均合法），但远端 `[ -f "$r" ]` 判定不是常规文件。三种典型场景：

1. **目录型配置被当文件 tail**：配置项是 `/var/log/nginx`（目录），模型直接 `tail_log /var/log/nginx` → 不是常规文件 → exit 3。
2. **精确文件不存在**：配置了 `/var/log/opsdemo/app.log` 但主机上还没生成 / 已轮转 / 路径配错。
3. **glob 命中但文件不存在**：`/var/log/app-*.log` 白名单匹配通过，远端实际无匹配文件。

问题点：stderr 只有 `not a regular file: $f`，**模型不知道下一步该做什么**，于是换个路径再猜 → 反复报错。修复方向：报错信息引导「路径不是常规文件，用 host_read list_logs 列出实际存在的文件再试」。

**约束条件：**
- 只读安全边界不变：远端命令仍是固定配方 + 守卫，不新增任意 shell 能力。
- `exit 3` 的语义（路径无效）与 `exit 4`（越界）保持不变，仅丰富 stderr 文案。
- 诊断 Agent 预算已全开放（用户记忆：无轮次/调用/金额上限），放宽 60s 与此一致。

**隐含需求：** 单测覆盖新文案；README 的超时文档同步（若提及）。

---

## 2. 现状分析

### 可复用资源

| 资源 | 路径 | 复用方式 |
|------|------|---------|
| `readCommand` | `src/server/connectors.ts:63` | 直接修改 abort 回调文案 |
| `logFilePrelude` | `src/server/connectors.ts:231` | 直接修改 exit 3 的 stderr 文案 |
| `formatRemoteFailure` | `src/server/connectors.ts:60` | 不动，纯拼接函数 |
| 既有测试模式 | `src/server/connectors.test.ts:72` | 参考其断言写法扩展新用例 |
| README 安全清单 | `README.md:46` | 在 SSH 条目补充超时/报错说明（如需） |

### 需修改的现有文件

| 文件 | 修改内容 | 影响范围 |
|------|---------|---------|
| `src/server/connectors.ts` | ① `connectRemote` 25_000 → 60_000；② `readCommand` abort 文案区分超时/取消；③ `logFilePrelude` exit 3 文案加引导 | 低（文案与常量，无逻辑结构变更） |
| `src/server/connectors.test.ts` | 新增/调整断言覆盖新文案 | 低 |
| `README.md` | 安全清单 SSH 行补充 60s 超时说明 | 低 |

### 参考实现

- `readSshHostFingerprint`（`connectors.ts:129`）：已有「超时与取消分开报错」的先例（`读取 SSH 主机指纹超时` vs `读取 SSH 主机指纹已取消`），本次 `readCommand` 沿用同一模式。

---

## 3. 方案设计

### 数据流（现状与改动点）

```plantuml
@startuml
participant "Agent(diagnosis.ts)" as AG
participant "collectRemote\nconnectors.ts:316" as CR
participant "openSsh" as SSH
participant "readCommand" as RC
participant "远端主机" as HOST

AG -> CR : host_read / log_tail
CR -> CR : AbortSignal.any(parent,\nAbortSignal.timeout(60s))\n【改:25s→60s】
CR -> SSH : connect (readyTimeout 5s 不变)
CR -> RC : ssh.exec(命令)
RC -> HOST : 执行守卫+配方
alt 文件不是常规文件
  HOST --> RC : exit 3 + stderr
  RC --> AG : Remote command exited 3\n【改:stderr 加 list_logs 引导】
end
alt 60s 到期
  RC -> RC : signal abort
  RC --> AG : 【改】"SSH collection timed out (60s).\nTry a lighter recipe..."
end
alt 用户取消
  RC --> AG : 【改】"SSH collection was cancelled"
end
@enduml
```

### 文件结构

- 修改：`src/server/connectors.ts` — 三处小改
- 修改：`src/server/connectors.test.ts` — 断言补充
- 修改：`README.md` — 一行文档

### 服务端设计（无前端改动）

**改动 ①：超时预算**

```ts
// connectors.ts:319
const signal = AbortSignal.any([parent, AbortSignal.timeout(25_000)]);
//                                          ↓
const signal = AbortSignal.any([parent, AbortSignal.timeout(60_000)]);
```

**改动 ②：`readCommand` abort 文案区分两种来源**

`AbortSignal.timeout()` 到期时 signal 的 `reason` 是 `DOMException`（name 为 `TimeoutError`）；用户取消的 reason 是默认 `AbortError`。据此区分：

```ts
// connectors.ts:65 附近
const abort = () => reject(new Error(
  signal.reason?.name === 'TimeoutError'
    ? 'SSH collection timed out after 60s. Retry with a lighter recipe (e.g. host_read processes/load instead of docker_stats or journal, or a smaller grep_log range).'
    : 'SSH collection was cancelled'
));
```

注意：`signal.reason` 在 Node 20+ 为 DOMException，`?.name` 安全。报错是给 Agent 看的（`diagnosis.ts:95` 会拼进 `Collection failed for ...` 返回给模型），用英文引导语即可，与现有 `Log path not allowed. ... Use host_read list_logs to discover files.`（`connectors.ts:228`）风格一致。

**改动 ③：`logFilePrelude` exit 3 stderr 引导**

```ts
// connectors.ts:234（精确文件分支）
return `f=${file}; [ -f "$f" ] || { echo "not a regular file: $f. Use host_read list_logs to see configured log files that exist, then retry with a concrete existing file path" >&2; exit 3; }; r="$f"; `;
// connectors.ts:240（目录/glob 分支）同文案
```

同一提示字符串提取为常量 `LOG_NOT_REGULAR_FILE_HINT`，两分支共用，避免重复。

**改动 ④：README**

`README.md:46` SSH 行追加：「单次 SSH 采集的整体预算为 60 秒（含连接与执行），超时会返回可重试的错误提示」。

---

## 4. 实施步骤

### 步骤 1：放宽采集超时并区分超时/取消报错

- **目标**：60s 预算生效；模型能从报错文本区分「超时（建议换轻配方重试）」与「取消」。
- **文件**：
  - 修改：`src/server/connectors.ts`
    - 319 行：`AbortSignal.timeout(25_000)` → `AbortSignal.timeout(60_000)`
    - 63-66 行（`readCommand` 内）：abort 回调按 `signal.reason?.name === 'TimeoutError'` 分流两种文案
- **产出**：两处改动 + 无孤儿代码。
- **技能**：无（纯 TS 小改）。
- **验证**：`pnpm exec tsx --test src/server/connectors.test.ts` 通过（既有用例不回归）。

### 步骤 2：远端守卫 exit 3 加 list_logs 引导

- **目标**：`not a regular file` 报错后，Agent 下一次动作收敛到 `host_read list_logs` 而非继续猜路径。
- **文件**：
  - 修改：`src/server/connectors.ts`
    - 231-241 行（`logFilePrelude`）：两分支的 `not a regular file: $f` stderr 换为带引导文案，公共提示提为模块级常量
- **产出**：守卫命令串包含引导文案；exit 3 语义不变。
- **技能**：无。
- **验证**：运行 `pnpm exec tsx --test src/server/connectors.test.ts`；再执行 `pnpm test` 全量不回归。

### 步骤 3：补充/更新单测断言

- **目标**：锁定新文案与 60s 常量，防回归。
- **文件**：
  - 修改：`src/server/connectors.test.ts`
- **产出**（具体新增断言，加在现有 `remote failures report the exit code and stderr` 测试之后的独立 test）：

```ts
test('log guard hints at list_logs when path is not a regular file', () => {
  const cmd = hostCommand(host, { operation: 'log_tail', argument: '/var/log/opsdemo/app.log' });
  assert.match(cmd, /not a regular file: '\$f'\. Use host_read list_logs/);
  // glob 分支同样覆盖
  const globCmd = hostCommand(host, { operation: 'log_tail', argument: '/var/log/app-2024.log' });
  assert.match(globCmd, /Use host_read list_logs to see configured log files/);
});
```

- **技能**：无。
- **验证**：`pnpm exec tsx --test src/server/connectors.test.ts` 新用例通过。

（注：超时区分逻辑是 `readCommand` 内部回调，无 SSH 服务器难以单测；靠步骤 4 的端到端冒烟覆盖，不在测试里 mock ssh2。）

### 步骤 4：README 文档同步

- **目标**：超时行为有文档。
- **文件**：
  - 修改：`README.md:46`（安全清单 SSH 条目）
- **产出**：补充「单次 SSH 采集整体预算 60 秒（含连接与执行），超时报错包含换用轻配方的建议；日志路径不是常规文件时，报错引导用 host_read list_logs 探测」。
- **技能**：无。
- **验证**：人工核对 `README.md:46` 行文与相邻条目风格一致。

### 步骤 5：全量回归 + 冒烟验证

- **目标**：确认无回归、两个报错在真实链路上消失。
- **文件**：无新改动（只运行）。
- **产出**：验证记录。
- **技能**：无。
- **验证**：
  1. `pnpm test` 全绿。
  2. `pnpm build`（tsc + vite）通过。
  3. 可选冒烟（有 test-environment 时）：`cd test-environment && docker compose up -d`，起服务后对 `opsdemo-ssh` 资源发一轮含 `tail_log /var/log/opsdemo/app.log` 的诊断，确认 60s 内完成、错误信息（若仍出现）包含引导文案。无 Docker 环境时跳过此步，说明即可。

### 步骤 6：提交

- **目标**：改动入库。
- **文件**：无。
- **产出**：单条提交，信息形如：

```
fix(ops): SSH 采集超时放宽至 60s 并区分超时/取消，日志守卫报错引导 list_logs
```

- **技能**：git-workflow。
- **验证**：`git log -1` / `git show --stat` 确认仅三个文件（connectors.ts、connectors.test.ts、README.md）。

---

## 5. 风险评估

| 风险 | 可能性 | 影响 | 应对 |
|------|--------|------|------|
| 60s 内单次采集仍不够（极慢主机 + 大日志 grep） | 低 | 单次采集失败，但报错自带换轻配方建议，Agent 可降级 | 报错文案已含降级引导；预算全开放前提下可再调 |
| `signal.reason` 兼容性（Node <20） | 低 | `reason` 为 undefined 走「取消」分支，文案退化为旧行为 | `package.json` engines 已要求 node ≥20；`?.` 已兜底 |
| 守卫文案变长导致命令串超长 | 低 | 无实质影响 | 提示语控制在一句内 |
| 新文案破坏既有正则断言 | 低 | 测试失败即发现 | 步骤 3 同步更新断言 |
| stderr 提示语被模型当作指令执行不当操作 | 低 | 无 | 提示只指向固定配方 `host_read list_logs`（白名单内），与现有 `connectors.ts:228` 引导语同模式 |

## 6. 预估工作量

| 步骤 | 工作量 |
|------|--------|
| 1 超时与报错分流 | 小 |
| 2 守卫文案 | 小 |
| 3 单测 | 小 |
| 4 README | 小 |
| 5 回归冒烟 | 小 |
| 6 提交 | 小 |
| **总计** | **小（一次提交的量级）** |

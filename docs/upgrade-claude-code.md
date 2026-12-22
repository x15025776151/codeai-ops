# 升级 Claude Code 引擎操作手册

`pnpm dev` / `pnpm start` 与单文件二进制（`pnpm build:binary`）所用的 Claude Code 引擎版本，均由
`package.json` 精确锁定的 `@anthropic-ai/claude-agent-sdk` 版本决定：对应的原生 CLI 二进制由
optionalDependencies 平台包（`@anthropic-ai/claude-agent-sdk-<platform>-<arch>`）提供，版本与 SDK 一致。

## 1. 查最新版

```bash
pnpm view @anthropic-ai/claude-agent-sdk version claudeCodeVersion
```

## 2. 升级 SDK

```bash
pnpm add @anthropic-ai/claude-agent-sdk@<上面查到的 version> --save-exact
```

- 不能加 `--omit=optional`，否则平台包不会安装，SDK 启动时直接报错。
- 确认 `pnpm-lock.yaml` 里 8 个平台包与 SDK 版本一致：

```bash
grep "claude-agent-sdk" pnpm-lock.yaml
```

## 3. 验证 node 模式（pnpm dev / pnpm start）

```bash
node -p "require('./node_modules/@anthropic-ai/claude-agent-sdk/package.json').claudeCodeVersion"
node -e "const {createRequire}=require('node:module');const r=createRequire(require('path').join(process.cwd(),'node_modules/@anthropic-ai/claude-agent-sdk/package.json'));const p=r.resolve('@anthropic-ai/claude-agent-sdk-'+process.platform+'-'+process.arch+'/claude');console.log(p);require('child_process').execFileSync(p,['--version'],{stdio:'inherit'})"
```

期望：解析出的路径位于 `.pnpm/@anthropic-ai+claude-agent-sdk-<platform>-<arch>@<新版本>/...`，
`--version` 输出与 `claudeCodeVersion` 匹配。node 模式下 SDK 每次直接走 `node_modules` 平台包，无需重启额外清理。

## 4. 重建并验证单文件二进制

```bash
pnpm build:binary
pnpm verify:binary
```

- 构建日志应打印 `embedded Claude Code <claudeCodeVersion> (SDK <version>)`。
- 旧数据目录无需手工清理：新版首次诊断时 `src/server/claudeRuntime.ts` 比对内嵌摘要
  （`sdk/claude.sha256`）与 `<dataDir>/runtime/claude.sha256`，不一致即覆盖 `runtime/claude`；
  旧版遗留的无 `.sha256` 标记的 `runtime/claude` 也会被重新释放。
- 如需强制重置，删除 `<dataDir>/runtime/claude` 与 `<dataDir>/runtime/claude.sha256` 即可。

注意：`scripts/build-binary.mjs` 只嵌入当前平台（`process.platform-arch`）的 CLI，
跨平台出包需在目标平台机器上执行 `pnpm build:binary`。

## 5. 回退

```bash
pnpm add @anthropic-ai/claude-agent-sdk@<旧版本> --save-exact
pnpm build:binary
```

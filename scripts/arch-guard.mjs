#!/usr/bin/env node
// 架构守卫：分层依赖、循环依赖、文件行数预算、运行时依赖白名单与死依赖检查。
// 规则表与依赖矩阵见 ARCHITECTURE.md；例外与预算见 scripts/arch-allowlist.json。
// 用法：node scripts/arch-guard.mjs [--quick] [--report]
import path from 'node:path';
import { readdir, readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = new Set(process.argv.slice(2));
const QUICK = args.has('--quick');
const REPORT = args.has('--report');

const DRIVERS = new Set(['ssh2', 'pg', 'mysql2', 'mysql2/promise', 'ioredis', 'kafkajs']);
const SERVER_ONLY_PKGS = new Set(['express', ...DRIVERS]);
const TOP_ORCHESTRATORS = ['src/server/store.ts', 'src/server/runEvents.ts', 'src/server/projectLock.ts', 'src/server/main.ts', 'src/server/kernel.ts', 'src/server/diagnosis.ts'];
const ASSEMBLY_ROOTS = new Set(['src/server/main.ts', 'src/server/kernel.ts']);

async function collectFiles(dir) {
  const out = [];
  const walk = async current => {
    for (const entry of await readdir(current, { withFileTypes: true })) {
      const abs = path.join(current, entry.name);
      if (entry.isDirectory()) await walk(abs);
      else if (/\.(ts|tsx)$/.test(entry.name)) out.push(path.relative(ROOT, abs).split(path.sep).join('/'));
    }
  };
  await walk(dir);
  return out.sort();
}

function parseImports(relFile, text) {
  const kind = relFile.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const source = ts.createSourceFile(relFile, text, ts.ScriptTarget.Latest, true, kind);
  const imports = [];
  const lineOf = node => source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
  const visit = node => {
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      imports.push({ specifier: node.moduleSpecifier.text, line: lineOf(node) });
    } else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword && node.arguments[0] && ts.isStringLiteral(node.arguments[0])) {
      imports.push({ specifier: node.arguments[0].text, line: lineOf(node) });
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return imports;
}

function resolveRelative(fromRel, specifier, fileSet) {
  const base = path.posix.normalize(path.posix.join(path.posix.dirname(fromRel), specifier));
  const candidates = [];
  if (base.endsWith('.js')) candidates.push(base.replace(/\.js$/, '.ts'), base.replace(/\.js$/, '.tsx'));
  candidates.push(base, `${base}.ts`, `${base}.tsx`, `${base}/index.ts`, `${base}/index.tsx`);
  return candidates.find(candidate => fileSet.has(candidate)) ?? null;
}

function rootPackageName(specifier) {
  if (specifier.startsWith('node:')) return specifier;
  if (specifier.startsWith('@')) return specifier.split('/').slice(0, 2).join('/');
  return specifier.split('/')[0];
}

const isIn = (file, prefix) => file.startsWith(prefix);
const isTestFile = file => /\.test\.tsx?$/.test(file);

function ruleViolations(relFile, imp, resolved) {
  const violations = [];
  const { specifier, line } = imp;
  const isExternal = !specifier.startsWith('.');
  const pkgName = isExternal ? (specifier.startsWith('node:') ? specifier.slice(5) : specifier) : '';
  const report = (rule, message) => violations.push({ file: relFile, line, rule, message });

  if (!isExternal && !resolved && !specifier.endsWith('.css') && !specifier.endsWith('.json')) {
    const target = path.posix.normalize(path.posix.join(path.posix.dirname(relFile), specifier));
    if (!isIn(target, 'src/')) report('R1', `禁止相对导入逃出 src/ 目录：${specifier}`);
  }

  if (isIn(relFile, 'src/shared/')) {
    if (!isExternal) {
      if (!isIn(resolved ?? '', 'src/shared/')) report('R1', `shared 只能依赖 shared 内部：${specifier}`);
    } else if (pkgName !== 'zod') report('R1', `shared 只允许第三方依赖 zod，发现 ${specifier}`);
  }
  if (isIn(relFile, 'src/client/')) {
    if (resolved && isIn(resolved, 'src/server/')) report('R2', `client 不得依赖 server：${specifier}`);
    if (!isTestFile(relFile) && isExternal) {
      if (specifier.startsWith('node:')) report('R2', `client 不得依赖 Node 内置模块：${specifier}`);
      if (SERVER_ONLY_PKGS.has(pkgName) || SERVER_ONLY_PKGS.has(rootPackageName(specifier))) report('R2', `client 不得依赖服务端包：${specifier}`);
    }
  }
  if (isIn(relFile, 'src/server/')) {
    if (resolved && isIn(resolved, 'src/client/')) report('R3', `server 不得依赖 client：${specifier}`);
    if (isIn(relFile, 'src/server/routes/') && relFile !== 'src/server/routes/deps.ts') {
      if (resolved && isIn(resolved, 'src/server/routes/') && resolved !== 'src/server/routes/deps.ts') report('R4', `routes 不得互相 import：${specifier}`);
      if (isExternal && DRIVERS.has(pkgName)) report('R5', `routes 不得直接 import 驱动库：${specifier}`);
      if (resolved && isIn(resolved, 'src/server/collectors/') && resolved !== 'src/server/collectors/index.ts') report('R6', `routes 只能经 collectors/index.ts 访问采集器：${specifier}`);
    }
    if (isIn(relFile, 'src/server/resourceKinds/')) {
      if (resolved && (isIn(resolved, 'src/server/routes/') || TOP_ORCHESTRATORS.includes(resolved))) report('R7', `resourceKinds 不得依赖 routes 或顶层编排模块：${specifier}`);
    }
    if (isIn(relFile, 'src/server/collectors/')) {
      if (resolved && (isIn(resolved, 'src/server/routes/') || TOP_ORCHESTRATORS.includes(resolved))) report('R8', `collectors 不得依赖 routes 或顶层编排模块：${specifier}`);
    }
    if (/^src\/server\/[^/]+\.ts$/.test(relFile) && !ASSEMBLY_ROOTS.has(relFile) && !isTestFile(relFile)) {
      if (resolved && isIn(resolved, 'src/server/routes/')) report('R9', `顶层服务模块不得依赖 routes：${specifier}`);
      if (resolved && isIn(resolved, 'src/server/collectors/') && resolved !== 'src/server/collectors/index.ts' && resolved !== 'src/server/collectors/connection.ts') {
        report('R9', `顶层服务模块只能经 collectors/index.ts 或 collectors/connection.ts 访问采集器：${specifier}`);
      }
    }
  }
  return violations;
}

function findCycles(graph) {
  const color = new Map();
  const stack = [];
  const cycles = [];
  const seen = new Set();
  const visit = node => {
    color.set(node, 1);
    stack.push(node);
    for (const next of graph.get(node) ?? []) {
      if (color.get(next) === 1) {
        const cycle = [...stack.slice(stack.indexOf(next)), next].join(' -> ');
        if (!seen.has(cycle)) { seen.add(cycle); cycles.push(cycle); }
      } else if (!color.get(next)) visit(next);
    }
    stack.pop();
    color.set(node, 2);
  };
  for (const node of graph.keys()) if (!color.get(node)) visit(node);
  return cycles;
}

function globToRegExp(pattern) {
  let source = '';
  for (let index = 0; index < pattern.length; index++) {
    const char = pattern[index];
    if (char === '*' && pattern[index + 1] === '*') { source += '.*'; index++; }
    else if (char === '*') source += '[^/]*';
    else source += char.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${source}$`);
}

async function main() {
  const allowlist = JSON.parse(await readFile(path.join(ROOT, 'scripts/arch-allowlist.json'), 'utf8'));
  const packageJson = JSON.parse(await readFile(path.join(ROOT, 'package.json'), 'utf8'));
  const files = await collectFiles(path.join(ROOT, 'src'));
  const fileSet = new Set(files);
  const violations = [];
  const contents = new Map();
  for (const file of files) contents.set(file, await readFile(path.join(ROOT, file), 'utf8'));

  // R13：例外表条目必须完整
  const exceptions = [];
  for (const [index, exception] of (allowlist.exceptions ?? []).entries()) {
    if (!exception || !exception.file || !exception.rule || !exception.reason) violations.push({ file: 'scripts/arch-allowlist.json', line: index + 1, rule: 'R13', message: '例外条目必须包含 file / rule / reason' });
    else exceptions.push(exception);
  }

  const graph = new Map();
  const importedPackages = new Set();
  for (const file of files) {
    const edges = [];
    for (const imp of parseImports(file, contents.get(file))) {
      const resolved = imp.specifier.startsWith('.') ? resolveRelative(file, imp.specifier, fileSet) : null;
      if (!imp.specifier.startsWith('.')) importedPackages.add(rootPackageName(imp.specifier));
      if (resolved) edges.push(resolved);
      violations.push(...ruleViolations(file, imp, resolved));
    }
    graph.set(file, [...new Set(edges)]);
  }

  // R10：循环依赖
  for (const cycle of findCycles(graph)) {
    const first = cycle.split(' -> ')[0];
    violations.push({ file: first, line: 1, rule: 'R10', message: `循环依赖：${cycle}` });
  }

  // R11：文件行数预算（测试文件不计入生产模块预算）
  const budgetEntries = Object.entries(allowlist.budgets ?? {}).map(([pattern, limit]) => ({ pattern, limit, regex: globToRegExp(pattern) }));
  const matchedBudget = new Map();
  for (const file of files) {
    if (isTestFile(file)) continue;
    const entry = budgetEntries.find(item => item.regex.test(file));
    if (!entry) continue;
    const lines = contents.get(file).split('\n').length;
    matchedBudget.set(file, { limit: entry.limit, lines, remaining: entry.limit - lines });
    if (lines > entry.limit) violations.push({ file, line: 1, rule: 'R11', message: `行数 ${lines} 超过预算 ${entry.limit}（${entry.pattern}）` });
  }

  // R12：运行时依赖白名单与死依赖检查
  const actualDeps = Object.keys(packageJson.dependencies ?? {}).sort();
  const allowedDeps = [...(allowlist.runtimeDeps ?? [])].sort();
  const added = actualDeps.filter(dep => !allowedDeps.includes(dep));
  const removed = allowedDeps.filter(dep => !actualDeps.includes(dep));
  if (added.length || removed.length) {
    violations.push({ file: 'package.json', line: 1, rule: 'R12', message: `dependencies 与 scripts/arch-allowlist.json runtimeDeps 不一致${added.length ? `，新增：${added.join(', ')}` : ''}${removed.length ? `，缺失：${removed.join(', ')}` : ''}` });
  }
  const unusedRuntimeDeps = actualDeps.filter(dep => !importedPackages.has(dep));
  if (unusedRuntimeDeps.length) {
    violations.push({ file: 'package.json', line: 1, rule: 'R12', message: `dependencies 中存在未被 src/ 导入的死依赖：${unusedRuntimeDeps.join(', ')}` });
  }

  const isExcepted = violation => exceptions.some(exception => exception.file === violation.file && (exception.rule === violation.rule || exception.rule === '*'));
  const errors = violations.filter(violation => !isExcepted(violation));
  const excepted = violations.filter(isExcepted);

  if (REPORT) {
    const sizing = [...matchedBudget.entries()].sort((a, b) => b[1].lines - a[1].lines);
    console.log('== 文件行数（预算内）Top 20 ==');
    for (const [file, info] of sizing.slice(0, 20)) console.log(`${String(info.lines).padStart(5)} / ${String(info.limit).padEnd(4)}  ${file} (余量 ${info.remaining})`);
    console.log('\n== TODO/FIXME/XXX/HACK ==');
    let markers = 0;
    for (const file of files) {
      const lines = contents.get(file).split('\n');
      lines.forEach((text, index) => {
        const match = /\b(TODO|FIXME|XXX|HACK)\b/.exec(text);
        if (match) { markers++; console.log(`${file}:${index + 1}  ${match[1]}`); }
      });
    }
    console.log(`合计 ${markers} 处`);
    console.log('\n== 运行时依赖 ==');
    console.log(`${actualDeps.length} 个：${actualDeps.join(', ')}`);
    console.log('\n== 例外 ==');
    console.log(exceptions.length ? exceptions.map(exception => `- ${exception.file} [${exception.rule}] ${exception.reason}`).join('\n') : '0 条');
    if (errors.length) {
      console.log('\n== 当前违规 ==');
      for (const violation of errors) console.log(`${violation.file}:${violation.line} [${violation.rule}] ${violation.message}`);
    }
    console.log(`\n共检查 ${files.length} 个文件`);
    process.exit(0);
  }

  if (excepted.length && !QUICK) {
    for (const violation of excepted) console.log(`[EXCEPTION] ${violation.file}:${violation.line} [${violation.rule}] ${violation.message}`);
  }
  if (errors.length) {
    for (const violation of errors) console.log(`${violation.file}:${violation.line} [${violation.rule}] ${violation.message}`);
    console.log(`\narch-guard: 失败（${errors.length} 项违规）`);
    process.exit(1);
  }
  if (!QUICK) console.log(`arch-guard: OK (${files.length} files)`);
}

await main();

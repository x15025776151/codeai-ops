#!/usr/bin/env node
/**
 * 评测回归建议：按改动文件输出受影响的 lab 场景与推荐命令。
 * 用法：
 *   node --import tsx scripts/eval-suggest.ts                 # 用 git diff 收集改动
 *   node --import tsx scripts/eval-suggest.ts --file <path>   # 指定文件（可重复）
 *   node --import tsx scripts/eval-suggest.ts --base <ref>    # 对比基线（默认 HEAD）
 *   node --import tsx scripts/eval-suggest.ts --hook          # CodeAI PostToolUse hook 模式（从 stdin 读 tool_input）
 */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { affectedByFiles, EVAL_TRIGGER_RULES, BASELINE_PATH } from '../src/server/evalTrigger.js';

type Options = { files: string[]; base: string; hook: boolean; json: boolean };

function parseArgs(argv: string[]): Options {
  const options: Options = { files: [], base: 'HEAD', hook: false, json: false };
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    if (arg === '--hook') options.hook = true;
    else if (arg === '--json') options.json = true;
    else if (arg === '--file') { const value = argv[++index]; if (!value) throw new Error('Missing value for --file'); options.files.push(value); }
    else if (arg === '--base') { const value = argv[++index]; if (!value) throw new Error('Missing value for --base'); options.base = value; }
    else if (arg === '--help' || arg === '-h') { process.stdout.write('Usage: eval-suggest.ts [--file <path>...] [--base <ref>] [--json] [--hook]\n'); process.exit(0); }
    else throw new Error(`Unknown option: ${arg}`);
  }
  return options;
}

function readStdin(): string {
  try { return readFileSync(0, 'utf8'); } catch { return ''; }
}

function gitFiles(base: string): string[] {
  const run = (args: string[]) => {
    try { return execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }); }
    catch { return ''; }
  };
  const changed = run(['diff', '--name-only', base]).split('\n').filter(Boolean);
  const untracked = run(['ls-files', '--others', '--exclude-standard']).split('\n').filter(Boolean);
  return [...changed, ...untracked];
}

function hookFiles(): string[] {
  try {
    const payload = JSON.parse(readStdin() || '{}') as { tool_input?: { file_path?: string; notebook_path?: string } };
    const file = payload.tool_input?.file_path ?? payload.tool_input?.notebook_path;
    return file ? [path.relative(process.cwd(), file)] : [];
  } catch { return []; }
}

function scenarioIds(): string[] {
  const raw = JSON.parse(readFileSync(path.resolve(process.cwd(), 'test-environment/app/scenarios.json'), 'utf8')) as Record<string, unknown>;
  return Object.keys(raw);
}

function main() {
  const options = parseArgs(process.argv.slice(2));
  const files = options.hook ? hookFiles() : options.files.length ? options.files : gitFiles(options.base);
  if (!files.length) return;
  const decision = affectedByFiles(files, scenarioIds(), EVAL_TRIGGER_RULES);
  if (options.hook) {
    if (!decision.recommended && !decision.commands.length) return;
    const text = decision.recommended
      ? `[eval] ${files.filter(Boolean).slice(0, 3).join(', ')} 命中评测触发规则：${decision.reasons.join('；')}。建议运行：${decision.commands.join(' ； ')}`
      : `[eval] ${files.filter(Boolean).slice(0, 3).join(', ')} 命中评分规则/夹具：${decision.reasons.join('；')}。建议运行：${decision.commands.join(' ； ')}`;
    process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: text } }));
    return;
  }
  if (options.json) { process.stdout.write(JSON.stringify(decision, null, 2)); return; }
  if (!decision.recommended && !decision.commands.length) { console.log('[eval] 未命中评测触发规则'); return; }
  console.log('[eval] 改动命中诊断质量规则：');
  for (const reason of decision.reasons) console.log(`  - ${reason}`);
  if (decision.recommended) console.log(`[eval] 推荐场景（${decision.scenarios.length}）：${decision.scenarios.join(', ')}`);
  console.log('推荐运行：');
  for (const command of decision.commands) console.log(`  ${command}`);
  if (decision.recommended) console.log(`（基线文件：${BASELINE_PATH}，首次可用 --save-baseline 生成）`);
}

try { main(); } catch (error) {
  // hook 场景绝不阻塞编辑；普通模式把错误打到 stderr
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(0);
}

import { logEntryMatches, logStaticRoot, shellQuote } from './collectors/ssh.js';

export const EXEC_OUTPUT_LIMIT = 32 * 1024;
export const LIST_MARKER = '__OPS_FILES__';
export const LIST_LIMIT = 50;
const CONCRETE_LOG_PATH = /^\/[A-Za-z0-9_./-]+$/;
const SAFE_GLOB_ENTRY = /^\/[A-Za-z0-9_./*?-]+$/;
const GLOB = /[*?]/;

export type ContainerLogTarget = { entry: string; listing: boolean; scriptPath: string };

export type ContainerLogResult =
  | { kind: 'log'; text: string; truncated: boolean }
  | { kind: 'files'; files: string[] };

/** 校验容器内日志路径：命中白名单的具体文件/目录；带 * / ? 的路径归约到其目录层级并列举该目录。 */
export function resolveContainerLogPath(allowedEntries: readonly string[], candidate: string): ContainerLogTarget {
  const normalized = candidate.replace(/\/+$/, '');
  if (!normalized || !normalized.startsWith('/') || candidate.split('/').includes('..')) {
    throw new Error(`Invalid container log path: ${candidate}`);
  }
  if (GLOB.test(normalized)) {
    const root = logStaticRoot(normalized);
    const rootEntry = allowedEntries.find(item => logEntryMatches(item, root) || logStaticRoot(item) === root);
    if (rootEntry) return { entry: rootEntry, listing: false, scriptPath: root };
    throw new Error(`Log path not allowed. Configured container log entries: ${allowedEntries.join(', ') || '(none)'}. Pass a concrete log file path, or a configured directory path to list its files`);
  }
  if (!CONCRETE_LOG_PATH.test(normalized)) throw new Error(`Invalid container log path: ${candidate}`);
  const direct = allowedEntries.find(item => logEntryMatches(item, normalized));
  if (direct) return { entry: direct, listing: false, scriptPath: normalized };
  const rootEntry = allowedEntries.find(item => logStaticRoot(item) === normalized);
  if (rootEntry) return { entry: rootEntry, listing: GLOB.test(rootEntry), scriptPath: normalized };
  throw new Error(`Log path not allowed. Configured container log entries: ${allowedEntries.join(', ') || '(none)'}. Pass a concrete log file path, or a configured directory path to list its files`);
}

/** grep 关键字只能是单段普通文本：非空、不超过 200 字符、不含控制字符（经 argv 传入，不做 shell 拼接）。 */
export function validateGrepPattern(raw: string): string {
  const pattern = raw.trim();
  if (!pattern) throw new Error('grep pattern is required');
  if (pattern.length > 200) throw new Error('grep pattern is too long (max 200 characters)');
  if (/[\x00-\x1f\x7f]/.test(pattern)) throw new Error('grep pattern contains control characters');
  return pattern;
}

/** 服务端生成的固定只读脚本：路径只经 $1 传入、grep 关键字只经 $2 传入；目录则列举文件（带 __OPS_FILES__ 标记），文件则 tail 或 grep。 */
export function containerLogScript(entry: string, listing: boolean, mode: 'tail' | 'grep' = 'tail') {
  const root = logStaticRoot(entry);
  const guard = root === '/'
    ? 'case "$r" in /*) ;; *) echo "log path outside configured root /" >&2; exit 4;; esac'
    : `case "$r" in ${shellQuote(root)}|${shellQuote(root)}/*) ;; *) echo "log path outside configured root ${root}" >&2; exit 4;; esac`;
  if (listing) {
    if (!SAFE_GLOB_ENTRY.test(entry) || !GLOB.test(entry)) throw new Error(`Invalid container log glob: ${entry}`);
    return `p="$1"; r=$(readlink -f -- "$p" 2>/dev/null || printf '%s' "$p"); ${guard}; [ -d "$r" ] || { echo "not a directory: $p. Call filelogs with the directory path ${root} to list existing files" >&2; exit 3; }; printf '${LIST_MARKER}\\n'; for f in ${entry}; do [ -f "$f" ] && printf '%s\\n' "$f"; done | sort -u | head -n ${LIST_LIMIT} | cut -c 1-400`;
  }
  const read = mode === 'grep'
    ? 'LC_ALL=C grep -F -n -i -m 50 -- "$2" "$r"; c=$?; [ "$c" -le 1 ] || exit "$c"'
    : 'tail -n 200 -- "$r" | tail -c 32768';
  return `p="$1"; r=$(readlink -f -- "$p" 2>/dev/null || printf '%s' "$p"); ${guard}; if [ -d "$r" ]; then printf '${LIST_MARKER}\\n'; find "$r" -maxdepth 1 -type f -print 2>/dev/null | sort -u | head -n ${LIST_LIMIT} | cut -c 1-400; exit 0; fi; [ -f "$r" ] || { echo "not a regular file: $p. Call filelogs with the directory path ${root} to list existing files" >&2; exit 3; }; ${read}`;
}

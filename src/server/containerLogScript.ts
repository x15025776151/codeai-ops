import { randomBytes } from 'node:crypto';
import {
  buildCompressedReadScript,
  detectLogFormat,
  isArchiveFormat,
  type LogFormat,
} from './logArchive.js';
import {
  CONCRETE_LOG_PATH,
  SAFE_GLOB_ENTRY,
  isGlobPattern,
  logEntryMatches,
  logStaticRoot,
  parseLogTarget,
  resolvePathSnippet,
  rootContainmentGuard,
  shellQuote,
} from './logGuard.js';

export const EXEC_OUTPUT_LIMIT = 32 * 1024;
export const LIST_MARKER = '__OPS_FILES__';
export const LIST_LIMIT = 50;

export const createListMarker = () => `__OPS_FILES_${randomBytes(8).toString('hex')}__`;
export const createArchiveMarker = () => `__OPS_ARCHIVE_${randomBytes(8).toString('hex')}__`;

export type ContainerLogTarget = {
  entry: string;
  listing: boolean;
  scriptPath: string;
  format: LogFormat;
  member?: string;
};

export type ContainerLogResult =
  | { kind: 'log'; text: string; truncated: boolean }
  | { kind: 'files'; files: string[]; source?: 'directory' | 'archive' };

/** 校验容器内日志路径：命中白名单的具体文件/目录或 `<归档>::<成员>`；带 * / ? 的路径归约到其目录层级并列举该目录。 */
export function resolveContainerLogPath(allowedEntries: readonly string[], candidate: string): ContainerLogTarget {
  const { filePath, member } = parseLogTarget(candidate);
  const normalized = filePath.replace(/\/+$/, '');
  if (!normalized || !normalized.startsWith('/') || filePath.split('/').includes('..')) {
    throw new Error(`Invalid container log path: ${candidate}`);
  }
  if (member !== undefined) {
    if (!CONCRETE_LOG_PATH.test(normalized)) throw new Error(`Invalid container log path: ${candidate}`);
    const format = detectLogFormat(normalized);
    if (!isArchiveFormat(format)) {
      throw new Error(`Archive member syntax "::" is only supported for archive files (.zip, .tar.gz, .tgz, .tar.bz2, .tar.xz): ${candidate}`);
    }
    const direct = allowedEntries.find(item => logEntryMatches(item, normalized));
    if (direct) return { entry: direct, listing: false, scriptPath: normalized, format, member };
    throw new Error(`Log path not allowed. Configured container log entries: ${allowedEntries.join(', ') || '(none)'}. Pass a concrete log file path, or a configured directory path to list its files`);
  }
  if (isGlobPattern(normalized)) {
    const root = logStaticRoot(normalized);
    const rootEntry = allowedEntries.find(item => logEntryMatches(item, root) || logStaticRoot(item) === root);
    if (rootEntry) return { entry: rootEntry, listing: false, scriptPath: root, format: 'plain' };
    throw new Error(`Log path not allowed. Configured container log entries: ${allowedEntries.join(', ') || '(none)'}. Pass a concrete log file path, or a configured directory path to list its files`);
  }
  if (!CONCRETE_LOG_PATH.test(normalized)) throw new Error(`Invalid container log path: ${candidate}`);
  const direct = allowedEntries.find(item => logEntryMatches(item, normalized));
  if (direct) return { entry: direct, listing: false, scriptPath: normalized, format: detectLogFormat(normalized) };
  const rootEntry = allowedEntries.find(item => logStaticRoot(item) === normalized);
  if (rootEntry) return { entry: rootEntry, listing: isGlobPattern(rootEntry), scriptPath: normalized, format: 'plain' };
  throw new Error(`Log path not allowed. Configured container log entries: ${allowedEntries.join(', ') || '(none)'}. Pass a concrete log file path, or a configured directory path to list its files`);
}

export function parseContainerListOutput(
  stdout: string,
  listMarker: string,
  archiveMarker?: string,
): { files: string[]; source: 'directory' | 'archive' } | undefined {
  if (archiveMarker && (stdout.startsWith(`${archiveMarker}\n`) || stdout.trim() === archiveMarker)) {
    const files = stdout.slice(stdout.indexOf(archiveMarker) + archiveMarker.length).split('\n').map(line => line.trim()).filter(Boolean);
    return { files, source: 'archive' };
  }
  if (stdout.startsWith(`${listMarker}\n`) || stdout.trim() === listMarker) {
    const files = stdout.slice(stdout.indexOf(listMarker) + listMarker.length).split('\n').map(line => line.trim()).filter(Boolean);
    return { files, source: 'directory' };
  }
  return undefined;
}

/** grep 关键字只能是单段普通文本：非空、不超过 200 字符、不含控制字符（经 argv 传入，不做 shell 拼接）。 */
export function validateGrepPattern(raw: string): string {
  const pattern = raw.trim();
  if (!pattern) throw new Error('grep pattern is required');
  if (pattern.length > 200) throw new Error('grep pattern is too long (max 200 characters)');
  if (/[\x00-\x1f\x7f]/.test(pattern)) throw new Error('grep pattern contains control characters');
  return pattern;
}

export type ContainerArchiveScriptOptions = {
  format?: LogFormat;
  hasMember?: boolean;
  archiveMarker?: string;
};

/** 服务端生成的固定只读脚本：路径只经 $1 传入、grep 关键字经 $2、可选归档成员经 $2(tail)/$3(grep)；目录/多文件归档列举文件，单文件则 tail 或 grep。 */
export function containerLogScript(
  entry: string,
  listing: boolean,
  mode: 'tail' | 'grep' = 'tail',
  listMarker = LIST_MARKER,
  archive?: ContainerArchiveScriptOptions,
) {
  const root = logStaticRoot(entry);
  const guard = rootContainmentGuard(root);
  const notDirMsg = shellQuote(`not a directory: $p. Call filelogs with the directory path ${root} to list existing files`);
  const notFileMsg = shellQuote(`not a regular file: $p. Call filelogs with the directory path ${root} to list existing files`);
  const quotedMarker = shellQuote(listMarker);
  if (listing) {
    if (!SAFE_GLOB_ENTRY.test(entry) || !isGlobPattern(entry)) throw new Error(`Invalid container log glob: ${entry}`);
    return `p="$1"; ${resolvePathSnippet('p')}; ${guard}; [ -d "$r" ] || { printf '%s\\n' ${notDirMsg} >&2; exit 3; }; printf '%s\\n' ${quotedMarker}; for f in ${entry}; do [ -f "$f" ] && printf '%s\\n' "$f"; done | sort -u | head -n ${LIST_LIMIT} | cut -c 1-400`;
  }
  const format = archive?.format ?? 'plain';
  if (format !== 'plain') {
    const memberExpr = archive?.hasMember ? (mode === 'grep' ? '"$3"' : '"$2"') : undefined;
    const readCompressed = buildCompressedReadScript({
      format,
      mode,
      tailBytes: EXEC_OUTPUT_LIMIT,
      tailLines: 200,
      ...(mode === 'grep' ? { grepPatternExpr: '"$2"' } : {}),
      ...(memberExpr ? { memberExpr } : {}),
      displayVar: 'p',
      listLimit: LIST_LIMIT,
      listHeader: archive?.archiveMarker ?? listMarker,
    });
    return `p="$1"; ${resolvePathSnippet('p')}; ${guard}; [ -f "$r" ] || { printf '%s\\n' ${notFileMsg} >&2; exit 3; }; ${readCompressed}`;
  }
  const read = mode === 'grep'
    ? 'LC_ALL=C grep -F -n -i -m 50 -- "$2" "$r"; c=$?; [ "$c" -le 1 ] || exit "$c"'
    : 'tail -n 200 -- "$r" | tail -c 32768';
  return `p="$1"; ${resolvePathSnippet('p')}; ${guard}; if [ -d "$r" ]; then printf '%s\\n' ${quotedMarker}; find "$r" -maxdepth 1 -type f -print 2>/dev/null | sort -u | head -n ${LIST_LIMIT} | cut -c 1-400; exit 0; fi; [ -f "$r" ] || { printf '%s\\n' ${notFileMsg} >&2; exit 3; }; ${read}`;
}

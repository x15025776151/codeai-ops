const GLOB = /[*?]/;
export const CONCRETE_LOG_PATH = /^\/[A-Za-z0-9_./-]+$/;
export const SAFE_GLOB_ENTRY = /^\/[A-Za-z0-9_./*?-]+$/;

export function shellQuote(value: string) {
  if (/[\x00-\x1f'\\]/.test(value)) throw new Error('Invalid argument characters');
  return `'${value}'`;
}

export function globToRegExp(pattern: string) {
  let source = '^';
  for (const char of pattern) {
    if (char === '*') source += '[^/]*';
    else if (char === '?') source += '[^/]';
    else source += char.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`${source}$`);
}

export function isGlobPattern(entry: string) {
  return GLOB.test(entry);
}

/** 白名单条目匹配：glob 按 `*`/`?` 转正则（不跨目录），非 glob 支持精确路径或目录前缀。 */
export function logEntryMatches(entry: string, candidate: string) {
  if (GLOB.test(entry)) return globToRegExp(entry).test(candidate);
  return candidate === entry || candidate.startsWith(entry.endsWith('/') ? entry : `${entry}/`);
}

export function logStaticRoot(entry: string) {
  if (!GLOB.test(entry)) return entry.replace(/\/+$/, '') || '/';
  const index = entry.search(GLOB);
  const slash = entry.lastIndexOf('/', index);
  return entry.slice(0, slash) || '/';
}

/**
 * 在远端 /bin/sh 中解析符号链接真实路径（fail-closed）：
 * 优先使用 `readlink -f`，不可用时退化为 POSIX `cd -P`（目录直接 `pwd -P`，文件取其父目录真实路径拼接基名）；
 * 若目标不存在或无法解析则以 exit 3 退出，不回退到未解析的原路径。
 */
export function resolvePathSnippet(sourceVar: string, targetVar = 'r'): string {
  return `${targetVar}=$(readlink -f -- "$${sourceVar}" 2>/dev/null || { if [ -d "$${sourceVar}" ]; then (cd -P -- "$${sourceVar}" 2>/dev/null && pwd -P); elif [ -e "$${sourceVar}" ]; then _d=$(dirname -- "$${sourceVar}"); _b=$(basename -- "$${sourceVar}"); _rd=$(cd -P -- "$_d" 2>/dev/null && pwd -P) && printf '%s/%s' "$_rd" "$_b"; fi; }); [ -n "$${targetVar}" ] || { echo "cannot resolve log path: $${sourceVar}" >&2; exit 3; }`;
}

/** 校验解析后的真实路径未逃出配置的白名单静态根目录；避免在双引号内直接插值 root。 */
export function rootContainmentGuard(root: string, targetVar = 'r'): string {
  const errorMsg = shellQuote(`log path outside configured root ${root}`);
  if (root === '/') {
    return `case "$${targetVar}" in /*) ;; *) echo ${errorMsg} >&2; exit 4;; esac`;
  }
  const quotedRoot = shellQuote(root);
  return `case "$${targetVar}" in ${quotedRoot}|${quotedRoot}/*) ;; *) echo ${errorMsg} >&2; exit 4;; esac`;
}

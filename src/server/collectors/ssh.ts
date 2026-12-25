import { HOST_READ_RECIPES, type ToolInput } from '../../shared/contracts.js';
import { openSsh, readCommand, SSH_COLLECTION_TIMEOUT_MS, type Host } from './connection.js';
import type { Collector } from './types.js';

const GLOB = /[*?]/;
const PATH_LIKE = /^(?:\/|~\/|\.\.?\/)/;
const UNIT_NAME = /^[A-Za-z0-9][A-Za-z0-9_.@:-]{0,199}$/;
const CONTAINER_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;
const CONCRETE_LOG_PATH = /^\/[A-Za-z0-9_./-]+$/;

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
function requireUnit(value: string) {
  if (!UNIT_NAME.test(value)) throw new Error(`Invalid systemd unit: ${value}`);
  return value;
}
function requireContainer(value: string) {
  if (!CONTAINER_NAME.test(value)) throw new Error(`Invalid container name: ${value}`);
  return value;
}
function requireLogEntry(host: Host, candidate: string) {
  if (!candidate.startsWith('/') || !CONCRETE_LOG_PATH.test(candidate) || candidate.split('/').includes('..')) throw new Error(`Invalid log path: ${candidate}`);
  const entry = host.logs.find(entry => logEntryMatches(entry, candidate));
  if (!entry) throw new Error(`Log path not allowed. Configured log entries: ${host.logs.join(', ') || '(none)'}. Use host_read list_logs to discover files.`);
  return entry;
}
const LOG_NOT_REGULAR_FILE_HINT = '. Use host_read list_logs to see configured log files that exist, then retry with a concrete existing file path';
const LOG_DIR_LISTING_HINT = 'directory listing; retry log_tail with a concrete file path from this list (or host_read list_logs for all configured entries):';
function logFilePrelude(entry: string, candidate: string, mode: 'tail' | 'grep' = 'grep') {
  const file = shellQuote(candidate);
  const missing = `[ -f "$r" ] || { echo "not a regular file: $f${LOG_NOT_REGULAR_FILE_HINT}" >&2; exit 3; }; `;
  const listing = mode === 'tail'
    ? `if [ -d "$r" ]; then echo ${shellQuote(LOG_DIR_LISTING_HINT)}; find "$r" -maxdepth 1 -type f -print 2>/dev/null | sort -u | head -n 80 | cut -c 1-400; exit 0; fi; `
    : '';
  if (!GLOB.test(entry) && entry === candidate) {
    return `f=${file}; r="$f"; ${listing}${missing}`;
  }
  const root = logStaticRoot(entry);
  const guard = root === '/'
    ? 'case "$r" in /*) ;; *) echo "log path outside configured root /" >&2; exit 4;; esac'
    : `case "$r" in ${shellQuote(root)}|${shellQuote(root)}/*) ;; *) echo "log path outside configured root ${root}" >&2; exit 4;; esac`;
  return `f=${file}; r=$(readlink -f -- "$f" 2>/dev/null || printf '%s' "$f"); ${guard}; ${listing}${missing}`;
}
function tailCommand(entry: string, candidate: string) {
  return `${logFilePrelude(entry, candidate, 'tail')}tail -c 8192 -- "$r"`;
}
function grepCommand(entry: string, candidate: string, pattern: string) {
  return `${logFilePrelude(entry, candidate)}LC_ALL=C grep -F -n -i -m 50 -- ${shellQuote(pattern)} "$r"; c=$?; [ "$c" -le 1 ] || exit "$c"`;
}
function listLogsCommand(host: Host) {
  if (!host.logs.length) return "echo 'No log entries configured' >&2; exit 3";
  const parts = host.logs.map(entry => {
    if (GLOB.test(entry)) {
      if (!/^\/[A-Za-z0-9_./*?-]+$/.test(entry)) throw new Error(`Invalid log glob: ${entry}`);
      return `for f in ${entry}; do [ -f "$f" ] && printf '%s\\n' "$f"; done`;
    }
    const quoted = shellQuote(entry);
    return `if [ -d ${quoted} ]; then find ${quoted} -maxdepth 1 -type f -print 2>/dev/null; elif [ -f ${quoted} ]; then printf '%s\\n' ${quoted}; fi`;
  });
  return `{ ${parts.join('; ')}; } 2>/dev/null | sort -u | head -n 80`;
}
function httpProbe(target: string) {
  const match = /^(\d{1,5})(\/[A-Za-z0-9_./?=&%-]*)?$/.exec(target);
  if (!match) throw new Error('http_probe expects <port>[/path]');
  const port = Number(match[1]);
  if (port < 1 || port > 65535) throw new Error(`Invalid port: ${match[1]}`);
  const path = match[2] ?? '/';
  if (path.split('/').includes('..')) throw new Error('http_probe path must not contain ..');
  return `curl -sS -m 5 -i -- ${shellQuote(`http://127.0.0.1:${port}${path}`)}`;
}
function hostReadCommand(host: Host, argument: string) {
  const tokens = argument.trim().split(/\s+/).filter(Boolean);
  if (!tokens.length) throw new Error(`host_read requires a recipe. Recipes: ${HOST_READ_RECIPES.join(', ')}`);
  const [recipe, ...rest] = tokens;
  const target = rest.join(' ');
  const noTarget = () => { if (target) throw new Error(`host_read ${recipe} takes no target`); };
  switch (recipe) {
    case 'processes': noTarget(); return 'LC_ALL=C; export LC_ALL; ps -eo pid,ppid,user,comm,args,pcpu,pmem --sort=-pcpu 2>/dev/null | head -n 40';
    case 'sockets': noTarget(); return 'LC_ALL=C ss -lntup 2>/dev/null || LC_ALL=C netstat -lntup 2>/dev/null';
    case 'disk': noTarget(); return 'df -hP; echo; df -iP';
    case 'memory': noTarget(); return 'free -m; echo; head -n 30 /proc/meminfo';
    case 'load': noTarget(); return 'uptime; cat /proc/loadavg';
    case 'sysinfo': noTarget(); return 'uname -a; date -Is; hostname; nproc';
    case 'systemd_status': return `systemctl status --no-pager -l ${shellQuote(requireUnit(target))}`;
    case 'journal': return `journalctl --no-pager -n 80 --since '2 hours ago' -u ${shellQuote(requireUnit(target))}`;
    case 'docker_ps': noTarget(); return 'docker ps --no-trunc';
    case 'docker_stats': noTarget(); return 'docker stats --no-stream';
    case 'docker_logs': return `docker logs --tail 80 --timestamps ${shellQuote(requireContainer(target))}`;
    case 'http_probe': return httpProbe(target);
    case 'list_logs': noTarget(); return listLogsCommand(host);
    case 'tail_log': return tailCommand(requireLogEntry(host, target), target);
    case 'grep_log': {
      const [file, ...patternParts] = rest;
      const pattern = patternParts.join(' ');
      if (!file || !pattern) throw new Error('grep_log expects "<path> <pattern>"');
      return grepCommand(requireLogEntry(host, file), file, pattern);
    }
    case 'journal_grep': {
      const [unit, ...patternParts] = rest;
      const pattern = patternParts.join(' ');
      if (!unit || !pattern) throw new Error('journal_grep expects "<unit> <pattern>"');
      return `journalctl --no-pager -r -n 2000 --since '2 hours ago' -u ${shellQuote(requireUnit(unit))} | LC_ALL=C grep -F -n -i -m 50 -- ${shellQuote(pattern)}; c=$?; [ "$c" -le 1 ] || exit "$c"`;
    }
    case 'docker_grep_logs': {
      const [container, ...patternParts] = rest;
      const pattern = patternParts.join(' ');
      if (!container || !pattern) throw new Error('docker_grep_logs expects "<container> <pattern>"');
      return `docker logs --tail 2000 --timestamps ${shellQuote(requireContainer(container))} 2>&1 | LC_ALL=C grep -F -i -- ${shellQuote(pattern)} | tail -n 50`;
    }
    case 'npu_smi': noTarget(); return "command -v npu-smi >/dev/null 2>&1 || { echo 'npu-smi not found on this host' >&2; exit 127; }; npu-smi info 2>&1 | head -n 200";
    default:
      if (PATH_LIKE.test(recipe)) {
        throw new Error(`host_read takes a recipe name, not a path: "${recipe}". To list existing log files use host_read list_logs; to read a configured log file use log_tail <path>; to inspect the host use host_status. Recipes: ${HOST_READ_RECIPES.join(', ')}`);
      }
      throw new Error(`Unknown host_read recipe "${recipe}". Recipes: ${HOST_READ_RECIPES.join(', ')}`);
  }
}
export function hostCommand(host: Host, input: ToolInput) {
  switch (input.operation) {
    case 'host_status': return "LC_ALL=C; export LC_ALL; uptime; free -m; df -hP; df -hP /var/tmp/opsdemo 2>/dev/null || true; if [ -r /proc/loadavg ]; then awk '{print \"loadavg=\"$0}' /proc/loadavg; fi; ps -eo pid,ppid,comm,args,pcpu,pmem --sort=-pcpu 2>/dev/null | head -n 24 || true; for f in /sys/fs/cgroup/cpu.stat /sys/fs/cgroup/cpu.max /sys/fs/cgroup/memory.current /sys/fs/cgroup/memory.max; do if [ -r \"$f\" ]; then printf '\\n--- %s ---\\n' \"$f\"; cat \"$f\"; fi; done; if [ -e /var/tmp/opsdemo/opsdemo-fill ]; then stat -c 'file=%n size=%s bytes' /var/tmp/opsdemo/opsdemo-fill 2>/dev/null || ls -l /var/tmp/opsdemo/opsdemo-fill; du -h /var/tmp/opsdemo/opsdemo-fill; fi";
    case 'log_tail': return tailCommand(requireLogEntry(host, input.argument ?? ''), input.argument ?? '');
    case 'journal_tail': {
      const unit = host.units.find(entry => entry === input.argument);
      if (!unit) throw new Error(`Systemd unit not configured. Configured units: ${host.units.join(', ') || '(none)'}`);
      return `journalctl --no-pager -n 60 --since '2 hours ago' -u ${shellQuote(unit)}`;
    }
    case 'host_read': return hostReadCommand(host, input.argument ?? '');
    default: throw new Error(`Operation ${input.operation} is not supported on SSH hosts`);
  }
}

export const sshCollector: Collector = {
  id: 'ssh',
  operations: ['host_status', 'log_tail', 'journal_tail', 'host_read'],
  supports: resource => resource.kind === 'ssh' || (resource.kind === 'docker' && Boolean(resource.ssh)),
  describe: () => 'On SSH hosts use host_read recipes for read-only inspection; log_tail only accepts concrete paths covered by configured log entries (use host_read list_logs to discover files). Use host_read grep_log <path> <pattern> to search a configured log file (literal, case-insensitive, max 50 matches), journal_grep <unit> <pattern> to search recent systemd journal lines, and docker_grep_logs <container> <pattern> to search recent container stdout/stderr lines. On an Ascend NPU host, host_read npu_smi reports NPU health, temperature, HBM usage and processes. A Docker resource with sshConfigured=true is the same machine as that SSH host: host_status and host_read on its resourceId inspect the Docker host itself (OS, memory, OOM killer, processes), while docker_read inspects its containers.',
  describeTool: () => `host_status (resourceId=<SSH resource id from inventory>); host_read (resourceId=<SSH resource id from inventory>, argument="<recipe> [target]"); log_tail (resourceId=<SSH resource id from inventory>, argument=concrete path covered by a configured log entry); journal_tail (resourceId=<SSH resource id from inventory>, argument=configured systemd unit). host_read recipes: ${HOST_READ_RECIPES.join(', ')}. systemd_status/journal take a unit, docker_logs takes a container name, http_probe takes port[/path], tail_log takes a concrete log path, grep_log takes "<path> <literal pattern>", journal_grep takes "<unit> <literal pattern>", docker_grep_logs takes "<container> <literal pattern>", npu_smi takes no argument. grep recipes are literal, case-insensitive and return at most 50 matching lines. Configured log entries may be exact files, directories, or globs using * and ?; call host_read list_logs to discover concrete files. argument is plain tokens: no quotes, pipes, redirection, or writes; host_read argument starts with a recipe name and is never a file path. A failed collection returns the real exit code and stderr; correct the argument and retry.`,
  async collect(project, input, secrets, parent) {
    const resource = project.resources.find(entry => entry.id === input.resourceId);
    const host = !resource ? undefined : resource.kind === 'ssh' ? resource : resource.kind === 'docker' && resource.ssh
      ? { id: resource.id, kind: 'ssh' as const, name: resource.name, environment: resource.environment, host: resource.ssh.host, port: resource.ssh.port, username: resource.ssh.username, fingerprint: resource.ssh.fingerprint, logs: [], units: [] }
      : undefined;
    if (!resource || !host) throw new Error('Resource does not belong to this project');
    const command = hostCommand(host, input);
    const signal = AbortSignal.any([parent, AbortSignal.timeout(SSH_COLLECTION_TIMEOUT_MS)]);
    const ssh = await openSsh(host, await secrets.get(resource.id), signal);
    try { return await readCommand(ssh, command, signal); }
    finally { ssh.destroy(); }
  },
};

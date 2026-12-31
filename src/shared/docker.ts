export const DOCKER_READ_ACTIONS = [
  { name: 'containers', args: '', summary: 'container list in the configured scope: name, image, state, status, health, ports; abnormal first' },
  { name: 'container', args: '<container>', summary: 'container detail: state, health, restart count, OOMKilled, exit code, limits, restart policy' },
  { name: 'logs', args: '<container> [lines]', summary: 'container stdout/stderr tail (default 200, max 500 lines, timestamps)' },
  { name: 'stats', args: '<container>', summary: 'one-shot CPU / memory / network / block IO / PIDs snapshot' },
  { name: 'top', args: '<container>', summary: 'processes running inside the container (up to 50 rows)' },
  { name: 'events', args: '[window]', summary: 'recent container events within a window such as 30m or 1h (default 1h, max 24h), newest 80' },
  { name: 'images', args: '', summary: 'local images: repository tags, id, size, created (up to 100)' },
  { name: 'filelogs', args: '<container> <path>', summary: 'read a log file inside a container via constrained exec (literal read-only command; path or <archive>::<member> must match the configured logFiles allowlist; supports compressed logs .gz/.zip/.tar.gz/.tgz/.bz2/.xz; directories and multi-file archives list entries first)' },
  { name: 'grepfilelogs', args: '<container> <path> <pattern...>', summary: 'grep a log file inside a container via constrained exec (literal, case-insensitive, max 50 matches; supports compressed logs .gz/.zip/.tar.gz/.tgz/.bz2/.xz; directories and multi-file archives list entries first; path or <archive>::<member> must match the configured logFiles allowlist)' },
  { name: 'greplogs', args: '<container> <pattern...>', summary: 'fetch up to 5000 recent stdout/stderr log lines and return the last 50 lines containing the literal pattern (case-insensitive)' },
] as const satisfies readonly { readonly name: string; readonly args: string; readonly summary: string }[];

export type DockerReadActionName = typeof DOCKER_READ_ACTIONS[number]['name'];

export function dockerReadActionNames(): string[] {
  return DOCKER_READ_ACTIONS.map(action => action.name);
}

export function describeDockerReadActions(): string {
  return DOCKER_READ_ACTIONS.map(action => action.args ? `${action.name} ${action.args}` : action.name).join('; ');
}

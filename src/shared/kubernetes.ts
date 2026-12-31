export const K8S_API_TYPES = ['dashboard', 'apiserver'] as const;
export type K8sApiType = typeof K8S_API_TYPES[number];

export type K8sReadAction = { readonly name: string; readonly args: string; readonly summary: string };

/** Kubernetes 只读动作白名单：服务端按此映射固定后端路径，不接受任意路径或查询参数。 */
export const K8S_READ_ACTIONS = [
  { name: 'namespaces', args: '', summary: 'list cluster namespaces (use to locate the app namespace)' },
  { name: 'pods', args: '', summary: 'pod list in the configured namespace: phase, readiness, restarts, last termination reason, node, images' },
  { name: 'pod', args: '<pod>', summary: 'pod detail: conditions, container statuses, resources, labels' },
  { name: 'events', args: '[pod]', summary: 'recent namespace events (or one pod): warnings first' },
  { name: 'logs', args: '<pod> [container] [previous]', summary: 'pod logs, last 200 lines, tail-truncated' },
  { name: 'deployments', args: '', summary: 'deployments: desired/ready/available replicas, images, conditions' },
  { name: 'nodes', args: '', summary: 'node readiness, pressure conditions, taints, capacity' },
  { name: 'metrics', args: '[pod]', summary: 'pod CPU/memory usage from metrics-server' },
  { name: 'filelogs', args: '<pod> <container> <path>', summary: 'read a log file inside a pod container via constrained exec (kube-apiserver connection only; path or <archive>::<member> must match the configured logFiles allowlist; supports compressed logs .gz/.zip/.tar.gz/.tgz/.bz2/.xz; directories and multi-file archives list entries first)' },
  { name: 'grepfilelogs', args: '<pod> <container> <path> <pattern...>', summary: 'grep a log file inside a pod container via constrained exec (literal, case-insensitive, max 50 matches; supports compressed logs .gz/.zip/.tar.gz/.tgz/.bz2/.xz; directories and multi-file archives list entries first; kube-apiserver connection only; path or <archive>::<member> must match the configured logFiles allowlist)' },
  { name: 'greplogs', args: '<pod> <container> <current|previous> <pattern...>', summary: 'fetch up to 5000 recent pod log lines and return the last 50 lines containing the literal pattern (case-insensitive)' },
] as const satisfies readonly K8sReadAction[];

export type K8sReadActionName = typeof K8S_READ_ACTIONS[number]['name'];

export function k8sReadActionNames(): string[] {
  return K8S_READ_ACTIONS.map(action => action.name);
}

export function describeK8sReadActions(): string {
  return K8S_READ_ACTIONS.map(action => action.args ? `${action.name} ${action.args}` : action.name).join('; ');
}

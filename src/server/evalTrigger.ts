/** 评测触发规则：把「改动哪些文件」映射为「该跑哪些 lab 场景 / 单测」，纯函数、无 IO。 */

export type EvalTriggerRule = {
  id: string;
  /** 仓库相对路径；以 * 结尾表示前缀匹配。 */
  patterns: string[];
  kind: 'lab' | 'unit';
  /** kind === 'lab' 时必填：'*' 表示全部场景。 */
  scenarios?: string[] | '*';
  reason: string;
};

export type EvalTriggerDecision = {
  /** 是否推荐跑 lab 级评测（需要 Docker 与模型）。 */
  recommended: boolean;
  /** 过滤到 allScenarioIds 并按其顺序去重的场景清单。 */
  scenarios: string[];
  reasons: string[];
  commands: string[];
};

export const BASELINE_PATH = 'test-environment/eval-baseline.json';

export const EVAL_TRIGGER_RULES: EvalTriggerRule[] = [
  {
    id: 'diagnosis-core', kind: 'lab', scenarios: '*',
    patterns: ['src/server/prompts.ts', 'src/server/scenarios.ts', 'src/server/diagnosis.ts', 'src/server/grounding.ts', 'src/server/conversationContext.ts', 'src/server/tableOps.ts', 'src/server/agent.ts', 'src/server/codeaiAgent.ts', 'src/server/routes/runs.ts', 'src/server/collectors/index.ts', 'src/shared/contracts.ts'],
    reason: '诊断核心链路（提示词/编排/工具契约/报告清洗）变更，影响所有场景',
  },
  {
    id: 'skills', kind: 'lab', scenarios: '*',
    patterns: ['src/server/skills.ts', 'src/server/memory.ts', 'src/shared/builtinSkills.ts', 'src/shared/builtinSkills/*'],
    reason: '排查手册与项目经验记忆注入变更，影响所有场景首轮行为',
  },
  {
    id: 'collector-ssh', kind: 'lab', scenarios: '*',
    patterns: ['src/server/collectors/ssh.ts', 'src/server/collectors/connection.ts', 'src/server/logGuard.ts', 'src/server/logArchive.ts'],
    reason: 'SSH 采集是所有场景的必备证据来源',
  },
  {
    id: 'collector-sql', kind: 'lab', scenarios: ['mysql-slow', 'mysql-auth', 'postgres-deadlock'],
    patterns: ['src/server/collectors/sql.ts', 'src/server/dbDiagnostics.ts', 'src/server/sqlGuard.ts'],
    reason: 'SQL 采集与诊断变更（MySQL / PostgreSQL 场景）',
  },
  {
    id: 'collector-redis', kind: 'lab', scenarios: ['redis-oom'],
    patterns: ['src/server/collectors/redis.ts', 'src/server/redisGuard.ts'],
    reason: 'Redis 采集变更（Redis 场景）',
  },
  {
    id: 'collector-repo', kind: 'lab', scenarios: ['app-config', 'app-exception'],
    patterns: ['src/server/collectors/repo.ts', 'src/server/repository.ts', 'src/server/repoWorktree.ts'],
    reason: '仓库只读采集变更（依赖仓库代码的场景）',
  },
  {
    id: 'collector-http', kind: 'lab', scenarios: ['http-upstream-502'],
    patterns: ['src/server/collectors/http.ts', 'src/server/httpClient.ts'],
    reason: 'HTTP 接口采集变更（HTTP 场景）',
  },
  {
    id: 'collector-grafana', kind: 'lab', scenarios: ['grafana-p99-spike'],
    patterns: ['src/server/collectors/grafana.ts'],
    reason: 'Grafana 采集变更（Grafana 场景）',
  },
  {
    id: 'collector-runtime', kind: 'lab', scenarios: ['vllm-queue-pressure', 'pprof-goroutine-leak'],
    patterns: ['src/server/collectors/runtime.ts', 'src/server/runtimeProviders.ts'],
    reason: '运行时诊断采集变更（vLLM / pprof 场景）',
  },
  {
    id: 'collector-k8s', kind: 'lab', scenarios: ['k8s-pod-crashloop'],
    patterns: ['src/server/collectors/kubernetes.ts', 'src/server/kubernetesClient.ts', 'src/server/kubernetesExec.ts', 'src/server/containerLogScript.ts', 'src/server/logArchive.ts'],
    reason: 'Kubernetes 采集变更（Kubernetes 场景）',
  },
  {
    id: 'collector-docker', kind: 'lab', scenarios: ['docker-container-oom'],
    patterns: ['src/server/collectors/docker.ts', 'src/server/dockerClient.ts', 'src/server/dockerConnection.ts', 'src/server/dockerHttp.ts', 'src/server/dockerExec.ts', 'src/server/containerLogScript.ts', 'src/server/logArchive.ts'],
    reason: 'Docker 采集变更（Docker 场景）',
  },
  {
    id: 'collector-nginx', kind: 'lab', scenarios: ['nginx-502'],
    patterns: ['src/server/collectors/nginx.ts', 'src/server/nginxConnection.ts', 'src/server/logGuard.ts', 'src/server/logArchive.ts'],
    reason: 'nginx 采集变更（nginx 场景）',
  },
  {
    id: 'collector-skywalking', kind: 'unit',
    patterns: ['src/server/collectors/skywalking.ts', 'src/server/resourceKinds/skywalking.ts', 'src/server/skywalkingClient.ts'],
    reason: 'SkyWalking 采集与拓扑变更（无 lab 夹具，执行单测验证）',
  },
  {
    id: 'collector-prometheus', kind: 'unit',
    patterns: ['src/server/collectors/prometheus.ts', 'src/server/resourceKinds/prometheus.ts', 'src/server/prometheusClient.ts'],
    reason: 'Prometheus 采集变更（无 lab 夹具，执行单测验证）',
  },
  {
    id: 'collector-kafka', kind: 'unit',
    patterns: ['src/server/collectors/kafka.ts', 'src/server/resourceKinds/kafka.ts', 'src/server/kafkaClient.ts'],
    reason: 'Kafka 采集变更（无 lab 夹具，执行单测验证）',
  },
  {
    id: 'lab-fixture', kind: 'lab', scenarios: '*',
    patterns: ['test-environment/app/app.mjs', 'test-environment/compose.yaml'],
    reason: '故障夹具或场景服务变更，影响所有场景的注入与 mock 数据',
  },
  {
    id: 'evaluation-rubric', kind: 'unit',
    patterns: ['src/server/evaluation.ts', 'src/server/evalJudge.ts', 'src/server/evalTrigger.ts', 'test-environment/app/scenarios.json'],
    reason: '评分规则/场景夹具本身变更：跑对应单测即可，分数语义变了不跑 lab',
  },
];

function matches(pattern: string, file: string): boolean {
  return pattern.endsWith('*') ? file.startsWith(pattern.slice(0, -1)) : file === pattern;
}

export function affectedByFiles(
  files: readonly string[],
  allScenarioIds: readonly string[],
  rules: readonly EvalTriggerRule[] = EVAL_TRIGGER_RULES,
): EvalTriggerDecision {
  const normalized = files.map(file => file.replace(/\\/g, '/').replace(/^\.\//, ''));
  const matched = rules.filter(rule => normalized.some(file => rule.patterns.some(pattern => matches(pattern, file))));
  if (!matched.length) return { recommended: false, scenarios: [], reasons: [], commands: [] };
  const reasons = [...new Set(matched.map(rule => rule.reason))];
  const labRules = matched.filter(rule => rule.kind === 'lab');
  if (!labRules.length) {
    return { recommended: false, scenarios: [], reasons, commands: ['node --import tsx --test src/server/evaluation.test.ts'] };
  }
  const selected = new Set<string>();
  for (const rule of labRules) {
    if (rule.scenarios === '*') for (const id of allScenarioIds) selected.add(id);
    else for (const id of rule.scenarios ?? []) if (allScenarioIds.includes(id)) selected.add(id);
  }
  const scenarios = allScenarioIds.filter(id => selected.has(id));
  if (!scenarios.length) return { recommended: false, scenarios: [], reasons, commands: [] };
  return {
    recommended: true,
    scenarios,
    reasons,
    commands: [`node scripts/lab-eval.mjs --scenarios ${scenarios.join(',')} --baseline ${BASELINE_PATH}`],
  };
}

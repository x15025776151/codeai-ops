import { diffSource, readSource, searchSource } from '../repository.js';
import type { Collector } from './types.js';

export const repoCollector: Collector = {
  id: 'repo',
  operations: ['repo_search', 'repo_read', 'repo_diff'],
  supports: () => true,
  describe: () => 'Use repo_search and repo_read to inspect tracked repository source; repo_read accepts a path or path:start-end lines. Use repo_diff to compare the operator-provided production commit with HEAD when one is configured.',
  describeTool: () => 'inventory; repo_search (argument=literal string); repo_read (argument=tracked repo path, or path:start-end to read specific lines); repo_diff (argument=optional tracked path filter, compares the configured production commit with HEAD).',
  async collect(project, input, _secrets, signal) {
    if (input.operation === 'repo_read') return readSource(project.path, input.argument ?? '', signal);
    if (input.operation === 'repo_search') return JSON.stringify(await searchSource(project.path, input.argument ?? '', signal));
    if (input.operation === 'repo_diff') {
      if (!project.productionCommit) throw new Error('未配置生产 commit，无法对比差异；请在仓库管理中登记生产 commit');
      return diffSource(project.path, project.productionCommit, signal, input.argument?.trim() || undefined);
    }
    throw new Error(`Operation ${input.operation} is not supported by the repository collector`);
  },
};

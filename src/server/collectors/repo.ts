import type { Project, Repository } from '../../shared/contracts.js';
import { diffSource, readSource, searchSource } from '../repository.js';
import type { Collector } from './types.js';

export type RepositoryResolution =
  | { ok: true; repository: Repository }
  | { ok: false; message: string };

/** 按 id 或唯一仓库名解析目标仓库；单仓库项目可省略 repoId。 */
export function resolveRepository(project: Project, raw?: string): RepositoryResolution {
  if (!raw) {
    if (project.repositories.length === 1) return { ok: true, repository: project.repositories[0] };
    const available = project.repositories.map(repo => `${repo.id} (${repo.name})`).join('; ') || 'none';
    return { ok: false, message: `repoId is required when multiple repositories are configured. Pass the repository id or unique name from inventory. Available repositories: ${available}` };
  }
  const byId = project.repositories.find(repo => repo.id === raw);
  if (byId) return { ok: true, repository: byId };
  const byName = project.repositories.filter(repo => repo.name === raw);
  if (byName.length === 1) return { ok: true, repository: byName[0] };
  const available = project.repositories.map(repo => `${repo.id} (${repo.name})`).join('; ') || 'none';
  const reason = byName.length > 1 ? `is ambiguous (${byName.length} repositories share this name)` : 'was not found';
  return { ok: false, message: `Unknown repoId "${raw.slice(0, 120)}" ${reason}. Pass the repository id from inventory. Available repositories: ${available}` };
}

export const repoCollector: Collector = {
  id: 'repo',
  operations: ['repo_search', 'repo_read', 'repo_diff'],
  supports: () => true,
  describe: () => 'Use repo_search and repo_read to inspect repository source; repo_read accepts a path or path:start-end lines (working-tree source files, tracked or not). Use repo_diff to compare the operator-provided production commit with HEAD when one is configured. When multiple repositories are configured, pass repoId (repository id or unique name from inventory) to each repository operation.',
  describeTool: () => 'inventory; repo_search (argument=literal string); repo_read (argument=repo path, or path:start-end to read specific lines); repo_diff (argument=optional tracked path filter, compares the configured production commit with HEAD). Pass repoId (repository id or unique name) when multiple repositories are configured.',
  async collect(project, input, _secrets, signal) {
    const resolution = resolveRepository(project, input.repoId);
    if (!resolution.ok) throw new Error(resolution.message);
    const repository = resolution.repository;
    if (input.operation === 'repo_read') return readSource(repository.path, input.argument ?? '', signal);
    if (input.operation === 'repo_search') return JSON.stringify(await searchSource(repository.path, input.argument ?? '', signal));
    if (input.operation === 'repo_diff') {
      if (!repository.productionCommit) throw new Error(`仓库「${repository.name}」未配置生产 commit，无法对比差异；请在仓库管理中登记生产 commit`);
      return diffSource(repository.path, repository.productionCommit, signal, input.argument?.trim() || undefined);
    }
    throw new Error(`Operation ${input.operation} is not supported by the repository collector`);
  },
};

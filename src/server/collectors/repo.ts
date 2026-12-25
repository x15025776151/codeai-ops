import { DEFAULT_ENVIRONMENT, repositoryCommit, type Project, type Repository } from '../../shared/contracts.js';
import { architectureOverview, searchSymbols, traceFunction } from '../codebaseMemory.js';
import { blameSource, diffSource, listSource, logSource, readSource, searchSource, showSource } from '../repository.js';
import { worktreeForCommit } from '../repoWorktree.js';
import { resolveByIdOrName } from './resolve.js';
import type { Collector } from './types.js';

export type RepositoryResolution =
  | { ok: true; repository: Repository }
  | { ok: false; message: string };

/** 按 id 或唯一仓库名解析目标仓库；单仓库项目可省略 repoId。 */
export function resolveRepository(project: Project, raw?: string): RepositoryResolution {
  const resolution = resolveByIdOrName(project.repositories, raw ?? '', {
    label: 'repoId', noun: 'repositories', instruction: 'Pass the repository id from inventory.',
    describe: repo => `${repo.id} (${repo.name})`,
    empty: available => `repoId is required when multiple repositories are configured. Pass the repository id or unique name from inventory. Available repositories: ${available}`,
  });
  return resolution.ok ? { ok: true, repository: resolution.item } : resolution;
}

export const repoCollector: Collector = {
  id: 'repo',
  operations: ['repo_list', 'repo_search', 'repo_read', 'repo_diff', 'repo_log', 'repo_show', 'repo_blame', 'repo_symbols', 'repo_trace', 'repo_architecture'],
  supports: () => true,
  describe: () => 'The inventory layout already lists each repository\'s top-level directories, so do not repo_list the repository root again; when you need a subtree, repo_list once with listDepth 2-3 instead of climbing level by level. Use repo_list to browse directories, repo_search to locate code (literal or regex, optional pathGlob and contextLines), and repo_read to read a file or path:start-end lines. When the selected resource group has a production commit configured, repository reads, searches and Codebase Memory operations run against that commit via a detached worktree; otherwise they use the local working tree. When Codebase Memory (CBM) indexing is available for the repository, prefer repo_architecture (aspect overview|structure|file_tree|routes|hotspots|clusters, optional argument directory prefix to scope the view) for a project overview, repo_symbols to find symbols by name, and repo_trace to follow inbound/outbound call chains (start with repo_symbols to get exact names). Always confirm conclusions in source with repo_read. If a graph tool reports the repository is not indexed or CBM is unavailable, continue with repo_list, repo_search and repo_read. Use repo_log, repo_show and repo_blame for commit history, a commit\'s content or one file at a commit, and line history. Use repo_diff to compare the selected resource group\'s production commit with HEAD. When a path error mentions a nearby path or format hint, correct the argument and retry. When multiple repositories are configured, pass repoId (repository id or unique name from inventory) to each repository operation.',
  describeTool: () => 'inventory; repo_list (argument=directory path relative to repo root, empty for root; lists entries; optional listDepth 1-3 expands that many levels in one call, each level capped at 300 entries); repo_search (argument=literal string, or extended regex with regex=true; optional pathGlob like "relay/**/*.go" and contextLines 0-3); repo_read (argument=repo path, or path:start-end / path:start:end to read specific lines); repo_log (argument=optional path filter, last 20 commits); repo_show (argument=7-40 hex commit SHA, or SHA:path for a file at that commit); repo_blame (argument=path or path:start-end); repo_diff (argument=optional path or directory filter, compares the selected resource group\'s configured production commit with HEAD); repo_symbols (argument=symbol name or regex, requires CBM index); repo_trace (argument=exact function/symbol name, optional direction inbound|outbound|both and depth 1-5, requires CBM index); repo_architecture (optional aspect overview|structure|file_tree|routes|hotspots|clusters and argument=directory prefix to scope the view; requires CBM index). Pass repoId (repository id or unique name) when multiple repositories are configured.',
  async collect(project, input, _secrets, signal, environment = DEFAULT_ENVIRONMENT) {
    const resolution = resolveRepository(project, input.repoId);
    if (!resolution.ok) throw new Error(resolution.message);
    const repository = resolution.repository;
    const productionCommit = repositoryCommit(repository, environment);
    if (input.operation === 'repo_diff') {
      if (!productionCommit) throw new Error(`仓库「${repository.name}」在资源组「${environment}」未配置生产 commit，无法对比差异；请在仓库管理中选择该资源组登记生产 commit`);
      return diffSource(repository.path, productionCommit, signal, input.argument?.trim() || undefined);
    }
    const target = productionCommit ? await worktreeForCommit(repository.path, productionCommit, signal) : repository.path;
    if (input.operation === 'repo_list') return listSource(target, input.argument ?? '', signal, { depth: input.listDepth });
    if (input.operation === 'repo_read') return readSource(target, input.argument ?? '', signal);
    if (input.operation === 'repo_search') return searchSource(target, input.argument ?? '', signal, { pathGlob: input.pathGlob, regex: input.regex, contextLines: input.contextLines });
    if (input.operation === 'repo_log') return logSource(target, input.argument ?? '', signal);
    if (input.operation === 'repo_show') return showSource(target, input.argument ?? '', signal);
    if (input.operation === 'repo_blame') return blameSource(target, input.argument ?? '', signal);
    if (input.operation === 'repo_symbols') return searchSymbols(target, input.argument ?? '', signal);
    if (input.operation === 'repo_trace') return traceFunction(target, input.argument ?? '', { direction: input.direction, depth: input.depth }, signal);
    if (input.operation === 'repo_architecture') return architectureOverview(target, signal, { aspect: input.aspect, path: input.argument });
    throw new Error(`Operation ${input.operation} is not supported by the repository collector`);
  },
};

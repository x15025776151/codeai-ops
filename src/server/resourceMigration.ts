import type { Project, Resource } from '../shared/contracts.js';
import type { SecretStore } from './collectors/connection.js';

type RawResource = Record<string, unknown>;

const sshEmbedded = (ssh: Record<string, unknown>) => ({
  host: ssh.host, port: ssh.port, username: ssh.username, fingerprint: ssh.fingerprint,
});

/** 旧格式转换：docker.via 引用同项目的 SSH 资源 → 内嵌 ssh 字段；返回被合并的 docker id → 原 SSH id（密钥来源）。 */
export function convertRawDockerViaResources(rawResources: RawResource[]): { resources: RawResource[]; secretSources: Map<string, string> } {
  const sshById = new Map(rawResources.filter(raw => raw.kind === 'ssh' && typeof raw.id === 'string').map(raw => [raw.id as string, raw]));
  const secretSources = new Map<string, string>();
  const converted = rawResources.map(raw => {
    if (raw.kind !== 'docker' || typeof raw.via !== 'string' || typeof raw.id !== 'string') return raw;
    const ssh = sshById.get(raw.via);
    if (!ssh) return raw;
    const { via: _via, ...rest } = raw;
    secretSources.set(raw.id, raw.via);
    return { ...rest, ssh: sshEmbedded(ssh) };
  });
  const referenced = new Set(converted.flatMap(raw => typeof raw.via === 'string' ? [raw.via] : []));
  const mergedSshIds = new Set(secretSources.values());
  const resources = converted.filter(raw => !(raw.kind === 'ssh' && typeof raw.id === 'string' && mergedSshIds.has(raw.id) && !referenced.has(raw.id)));
  return { resources, secretSources };
}

/** 旧数据迁移：把 docker.via 指向的 SSH 连接信息内嵌为 docker.ssh，并移除不再被任何 via 引用且已被合并的 SSH 资源。 */
export async function migrateDockerViaResources(projects: Iterable<Project>, secrets: SecretStore, persist: () => Promise<void>): Promise<void> {
  let changed = false;
  for (const project of projects) {
    const { resources: next, secretSources } = convertRawDockerViaResources(project.resources as unknown as RawResource[]);
    if (!secretSources.size) continue;
    for (const [dockerId, sshId] of secretSources) {
      const secret = await secrets.get(sshId).catch(() => undefined);
      if (secret) await secrets.set(dockerId, secret);
    }
    const nextIds = new Set(next.map(raw => String(raw.id)));
    const removed = project.resources.filter(resource => !nextIds.has(resource.id));
    project.resources = next as unknown as Resource[];
    for (const resource of removed) await secrets.delete(resource.id).catch(() => undefined);
    changed = true;
  }
  if (changed) await persist();
}

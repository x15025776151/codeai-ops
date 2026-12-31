import path from 'node:path';
import { timingSafeEqual } from 'node:crypto';
import { mkdir, readdir, readFile, unlink } from 'node:fs/promises';
import type { SharedRunSnapshot } from '../shared/contracts.js';
import { log } from './log.js';
import { atomicWriteJson, safeSegment } from './storePersistence.js';

export const SHARES_DIR = 'shares';

export type StoredRunShare = {
  id: string;
  token: string;
  runId: string;
  projectId: string;
  createdAt: string;
  expiresAt: string | null;
  revokedAt?: string;
  includeEvidence: boolean;
  title: string;
  snapshot: SharedRunSnapshot;
};

function constantTimeMatch(left: string, right: string): boolean {
  const a = Buffer.from(left, 'utf8');
  const b = Buffer.from(right, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

/** 诊断报告只读分享快照独立存储：按 shares/<id>.json 原子落盘（0600），不占用 store.ts 行数预算。 */
export function createShareStore(getDataDir: () => string) {
  const records = new Map<string, StoredRunShare>();

  function filePath(id: string): string {
    return path.join(getDataDir(), SHARES_DIR, `${safeSegment(id)}.json`);
  }

  async function restore(): Promise<void> {
    records.clear();
    const dir = path.join(getDataDir(), SHARES_DIR);
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
      try {
        const raw = await readFile(path.join(dir, entry.name), 'utf8');
        const parsed = JSON.parse(raw) as StoredRunShare;
        if (parsed && typeof parsed.id === 'string' && typeof parsed.token === 'string' && parsed.snapshot) {
          records.set(parsed.id, parsed);
        }
      } catch (error) {
        log('warn', 'shares.restore.skip', { file: entry.name, detail: error instanceof Error ? error.message : String(error) });
      }
    }
  }

  async function save(record: StoredRunShare): Promise<void> {
    const dir = path.join(getDataDir(), SHARES_DIR);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    await atomicWriteJson(filePath(record.id), JSON.stringify(record));
    records.set(record.id, record);
  }

  function get(id: string): StoredRunShare | undefined {
    return records.get(id);
  }

  function findByToken(token: string): StoredRunShare | undefined {
    if (!token) return undefined;
    let matched: StoredRunShare | undefined;
    for (const record of records.values()) {
      if (constantTimeMatch(record.token, token)) matched = record;
    }
    return matched;
  }

  function listByRun(runId: string): StoredRunShare[] {
    return [...records.values()]
      .filter(record => record.runId === runId)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  async function revoke(id: string): Promise<boolean> {
    const existing = records.get(id);
    if (!existing) return false;
    const updated: StoredRunShare = { ...existing, revokedAt: new Date().toISOString() };
    await save(updated);
    return true;
  }

  async function removeFile(id: string): Promise<void> {
    records.delete(id);
    await unlink(filePath(id)).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
    });
  }

  async function revokeByRun(runId: string): Promise<void> {
    const matched = [...records.values()].filter(record => record.runId === runId);
    await Promise.all(matched.map(record => removeFile(record.id).catch(() => undefined)));
  }

  async function revokeByProject(projectId: string): Promise<void> {
    const matched = [...records.values()].filter(record => record.projectId === projectId);
    await Promise.all(matched.map(record => removeFile(record.id).catch(() => undefined)));
  }

  return { restore, save, get, findByToken, listByRun, revoke, revokeByRun, revokeByProject };
}

export type ShareStore = ReturnType<typeof createShareStore>;

import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import type { Client } from 'ssh2';

export interface SshLease {
  client: Client;
  release(): void;
}

const DEFAULT_MAX_CHANNELS_PER_SSH = 6;

/** 单条 SSH 连接上的并发通道信号量，避免高并发采集触发远端 sshd MaxSessions 限制。 */
class ChannelSemaphore {
  private active = 0;
  private readonly waiters: Array<() => void> = [];

  constructor(private readonly max: number) {}

  async acquire(signal: AbortSignal): Promise<() => void> {
    signal.throwIfAborted();
    if (this.active < this.max) {
      this.active += 1;
      return this.createReleaser();
    }
    await new Promise<void>((resolve, reject) => {
      const onAbort = () => {
        const index = this.waiters.indexOf(grant);
        if (index >= 0) this.waiters.splice(index, 1);
        reject(signal.reason instanceof Error ? signal.reason : new Error('Aborted'));
      };
      const grant = () => {
        signal.removeEventListener('abort', onAbort);
        this.active += 1;
        resolve();
      };
      this.waiters.push(grant);
      signal.addEventListener('abort', onAbort, { once: true });
    });
    return this.createReleaser();
  }

  private createReleaser(): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.active -= 1;
      const next = this.waiters.shift();
      if (next) next();
    };
  }
}

interface PooledSshEntry {
  promise: Promise<Client>;
  client?: Client;
  semaphore: ChannelSemaphore;
}

/**
 * 单轮诊断作用域：在同一诊断轮次内复用 SSH 连接（单连接多 channel）并缓存本地仓库只读元数据，
 * 轮次结束或中止时统一销毁全部池化连接并释放内存。
 */
export class RunScope {
  private readonly sshEntries = new Map<string, PooledSshEntry>();
  private readonly ignoredCache = new Map<string, Promise<Set<string>>>();
  private readonly readableFilesCache = new Map<string, Promise<string[]>>();
  private readonly worktreeCache = new Map<string, Promise<string>>();
  private closed = false;

  constructor(
    readonly signal: AbortSignal,
    private readonly maxChannelsPerSsh = DEFAULT_MAX_CHANNELS_PER_SSH,
  ) {}

  /** 构造不暴露明文密码的 SSH 池键（同一主机不同凭据不混用）。 */
  static sshKey(target: { host: string; port: number; username: string; fingerprint: string }, password: string): string {
    const digest = createHash('sha256').update(password).digest('hex').slice(0, 16);
    return `${target.host}:${target.port}:${target.username}:${target.fingerprint}:${digest}`;
  }

  async acquireSsh(
    key: string,
    connect: (scopeSignal: AbortSignal) => Promise<Client>,
    callSignal: AbortSignal,
  ): Promise<SshLease> {
    callSignal.throwIfAborted();
    if (this.closed || this.signal.aborted) {
      throw this.signal.reason instanceof Error ? this.signal.reason : new Error('Run scope closed');
    }
    let entry = this.sshEntries.get(key);
    if (!entry) {
      const semaphore = new ChannelSemaphore(this.maxChannelsPerSsh);
      const created: PooledSshEntry = { promise: Promise.resolve(null as unknown as Client), semaphore };
      const evict = () => {
        if (this.sshEntries.get(key) === created) this.sshEntries.delete(key);
      };
      created.promise = connect(this.signal).then(
        client => {
          if (this.closed || this.signal.aborted) {
            client.destroy();
            evict();
            throw this.signal.reason instanceof Error ? this.signal.reason : new Error('Run scope closed');
          }
          created.client = client;
          client.once('close', evict);
          client.once('error', evict);
          return client;
        },
        error => {
          evict();
          throw error;
        },
      );
      // 防止未等待分支触发 unhandledRejection
      created.promise.catch(() => undefined);
      this.sshEntries.set(key, created);
      entry = created;
    }

    const client = await waitWithSignal(entry.promise, callSignal);
    const releaseSlot = await entry.semaphore.acquire(callSignal);
    return { client, release: releaseSlot };
  }

  getIgnoredPaths(root: string, loader: () => Promise<Set<string>>): Promise<Set<string>> {
    return cachedPromise(this.ignoredCache, root, loader);
  }

  getReadableFiles(root: string, loader: () => Promise<string[]>): Promise<string[]> {
    return cachedPromise(this.readableFilesCache, root, loader);
  }

  getWorktreeDir(root: string, commit: string, loader: () => Promise<string>): Promise<string> {
    return cachedPromise(this.worktreeCache, `${root}\0${commit}`, loader);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    const entries = [...this.sshEntries.values()];
    this.sshEntries.clear();
    this.ignoredCache.clear();
    this.readableFilesCache.clear();
    this.worktreeCache.clear();
    for (const entry of entries) {
      if (entry.client) entry.client.destroy();
      else void entry.promise.then(client => client.destroy(), () => undefined);
    }
  }
}

function cachedPromise<T>(cache: Map<string, Promise<T>>, key: string, loader: () => Promise<T>): Promise<T> {
  const existing = cache.get(key);
  if (existing) return existing;
  const task = loader().catch(error => {
    if (cache.get(key) === task) cache.delete(key);
    throw error;
  });
  cache.set(key, task);
  return task;
}

function waitWithSignal<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted();
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      reject(signal.reason instanceof Error ? signal.reason : new Error('Aborted'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      value => { signal.removeEventListener('abort', onAbort); resolve(value); },
      error => { signal.removeEventListener('abort', onAbort); reject(error); },
    );
  });
}

const storage = new AsyncLocalStorage<RunScope>();

/** 在单轮诊断作用域内执行回调，确保退出时销毁全部复用连接并释放缓存。 */
export async function withRunScope<T>(parentSignal: AbortSignal, fn: () => Promise<T>, maxChannelsPerSsh = DEFAULT_MAX_CHANNELS_PER_SSH): Promise<T> {
  const controller = new AbortController();
  const forwardAbort = () => controller.abort(parentSignal.reason);
  if (parentSignal.aborted) controller.abort(parentSignal.reason);
  else parentSignal.addEventListener('abort', forwardAbort, { once: true });
  const scope = new RunScope(controller.signal, maxChannelsPerSsh);
  try {
    return await storage.run(scope, fn);
  } finally {
    parentSignal.removeEventListener('abort', forwardAbort);
    controller.abort();
    scope.close();
  }
}

export function currentRunScope(): RunScope | undefined {
  return storage.getStore();
}

/** 在既有 RunScope 中执行回调（供 Worker 消息桥等跨事件源回调稳定继承 SSH 池与仓库缓存）。 */
export function runInScope<T>(scope: RunScope | undefined, fn: () => T): T {
  return scope ? storage.run(scope, fn) : fn();
}

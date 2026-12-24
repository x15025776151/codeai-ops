import type { Server } from 'node:http';
import type { Express } from 'express';

export interface ListenOptions {
  host: string;
  startPort: number;
  /** 未显式指定端口时，重试窗口过后仍被占用则依次尝试后续端口（保持旧行为）。 */
  allowIncrement: boolean;
  retryWindowMs?: number;
  retryIntervalMs?: number;
}

/** 监听端口；EADDRINUSE 时在窗口期内等待旧进程释放端口，避免重启时新旧实例交接瞬间崩溃。 */
export function listenWithFallback(app: Express, options: ListenOptions): Promise<{ server: Server; port: number }> {
  const { host, startPort, allowIncrement } = options;
  const retryWindowMs = options.retryWindowMs ?? 3000;
  const retryIntervalMs = options.retryIntervalMs ?? 200;
  const deadline = Date.now() + retryWindowMs;
  return new Promise((resolve, reject) => {
    let attempt = 0;
    const attemptListen = (candidatePort: number) => {
      const server = app.listen(candidatePort, host);
      server.once('error', (error: NodeJS.ErrnoException) => {
        if (error.code !== 'EADDRINUSE') { reject(error); return; }
        if (Date.now() < deadline) { setTimeout(() => attemptListen(candidatePort), retryIntervalMs); return; }
        if (allowIncrement && attempt < 10) { attempt++; attemptListen(startPort + attempt); return; }
        reject(error);
      });
      server.once('listening', () => resolve({ server, port: candidatePort }));
    };
    attemptListen(startPort);
  });
}

/** 把启动期异常转成可直接展示的中文提示，端口占用时给出端口与处理建议。 */
export function startupErrorMessage(error: unknown, host: string, requestedPort: number): string {
  const err = error as NodeJS.ErrnoException | undefined;
  if (err?.code === 'EADDRINUSE') {
    return `端口 ${host}:${requestedPort} 已被占用：可能有旧的 Ops Desk 实例仍在运行或尚未退出。请先停止旧实例（如 docker rm -f ops-desk 或结束占用该端口的进程）后重启。`;
  }
  return `Ops Desk 启动失败：${error instanceof Error ? error.message : String(error)}`;
}

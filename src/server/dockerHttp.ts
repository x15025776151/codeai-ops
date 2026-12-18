import http from 'node:http';
import https from 'node:https';

export type DockerConnection =
  | { transport: 'socket'; socketPath: string; signal: AbortSignal }
  | { transport: 'tcp'; scheme: 'http' | 'https'; host: string; port: number; caCert?: string; tlsServerName?: string; signal: AbortSignal };

export type DockerResponse = { status: number; contentType: string; body: Buffer; truncated: boolean };

export class DockerHttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export const JSON_LIMIT = 512 * 1024;
export const TRUNCATED_MARKER = Buffer.from('\n[OUTPUT TRUNCATED]');
const REQUEST_TIMEOUT_MS = 8000;

export type DockerRequestOptions = {
  method: 'GET' | 'POST';
  pathSuffix: string;
  query?: Record<string, string>;
  body?: string;
  maxBytes: number;
  timeoutMs?: number;
};

function describeTarget(conn: DockerConnection) {
  return conn.transport === 'socket' ? `socket ${conn.socketPath}` : `${conn.scheme}://${conn.host}:${conn.port}`;
}

/** Bounded read-only request against the Docker Engine API. Redirects are refused; only fixed server-side paths are sent. */
export function dockerRequest(conn: DockerConnection, options: DockerRequestOptions): Promise<DockerResponse> {
  conn.signal.throwIfAborted();
  const search = options.query && Object.keys(options.query).length ? `?${new URLSearchParams(options.query).toString()}` : '';
  const path = `${options.pathSuffix}${search}`;
  const target = describeTarget(conn);
  const headers: Record<string, string | number> = {
    ...(conn.transport === 'socket' ? { Host: 'docker' } : {}),
    ...(options.body !== undefined ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(options.body) } : {}),
  };
  return new Promise((resolve, reject) => {
    const signal = AbortSignal.any([conn.signal, AbortSignal.timeout(options.timeoutMs ?? REQUEST_TIMEOUT_MS)]);
    const httpsOptions = conn.transport === 'tcp' && conn.scheme === 'https'
      ? { ...(conn.caCert ? { ca: [conn.caCert] } : {}), servername: conn.tlsServerName }
      : {};
    const requestOptions: http.RequestOptions = conn.transport === 'socket'
      ? { socketPath: conn.socketPath, path, method: options.method, headers, signal }
      : { host: conn.host, port: conn.port, path, method: options.method, headers, signal, ...httpsOptions };
    const transport = conn.transport === 'tcp' && conn.scheme === 'https' ? https : http;
    const request = transport.request(requestOptions, response => {
      const status = response.statusCode ?? 0;
      const contentType = String(response.headers['content-type'] ?? '');
      const rejectStatus = (error: Error) => { response.resume(); reject(error); };
      if (status >= 300 && status < 400) { rejectStatus(new Error('Docker Engine 返回重定向（HTTP 3xx），已拒绝')); return; }
      if (status === 401) { rejectStatus(new DockerHttpError(status, 'Docker Engine 返回 401：认证失败（daemon 可能配置了 TLS 客户端校验或认证代理）')); return; }
      if (status === 403) { rejectStatus(new DockerHttpError(status, 'Docker Engine 返回 403：拒绝访问（daemon 配置了权限限制）')); return; }
      if (status === 404) { rejectStatus(new DockerHttpError(status, 'Docker Engine 返回 404：资源不存在（HTTP 404）')); return; }
      if (status < 200 || status >= 300) {
        const chunks: Buffer[] = [];
        let size = 0;
        response.on('data', (data: Buffer) => {
          const room = 2048 - size;
          if (room > 0) { const slice = data.subarray(0, room); chunks.push(slice); size += slice.length; }
        });
        response.on('end', () => {
          const detail = Buffer.concat(chunks).toString('utf8').replace(/\s+/g, ' ').trim().slice(0, 500);
          reject(new DockerHttpError(status, `Docker Engine 返回 HTTP ${status}${detail ? `：${detail}` : ''}`));
        });
        response.on('error', reject);
        return;
      }
      if (contentType.includes('text/html')) { rejectStatus(new Error('Docker Engine 返回 HTML 页面，地址可能指向了非 Docker Engine 服务')); return; }
      const chunks: Buffer[] = [];
      let size = 0;
      let truncated = false;
      const finish = () => resolve({ status, contentType, body: truncated ? Buffer.concat([...chunks, TRUNCATED_MARKER]) : Buffer.concat(chunks), truncated });
      response.on('data', (data: Buffer) => {
        const room = options.maxBytes - size;
        if (room <= 0) { truncated = true; response.destroy(); finish(); return; }
        const slice = data.length > room ? data.subarray(0, room) : data;
        chunks.push(slice);
        size += slice.length;
        if (data.length > room) { truncated = true; response.destroy(); finish(); }
      });
      response.on('end', finish);
      response.on('error', reject);
    });
    request.on('error', error => {
      const name = (error as NodeJS.ErrnoException).name;
      const code = (error as NodeJS.ErrnoException).code;
      if (name === 'TimeoutError' || name === 'AbortError') reject(new Error(conn.signal.aborted ? 'Docker Engine 请求已取消' : 'Docker Engine 请求超时或已取消'));
      else if (code === 'ECONNREFUSED' || code === 'ENOENT' || code === 'ENOTSOCK') reject(new Error(`无法连接 Docker Engine（${target}）：${error.message}`));
      else reject(error);
    });
    if (options.body !== undefined) request.write(options.body);
    request.end();
  });
}

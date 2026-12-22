import http from 'node:http';
import https from 'node:https';

export type HttpAuth = 'none' | 'bearer' | 'cookie' | 'basic';

/** 按鉴权方式生成请求头；凭据缺失时抛出面向操作员的提示，错误文案不含凭据本身。 */
export function httpAuthHeaders(auth: HttpAuth, secret: string | undefined): Record<string, string> {
  if (auth === 'none') return {};
  if (!secret) throw new Error('HTTP 接口凭据尚未配置，请到环境配置中填写');
  if (auth === 'bearer') return { authorization: `Bearer ${secret}` };
  if (auth === 'cookie') return { cookie: secret };
  if (!secret.includes(':')) throw new Error('Basic 认证凭据格式应为 user:pass');
  return { authorization: `Basic ${Buffer.from(secret).toString('base64')}` };
}

export type HttpRequestOptions = {
  url: URL;
  method: 'GET' | 'POST';
  headers: Record<string, string>;
  body?: string;
  insecureTls?: boolean;
  caCert?: string;
  signal: AbortSignal;
  timeoutMs?: number;
  maxBytes?: number;
};

export type HttpResponse = { status: number; contentType: string; text: string; truncated: boolean };

/** 受边界约束的 HTTP 请求：不跟随重定向、响应按 maxBytes 截断、支持取消与超时。状态码交给调用方解释。 */
export function httpRequest(options: HttpRequestOptions): Promise<HttpResponse> {
  const { url, method, headers, body, insecureTls, caCert, signal, timeoutMs = 30_000, maxBytes = 512 * 1024 } = options;
  return new Promise((resolve, reject) => {
    if (signal.aborted) { reject(new Error('HTTP 接口请求已取消或超时')); return; }
    const transport = url.protocol === 'https:' ? https : http;
    const requestHeaders: Record<string, string> = { ...headers };
    if (body !== undefined) {
      requestHeaders['content-type'] = requestHeaders['content-type'] ?? 'application/json';
      requestHeaders['content-length'] = String(Buffer.byteLength(body));
    }
    const request = transport.request(url, {
      method,
      headers: requestHeaders,
      ...(url.protocol === 'https:' ? { rejectUnauthorized: !insecureTls, ...(caCert ? { ca: caCert } : {}) } : {}),
    }, response => {
      const chunks: Buffer[] = [];
      let size = 0;
      let truncated = false;
      response.on('data', (chunk: Buffer) => {
        const room = maxBytes - size;
        if (room > 0) chunks.push(chunk.subarray(0, room));
        if (chunk.length > room) truncated = true;
        size += Math.max(0, Math.min(chunk.length, room));
      });
      response.on('error', reject);
      response.on('end', () => {
        resolve({ status: response.statusCode ?? 0, contentType: String(response.headers['content-type'] ?? ''), text: Buffer.concat(chunks).toString('utf8'), truncated });
      });
    });
    const combined = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
    const abort = () => request.destroy(new Error('HTTP 接口请求已取消或超时'));
    combined.addEventListener('abort', abort, { once: true });
    request.on('error', error => { combined.removeEventListener('abort', abort); reject(error); });
    request.on('close', () => combined.removeEventListener('abort', abort));
    request.end(body);
  });
}

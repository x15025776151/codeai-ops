import { createHash, randomBytes } from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import type { Duplex } from 'node:stream';
import { logEntryMatches, logStaticRoot, shellQuote } from './collectors/ssh.js';
import type { K8sConnection } from './kubernetesClient.js';

export const EXEC_OUTPUT_LIMIT = 32 * 1024;
const EXEC_TIMEOUT_MS = 15_000;
const CONCRETE_LOG_PATH = /^\/[A-Za-z0-9_./-]+$/;
const SAFE_GLOB_ENTRY = /^\/[A-Za-z0-9_./*?-]+$/;
const GLOB = /[*?]/;
const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const LIST_MARKER = '__OPS_FILES__';
const LIST_LIMIT = 50;

export type ContainerLogTarget = { entry: string; listing: boolean; scriptPath: string };

/** 校验容器内日志路径：命中白名单的具体文件/目录；带 * / ? 的路径归约到其目录层级并列举该目录。 */
export function resolveContainerLogPath(allowedEntries: readonly string[], candidate: string): ContainerLogTarget {
  const normalized = candidate.replace(/\/+$/, '');
  if (!normalized || !normalized.startsWith('/') || candidate.split('/').includes('..')) {
    throw new Error(`Invalid container log path: ${candidate}`);
  }
  if (GLOB.test(normalized)) {
    const root = logStaticRoot(normalized);
    const rootEntry = allowedEntries.find(item => logEntryMatches(item, root) || logStaticRoot(item) === root);
    if (rootEntry) return { entry: rootEntry, listing: false, scriptPath: root };
    throw new Error(`Log path not allowed. Configured container log entries: ${allowedEntries.join(', ') || '(none)'}. Pass a concrete log file path, or a configured directory path to list its files`);
  }
  if (!CONCRETE_LOG_PATH.test(normalized)) throw new Error(`Invalid container log path: ${candidate}`);
  const direct = allowedEntries.find(item => logEntryMatches(item, normalized));
  if (direct) return { entry: direct, listing: false, scriptPath: normalized };
  const rootEntry = allowedEntries.find(item => logStaticRoot(item) === normalized);
  if (rootEntry) return { entry: rootEntry, listing: GLOB.test(rootEntry), scriptPath: normalized };
  throw new Error(`Log path not allowed. Configured container log entries: ${allowedEntries.join(', ') || '(none)'}. Pass a concrete log file path, or a configured directory path to list its files`);
}

/** 服务端生成的固定只读脚本：路径只经 $1 传入；目录则列举文件（带 __OPS_FILES__ 标记），文件则 tail。 */
export function containerLogScript(entry: string, listing: boolean) {
  const root = logStaticRoot(entry);
  const guard = root === '/'
    ? 'case "$r" in /*) ;; *) echo "log path outside configured root /" >&2; exit 4;; esac'
    : `case "$r" in ${shellQuote(root)}|${shellQuote(root)}/*) ;; *) echo "log path outside configured root ${root}" >&2; exit 4;; esac`;
  if (listing) {
    if (!SAFE_GLOB_ENTRY.test(entry) || !GLOB.test(entry)) throw new Error(`Invalid container log glob: ${entry}`);
    return `p="$1"; r=$(readlink -f -- "$p" 2>/dev/null || printf '%s' "$p"); ${guard}; [ -d "$r" ] || { echo "not a directory: $p. Call filelogs with the directory path ${root} to list existing files" >&2; exit 3; }; printf '${LIST_MARKER}\\n'; for f in ${entry}; do [ -f "$f" ] && printf '%s\\n' "$f"; done | sort -u | head -n ${LIST_LIMIT} | cut -c 1-400`;
  }
  return `p="$1"; r=$(readlink -f -- "$p" 2>/dev/null || printf '%s' "$p"); ${guard}; if [ -d "$r" ]; then printf '${LIST_MARKER}\\n'; find "$r" -maxdepth 1 -type f -print 2>/dev/null | sort -u | head -n ${LIST_LIMIT} | cut -c 1-400; exit 0; fi; [ -f "$r" ] || { echo "not a regular file: $p. Call filelogs with the directory path ${root} to list existing files" >&2; exit 3; }; tail -n 200 -- "$r" | tail -c 32768`;
}

type Frame = { fin: boolean; opcode: number; payload: Buffer };

function encodeClientFrame(opcode: number, payload: Buffer) {
  const mask = randomBytes(4);
  const length = payload.length;
  let header: Buffer;
  if (length < 126) {
    header = Buffer.from([0x80 | opcode, 0x80 | length]);
  } else if (length < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 0x80 | 126;
    header.writeUInt16BE(length, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 0x80 | 127;
    header.writeBigUInt64BE(BigInt(length), 2);
  }
  const masked = Buffer.alloc(length);
  for (let index = 0; index < length; index++) masked[index] = payload[index] ^ mask[index % 4];
  return Buffer.concat([header, mask, masked]);
}

function parseFrames(state: { buffer: Buffer }, chunk: Buffer, onFrame: (frame: Frame) => void) {
  state.buffer = state.buffer.length ? Buffer.concat([state.buffer, chunk]) : chunk;
  for (;;) {
    const buffer = state.buffer;
    if (buffer.length < 2) return;
    const fin = (buffer[0] & 0x80) !== 0;
    const opcode = buffer[0] & 0x0f;
    const masked = (buffer[1] & 0x80) !== 0;
    let length = buffer[1] & 0x7f;
    let offset = 2;
    if (length === 126) {
      if (buffer.length < offset + 2) return;
      length = buffer.readUInt16BE(offset);
      offset += 2;
    } else if (length === 127) {
      if (buffer.length < offset + 8) return;
      length = Number(buffer.readBigUInt64BE(offset));
      offset += 8;
    }
    if (length > 1024 * 1024) throw new Error('WebSocket frame too large');
    const maskOffset = offset;
    if (masked) offset += 4;
    if (buffer.length < offset + length) return;
    let payload = buffer.subarray(offset, offset + length);
    if (masked) {
      const key = buffer.subarray(maskOffset, maskOffset + 4);
      payload = Buffer.from(payload);
      for (let index = 0; index < payload.length; index++) payload[index] ^= key[index % 4];
    }
    state.buffer = buffer.subarray(offset + length);
    onFrame({ fin, opcode, payload });
  }
}

function execErrorMessage(payload: Buffer): string | undefined {
  const text = payload.toString('utf8');
  try {
    const parsed = JSON.parse(text) as { status?: unknown; message?: unknown; reason?: unknown };
    if (parsed.status === 'Success') return undefined;
    const message = typeof parsed.message === 'string'
      ? parsed.message
      : typeof parsed.reason === 'string' ? parsed.reason : text;
    if (/no such file|not found|executable file not found/i.test(message) && /\/bin\/sh/.test(message)) {
      return `${message}（容器可能缺少 /bin/sh，如 distroless 镜像）`;
    }
    return message;
  } catch {
    return text || 'exec 返回错误';
  }
}

function describeUpgradeFailure(status: number, body: string) {
  if (status === 401) return 'kube-apiserver 返回 401：Token 无效或已过期，请重新获取 Token';
  if (status === 403) return 'kube-apiserver 拒绝 exec（HTTP 403）：Token 缺少 pods/exec create 权限（RBAC 权限不足）';
  if (status === 404) return 'kube-apiserver 返回 404：Pod/容器不存在或 exec 路径不支持';
  const detail = body.trim().slice(0, 300);
  return `kube-apiserver 拒绝 exec（HTTP ${status}）${detail ? `：${detail}` : ''}`;
}

export type ContainerLogResult =
  | { kind: 'log'; text: string; truncated: boolean }
  | { kind: 'files'; files: string[] };

/** 通过 kube-apiserver 的 WebSocket exec（v4.channel.k8s.io）执行固定只读命令：目录列举文件，文件读取尾部。 */
export function readContainerLogFile(
  conn: K8sConnection,
  target: { pod: string; container: string; path: string },
  allowedEntries: readonly string[],
  signal: AbortSignal,
): Promise<ContainerLogResult> {
  const resolved = resolveContainerLogPath(allowedEntries, target.path);
  if ((conn.api ?? 'dashboard') !== 'apiserver') {
    throw new Error('k8s_read filelogs 仅支持 kube-apiserver 连接（Dashboard 资源不提供 exec）；请配置 API 类型为 kube-apiserver 的 Kubernetes 资源');
  }
  conn.signal.throwIfAborted();

  const query = new URLSearchParams();
  query.append('command', '/bin/sh');
  query.append('command', '-c');
  query.append('command', containerLogScript(resolved.entry, resolved.listing));
  query.append('command', 'sh');
  query.append('command', resolved.scriptPath);
  query.set('container', target.container);
  query.set('stdout', 'true');
  query.set('stderr', 'true');
  query.set('tty', 'false');
  query.set('stdin', 'false');

  const base = conn.basePath.replace(/\/+$/, '');
  const ns = encodeURIComponent(conn.namespace);
  const path = `${base}/api/v1/namespaces/${ns}/pods/${encodeURIComponent(target.pod)}/exec?${query.toString()}`;
  const key = randomBytes(16).toString('base64');
  const expectedAccept = createHash('sha1').update(key + WS_GUID).digest('base64');
  const combined = AbortSignal.any([signal, AbortSignal.timeout(EXEC_TIMEOUT_MS)]);

  return new Promise<ContainerLogResult>((resolve, reject) => {
    let settled = false;
    let socket: Duplex | undefined;
    let stdout = '';
    let truncated = false;
    let stderr = '';
    let execError: string | undefined;
    let closeCode: number | undefined;
    let closeReason = '';

    const cleanup = () => {
      combined.removeEventListener('abort', onAbort);
      try { socket?.destroy(); } catch { /* ignore */ }
    };
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      cleanup();
      fn();
    };
    const fail = (error: Error) => finish(() => reject(error));
    const onAbort = () => fail(new Error('读取容器日志文件超时或已取消'));

    const resolveOutput = () => {
      if (execError) {
        const detail = stderr.trim();
        fail(new Error(detail ? `${execError}：${detail}` : execError));
        return;
      }
      if (!stdout && stderr) { fail(new Error(stderr.trim())); return; }
      if (stdout.startsWith(`${LIST_MARKER}\n`) || stdout.trim() === LIST_MARKER) {
        const files = stdout.slice(stdout.indexOf(LIST_MARKER) + LIST_MARKER.length).split('\n').map(line => line.trim()).filter(Boolean);
        finish(() => resolve({ kind: 'files', files }));
        return;
      }
      finish(() => resolve({ kind: 'log', text: stderr ? `${stdout}${stderr}` : stdout, truncated }));
    };

    const options: https.RequestOptions = {
      host: conn.host,
      port: conn.port,
      path,
      method: 'GET',
      headers: {
        Authorization: `Bearer ${conn.token}`,
        Connection: 'Upgrade',
        Upgrade: 'websocket',
        'Sec-WebSocket-Key': key,
        'Sec-WebSocket-Version': '13',
        'Sec-WebSocket-Protocol': 'v4.channel.k8s.io',
      },
      signal: combined,
    };
    if (conn.scheme === 'https') {
      options.ca = conn.caCert ? [conn.caCert] : undefined;
      options.servername = conn.tlsServerName;
    }

    const request = (conn.scheme === 'https' ? https : http).request(options);
    request.on('upgrade', (response, upgraded, head) => {
      socket = upgraded;
      if (response.statusCode !== 101 || response.headers['sec-websocket-accept'] !== expectedAccept) {
        fail(new Error('kube-apiserver 返回无效的 WebSocket 握手响应（不支持 WebSocket exec 或地址错误）'));
        return;
      }
      const send = (opcode: number, payload: Buffer) => { if (socket?.writable) socket.write(encodeClientFrame(opcode, payload)); };
      socket.on('error', error => fail(error instanceof Error ? error : new Error(String(error))));
      socket.on('close', () => {
        if (closeCode !== undefined && closeCode !== 1000 && !stdout && !execError) {
          fail(new Error(`kube-apiserver 关闭 exec 连接（code ${closeCode}${closeReason ? `: ${closeReason}` : ''}）`));
        } else {
          resolveOutput();
        }
      });
      const state = { buffer: Buffer.alloc(0) };
      let fragments: Buffer[] = [];
      const handleFrame = (frame: Frame) => {
        if (frame.opcode === 8) {
          closeCode = frame.payload.length >= 2 ? frame.payload.readUInt16BE(0) : 1000;
          closeReason = frame.payload.length > 2 ? frame.payload.subarray(2).toString('utf8') : '';
          try { send(8, frame.payload.subarray(0, 2)); } catch { /* ignore */ }
          socket?.end();
          return;
        }
        if (frame.opcode === 9) { send(10, frame.payload); return; }
        if (frame.opcode === 10) return;
        if (frame.opcode === 0 || frame.opcode === 1 || frame.opcode === 2) {
          fragments.push(frame.payload);
          if (!frame.fin) return;
          const message = Buffer.concat(fragments);
          fragments = [];
          if (!message.length) return;
          const channel = message[0];
          const data = message.subarray(1);
          if (channel === 1) {
            const combined = stdout + data.toString('utf8');
            if (combined.length > EXEC_OUTPUT_LIMIT) truncated = true;
            stdout = combined.slice(-EXEC_OUTPUT_LIMIT);
          } else if (channel === 2) stderr = (stderr + data.toString('utf8')).slice(-4096);
          else if (channel === 3) execError = execErrorMessage(data) ?? execError;
        }
      };
      try {
        if (head.length) parseFrames(state, head, handleFrame);
        socket.on('data', chunk => {
          try { parseFrames(state, chunk, handleFrame); }
          catch (error) { fail(error instanceof Error ? error : new Error(String(error))); }
        });
      } catch (error) {
        fail(error instanceof Error ? error : new Error(String(error)));
      }
    });
    request.on('response', response => {
      const chunks: Buffer[] = [];
      let size = 0;
      response.on('data', (chunk: Buffer) => {
        const room = 2048 - size;
        if (room > 0) { chunks.push(chunk.subarray(0, room)); size += Math.min(chunk.length, room); }
      });
      response.on('end', () => fail(new Error(describeUpgradeFailure(response.statusCode ?? 0, Buffer.concat(chunks).toString('utf8')))));
      response.on('error', error => fail(error instanceof Error ? error : new Error(String(error))));
    });
    request.on('error', error => {
      const name = (error as NodeJS.ErrnoException).name;
      if (name === 'TimeoutError' || name === 'AbortError') fail(new Error('读取容器日志文件超时或已取消'));
      else fail(error instanceof Error ? error : new Error(String(error)));
    });
    combined.addEventListener('abort', onAbort, { once: true });
    request.end();
  });
}

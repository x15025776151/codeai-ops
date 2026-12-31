import {
  containerLogScript,
  createArchiveMarker,
  createListMarker,
  parseContainerListOutput,
  resolveContainerLogPath,
  validateGrepPattern,
  EXEC_OUTPUT_LIMIT,
  type ContainerLogResult,
} from './containerLogScript.js';
import { DockerHttpError, dockerRequest, JSON_LIMIT, TRUNCATED_MARKER, type DockerConnection } from './dockerHttp.js';

const EXEC_START_LIMIT = 256 * 1024;
const EXEC_TIMEOUT_MS = 15_000;

/** Decodes the Docker log stream: multiplexed 8-byte headers when the container has no TTY, raw text otherwise. */
export function demuxDockerLogStream(raw: Buffer, tty: boolean): { stdout: string; stderr: string } {
  if (tty) return { stdout: raw.toString('utf8'), stderr: '' };
  if (!raw.length) return { stdout: '', stderr: '' };
  const frames: Array<{ type: number; payload: Buffer }> = [];
  let offset = 0;
  while (offset + 8 <= raw.length) {
    const type = raw[offset];
    const size = raw.readUInt32BE(offset + 4);
    if ((type !== 1 && type !== 2) || raw[offset + 1] !== 0 || raw[offset + 2] !== 0 || raw[offset + 3] !== 0) {
      return { stdout: raw.toString('utf8'), stderr: '' };
    }
    const start = offset + 8;
    if (start + size > raw.length) break;
    frames.push({ type, payload: raw.subarray(start, start + size) });
    offset = start + size;
  }
  if (!frames.length) return { stdout: raw.toString('utf8'), stderr: '' };
  const stdout = Buffer.concat(frames.filter(frame => frame.type === 1).map(frame => frame.payload)).toString('utf8');
  const stderr = Buffer.concat(frames.filter(frame => frame.type === 2).map(frame => frame.payload)).toString('utf8');
  return { stdout, stderr };
}

export type DockerLogFileTarget = { containerId: string; containerName: string; path: string; mode?: 'tail' | 'grep'; pattern?: string };

/** 经 Docker Engine API 受限 exec 读取容器内日志文件：目录列举，文件 tail 或按字面量 grep。 */
export async function readDockerContainerLogFile(conn: DockerConnection, target: DockerLogFileTarget, allowedEntries: readonly string[]): Promise<ContainerLogResult> {
  const mode = target.mode ?? 'tail';
  const pattern = mode === 'grep' ? validateGrepPattern(target.pattern ?? '') : undefined;
  const resolved = resolveContainerLogPath(allowedEntries, target.path);
  const marker = createListMarker();
  const archiveMarker = createArchiveMarker();
  const script = containerLogScript(resolved.entry, resolved.listing, mode, marker, {
    format: resolved.format,
    hasMember: resolved.member !== undefined,
    archiveMarker,
  });
  const cmd = [
    '/bin/sh', '-c', script, 'sh', resolved.scriptPath,
    ...(pattern !== undefined ? [pattern] : []),
    ...(resolved.member !== undefined ? [resolved.member] : []),
  ];
  const created = await dockerRequest(conn, {
    method: 'POST',
    pathSuffix: `/containers/${encodeURIComponent(target.containerId)}/exec`,
    body: JSON.stringify({ AttachStdout: true, AttachStderr: true, Tty: false, Cmd: cmd }),
    maxBytes: JSON_LIMIT,
  });
  let execId: string | undefined;
  try {
    const parsed = JSON.parse(created.body.toString('utf8')) as { Id?: unknown };
    execId = typeof parsed.Id === 'string' && parsed.Id ? parsed.Id : undefined;
  } catch { /* handled below */ }
  if (!execId) throw new Error('Docker exec 创建响应缺少 Id');

  let started;
  try {
    started = await dockerRequest(conn, {
      method: 'POST',
      pathSuffix: `/exec/${encodeURIComponent(execId)}/start`,
      body: JSON.stringify({ Detach: false, Tty: false }),
      maxBytes: EXEC_START_LIMIT,
      timeoutMs: EXEC_TIMEOUT_MS,
    });
  } catch (error) {
    if (error instanceof DockerHttpError) {
      if (error.status === 409) throw new Error(`容器 "${target.containerName}" 未运行，无法 exec 读取容器内文件`);
      if (error.status === 404) throw new Error(`容器或 exec 不存在（HTTP 404）：${target.containerName}`);
      if (error.status === 500 && /executable file not found|no such file/i.test(error.message) && /\/bin\/sh/.test(error.message)) {
        throw new Error(`容器 "${target.containerName}" 缺少 /bin/sh（可能是 distroless 镜像），无法 exec 读取日志文件`);
      }
    }
    throw error;
  }

  const raw = started.truncated ? started.body.subarray(0, started.body.length - TRUNCATED_MARKER.length) : started.body;
  const { stdout, stderr } = demuxDockerLogStream(raw, false);
  if (!stdout && stderr) throw new Error(stderr.trim().slice(0, 1000));
  const listed = parseContainerListOutput(stdout, marker, archiveMarker);
  if (listed) return { kind: 'files', files: listed.files, source: listed.source };
  const truncated = started.truncated || stdout.length > EXEC_OUTPUT_LIMIT;
  const text = `${stdout.slice(-EXEC_OUTPUT_LIMIT)}${stderr ? `\n[STDERR]\n${stderr.slice(-2048)}` : ''}`;
  return { kind: 'log', text, truncated };
}

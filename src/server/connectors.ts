import { createHash } from 'node:crypto';
import { Client, type ClientChannel } from 'ssh2';
import type { Project, ToolInput } from '../shared/contracts.js';
import { findRemoteCollector } from './collectors/index.js';
import { SSH_COLLECTION_TIMEOUT_MS, type SecretStore } from './collectors/connection.js';

export { openResourceConnection, formatRemoteFailure, type SecretStore } from './collectors/connection.js';
export { publicResource, validateResource } from './collectors/resourceMeta.js';
export { globToRegExp, hostCommand, logEntryMatches, logStaticRoot, shellQuote } from './collectors/ssh.js';

function forward(ssh: Client, target: { host: string; port: number }, signal: AbortSignal) {
  return new Promise<ClientChannel>((resolve, reject) => {
    signal.throwIfAborted();
    const abort = () => reject(new Error('SSH forwarding timed out or was cancelled'));
    signal.addEventListener('abort', abort, { once: true });
    ssh.forwardOut('127.0.0.1', 0, target.host, target.port, (err, stream) => {
      signal.removeEventListener('abort', abort);
      if (err) reject(err);
      else if (signal.aborted) stream.destroy();
      else resolve(stream);
    });
  });
}
export async function readSshHostFingerprint(host: string, port: number, signal: AbortSignal) {
  signal.throwIfAborted();
  const ssh = new Client();
  let fingerprint = '';
  return await new Promise<string>((resolve, reject) => {
    const finish = () => {
      signal.removeEventListener('abort', abort);
      clearTimeout(timer);
      ssh.destroy();
    };
    const abort = () => { finish(); reject(new Error('读取 SSH 主机指纹已取消')); };
    const timer = setTimeout(() => { finish(); reject(new Error('读取 SSH 主机指纹超时')); }, 7000);
    signal.addEventListener('abort', abort, { once: true });
    ssh.once('error', error => {
      if (fingerprint) { finish(); resolve(fingerprint); }
      else { finish(); reject(error); }
    });
    ssh.once('close', () => {
      if (fingerprint) { finish(); resolve(fingerprint); }
      else { finish(); reject(new Error('无法读取 SSH 主机密钥')); }
    });
    ssh.connect({ host, port, username: 'ops-fingerprint-probe', readyTimeout: 5000,
      hostVerifier: (key: Buffer) => {
        fingerprint = `SHA256:${createHash('sha256').update(key).digest('base64').replace(/=+$/, '')}`;
        setTimeout(() => ssh.destroy(), 0);
        return true;
      },
    });
  });
}
export async function collectRemote(project: Project, input: ToolInput, secrets: SecretStore, parent: AbortSignal) {
  const resource = project.resources.find(entry => entry.id === input.resourceId);
  if (!resource) throw new Error('Resource does not belong to this project');
  const collector = findRemoteCollector(resource, input.operation);
  if (!collector) throw new Error('Resource does not support this operation');
  const signal = AbortSignal.any([parent, AbortSignal.timeout(SSH_COLLECTION_TIMEOUT_MS)]);
  return collector.collect(project, input, secrets, signal);
}

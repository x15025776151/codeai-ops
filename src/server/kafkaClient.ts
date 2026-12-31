import { randomBytes } from 'node:crypto';
import net from 'node:net';
import tls from 'node:tls';
import kafkajs, { type ISocketFactoryArgs, type Kafka as KafkaClient, type SASLOptions } from 'kafkajs';
const { ConfigResourceTypes, Kafka } = kafkajs;
import {
  KAFKA_PEEK_DEFAULT_LIMIT,
  KAFKA_PEEK_KEY_MAX_BYTES,
  KAFKA_PEEK_MAX_HEADERS,
  KAFKA_PEEK_MAX_LIMIT,
  KAFKA_PEEK_VALUE_MAX_BYTES,
  type Project,
  type Resource,
} from '../shared/contracts.js';
import { leaseSsh, localForward, type Host, type SecretStore } from './collectors/connection.js';
import { redact } from './redaction.js';

export type KafkaResource = Extract<Resource, { kind: 'kafka' }>;

export interface KafkaReadonlyAdmin {
  describeCluster(): Promise<{
    brokers: Array<{ nodeId: number; host: string; port: number }>;
    controller: number | null;
    clusterId: string;
  }>;
  listTopics(): Promise<string[]>;
  fetchTopicMetadata(options: { topics: string[] }): Promise<{
    topics: Array<{
      name: string;
      partitions: Array<{
        partitionErrorCode: number;
        partitionId: number;
        leader: number;
        replicas: number[];
        isr: number[];
        offlineReplicas?: number[];
      }>;
    }>;
  }>;
  fetchTopicOffsets(topic: string): Promise<Array<{ partition: number; offset: string; high: string; low: string }>>;
  describeTopicConfigs(topic: string): Promise<Array<{ name: string; value: string | null; isDefault: boolean; isSensitive: boolean }>>;
  listGroups(): Promise<{ groups: Array<{ groupId: string; protocolType: string }> }>;
  describeGroups(groupIds: string[]): Promise<{
    groups: Array<{
      groupId: string;
      state: string;
      protocolType: string;
      protocol: string;
      members: Array<{ memberId: string; clientId: string; clientHost: string }>;
    }>;
  }>;
  fetchOffsets(options: { groupId: string; resolveOffsets?: boolean }): Promise<Array<{
    topic: string;
    partitions: Array<{ partition: number; offset: string; metadata: string | null }>;
  }>>;
}

export type KafkaPeekOptions = {
  topic: string;
  partition?: number;
  kafkaOffset?: string;
  limit?: number;
};

export type KafkaPeekedMessage = {
  offset: string;
  timestamp: string | null;
  key: string | null;
  headers: Record<string, string>;
  value: string | null;
  valueBytes: number;
  truncated: boolean;
  binary: boolean;
};

export type KafkaPeekResult = {
  topic: string;
  partition: number;
  lowWatermark: string;
  highWatermark: string;
  startOffset: string;
  messages: KafkaPeekedMessage[];
};

const silentLogCreator = () => () => undefined;

function buildTlsOptions(resource: KafkaResource): tls.ConnectionOptions | false {
  if (!resource.tls) return false;
  return {
    rejectUnauthorized: !resource.insecureTls,
    ...(resource.caCert ? { ca: [resource.caCert] } : {}),
  };
}

function buildSaslOptions(resource: KafkaResource, secret: string | undefined): SASLOptions | undefined {
  if (resource.auth === 'none') return undefined;
  if (!resource.username || !secret) throw new Error('Kafka SASL 认证缺少用户名或密码，请到环境配置中检查');
  return {
    mechanism: resource.auth,
    username: resource.username,
    password: secret,
  };
}

async function openKafkaRuntime(
  project: Project,
  resource: KafkaResource,
  secret: string | undefined,
  secrets: SecretStore,
  signal: AbortSignal,
): Promise<{ kafka: KafkaClient; close: () => void }> {
  signal.throwIfAborted();
  const ssl = buildTlsOptions(resource);
  const sasl = buildSaslOptions(resource, secret);
  const brokers = resource.brokers.map(entry => `${entry.host}:${entry.port}`);

  if (!resource.via) {
    const kafka = new Kafka({
      clientId: 'codeai-ops-desk',
      brokers,
      ssl,
      ...(sasl ? { sasl } : {}),
      connectionTimeout: 5_000,
      requestTimeout: 10_000,
      retry: { retries: 1, initialRetryTime: 200 },
      logCreator: silentLogCreator,
    });
    return { kafka, close: () => undefined };
  }

  const jump = project.resources.find((entry): entry is Host => entry.kind === 'ssh' && entry.id === resource.via);
  if (!jump) throw new Error('所选 SSH 跳板机不存在，请重新选择');
  const lease = await leaseSsh(jump, await secrets.get(jump.id), signal);
  const forwards = new Set<net.Server>();
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    for (const server of forwards) if (server.listening) server.close();
    forwards.clear();
    lease.release();
  };

  const socketFactory = ({ host, port, ssl: socketSsl, onConnect }: ISocketFactoryArgs) => {
    const rawSocket = new net.Socket();
    const outSocket = socketSsl
      ? tls.connect({
        socket: rawSocket,
        servername: net.isIP(host) ? undefined : host,
        ...(typeof socketSsl === 'object' ? socketSsl : {}),
      }, onConnect)
      : rawSocket;

    void localForward(lease.client, { host, port }, signal).then(forward => {
      if (closed || rawSocket.destroyed) {
        forward.server.close();
        return;
      }
      forwards.add(forward.server);
      const releaseForward = () => {
        forwards.delete(forward.server);
        if (forward.server.listening) forward.server.close();
      };
      rawSocket.once('close', releaseForward);
      if (socketSsl) rawSocket.connect(forward.port, forward.host);
      else rawSocket.connect(forward.port, forward.host, onConnect);
    }).catch(error => {
      outSocket.destroy(error instanceof Error ? error : new Error(String(error)));
    });
    return outSocket;
  };

  const kafka = new Kafka({
    clientId: 'codeai-ops-desk',
    brokers,
    ssl,
    ...(sasl ? { sasl } : {}),
    socketFactory,
    connectionTimeout: 8_000,
    requestTimeout: 12_000,
    retry: { retries: 1, initialRetryTime: 200 },
    logCreator: silentLogCreator,
  });
  return { kafka, close };
}

/** 仅暴露只读 Admin 操作面，从类型与运行时双层阻断 topic/group 写操作。 */
export async function withKafkaAdmin<T>(
  project: Project,
  resource: KafkaResource,
  secret: string | undefined,
  secrets: SecretStore,
  signal: AbortSignal,
  fn: (admin: KafkaReadonlyAdmin) => Promise<T>,
): Promise<T> {
  const runtime = await openKafkaRuntime(project, resource, secret, secrets, signal);
  const admin = runtime.kafka.admin();
  const onAbort = () => { void admin.disconnect().catch(() => undefined); };
  signal.addEventListener('abort', onAbort, { once: true });
  try {
    await admin.connect();
    signal.throwIfAborted();
    const readonlyAdmin: KafkaReadonlyAdmin = {
      describeCluster: () => admin.describeCluster(),
      listTopics: () => admin.listTopics(),
      fetchTopicMetadata: options => admin.fetchTopicMetadata(options),
      fetchTopicOffsets: topic => admin.fetchTopicOffsets(topic),
      async describeTopicConfigs(topic: string) {
        const res = await admin.describeConfigs({
          includeSynonyms: false,
          resources: [{ type: ConfigResourceTypes.TOPIC, name: topic }],
        });
        const entries = res.resources[0]?.configEntries ?? [];
        return entries.map(entry => ({
          name: entry.configName,
          value: entry.configValue ?? null,
          isDefault: Boolean(entry.isDefault),
          isSensitive: Boolean(entry.isSensitive),
        }));
      },
      listGroups: () => admin.listGroups(),
      describeGroups: groupIds => admin.describeGroups(groupIds),
      fetchOffsets: options => admin.fetchOffsets(options),
    };
    return await fn(readonlyAdmin);
  } finally {
    signal.removeEventListener('abort', onAbort);
    await admin.disconnect().catch(() => undefined);
    runtime.close();
  }
}

/** 将 Kafka Buffer 安全格式化为脱敏文本或二进制摘要。 */
export function formatPeekBuffer(raw: Buffer | null | undefined, maxBytes: number): {
  text: string | null;
  bytes: number;
  truncated: boolean;
  binary: boolean;
} {
  if (raw === null || raw === undefined) return { text: null, bytes: 0, truncated: false, binary: false };
  const bytes = raw.length;
  const truncated = bytes > maxBytes;
  const slice = truncated ? raw.subarray(0, maxBytes) : raw;
  let controlCount = 0;
  for (let index = 0; index < slice.length; index++) {
    const byte = slice[index];
    if (byte === 0 || (byte < 32 && byte !== 9 && byte !== 10 && byte !== 13)) controlCount += 1;
  }
  const binary = slice.length > 0 && (controlCount / slice.length > 0.1 || slice.includes(0));
  if (binary) {
    const hexPreview = slice.subarray(0, 32).toString('hex');
    return { text: `[BINARY ${bytes} bytes, hex: ${hexPreview}${bytes > 32 ? '...' : ''}]`, bytes, truncated, binary: true };
  }
  const decoded = redact(slice.toString('utf8'));
  return { text: truncated ? `${decoded}\n[TRUNCATED]` : decoded, bytes, truncated, binary: false };
}

export function formatPeekMessage(message: {
  offset: string;
  timestamp?: string;
  key?: Buffer | null;
  value?: Buffer | null;
  headers?: Record<string, Buffer | string | Array<Buffer | string> | undefined>;
}): KafkaPeekedMessage {
  const keyInfo = formatPeekBuffer(message.key, KAFKA_PEEK_KEY_MAX_BYTES);
  const valueInfo = formatPeekBuffer(message.value, KAFKA_PEEK_VALUE_MAX_BYTES);
  const headers: Record<string, string> = {};
  if (message.headers) {
    let count = 0;
    for (const [headerKey, rawVal] of Object.entries(message.headers)) {
      if (count >= KAFKA_PEEK_MAX_HEADERS) break;
      const single = Array.isArray(rawVal) ? rawVal[0] : rawVal;
      if (single === undefined) continue;
      const buf = Buffer.isBuffer(single) ? single : Buffer.from(String(single), 'utf8');
      headers[headerKey] = formatPeekBuffer(buf, 256).text ?? '';
      count += 1;
    }
  }
  const tsNum = message.timestamp ? Number(message.timestamp) : Number.NaN;
  const timestamp = Number.isFinite(tsNum) && tsNum > 0 ? new Date(tsNum).toISOString() : null;
  return {
    offset: message.offset,
    timestamp,
    key: keyInfo.text,
    headers,
    value: valueInfo.text,
    valueBytes: valueInfo.bytes,
    truncated: valueInfo.truncated || keyInfo.truncated,
    binary: valueInfo.binary,
  };
}

/** 受限只读消息抽样：autoCommit=false 绝不提交 offset，按指定 offset 或最新 N 条读取后立即断开。 */
export async function peekKafkaMessages(
  project: Project,
  resource: KafkaResource,
  secret: string | undefined,
  secrets: SecretStore,
  options: KafkaPeekOptions,
  signal: AbortSignal,
): Promise<KafkaPeekResult> {
  const limit = Math.max(1, Math.min(KAFKA_PEEK_MAX_LIMIT, Math.floor(options.limit ?? KAFKA_PEEK_DEFAULT_LIMIT)));
  const runtime = await openKafkaRuntime(project, resource, secret, secrets, signal);
  const admin = runtime.kafka.admin();
  let consumer: ReturnType<KafkaClient['consumer']> | undefined;
  const onAbort = () => {
    void consumer?.disconnect().catch(() => undefined);
    void admin.disconnect().catch(() => undefined);
  };
  signal.addEventListener('abort', onAbort, { once: true });
  try {
    await admin.connect();
    signal.throwIfAborted();
    const offsets = await admin.fetchTopicOffsets(options.topic);
    if (!offsets.length) throw new Error(`Topic「${options.topic}」没有任何分区`);

    const chosen = options.partition !== undefined
      ? offsets.find(entry => entry.partition === options.partition)
      : offsets.find(entry => BigInt(entry.high) > BigInt(entry.low)) ?? offsets[0];
    if (!chosen) {
      throw new Error(`Topic「${options.topic}」不存在分区 ${options.partition}（可用分区：${offsets.map(entry => entry.partition).join(', ')}）`);
    }

    const low = BigInt(chosen.low);
    const high = BigInt(chosen.high);
    if (high <= low) {
      return {
        topic: options.topic,
        partition: chosen.partition,
        lowWatermark: chosen.low,
        highWatermark: chosen.high,
        startOffset: chosen.low,
        messages: [],
      };
    }

    let startOffset: bigint;
    if (options.kafkaOffset !== undefined) {
      const requested = BigInt(options.kafkaOffset);
      if (requested < low || requested >= high) {
        throw new Error(`offset ${options.kafkaOffset} 超出分区 ${chosen.partition} 有效范围 [${low.toString()}, ${(high - 1n).toString()}]`);
      }
      startOffset = requested;
    } else {
      const candidate = high - BigInt(limit);
      startOffset = candidate > low ? candidate : low;
    }
    const endOffset = startOffset + BigInt(limit) < high ? startOffset + BigInt(limit) : high;
    const targetCount = Number(endOffset - startOffset);

    await admin.disconnect().catch(() => undefined);

    const groupId = `ops-desk-peek-${randomBytes(6).toString('hex')}`;
    consumer = runtime.kafka.consumer({
      groupId,
      sessionTimeout: 10_000,
      rebalanceTimeout: 10_000,
      maxBytesPerPartition: 256 * 1024,
      maxWaitTimeInMs: 1_000,
    });
    await consumer.connect();
    await consumer.subscribe({ topic: options.topic, fromBeginning: false });

    const messages: KafkaPeekedMessage[] = [];
    const seenOffsets = new Set<string>();
    const activeConsumer = consumer;

    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const done = (error?: unknown) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (error) reject(error instanceof Error ? error : new Error(String(error)));
        else resolve();
      };
      const timer = setTimeout(() => done(), 10_000);
      signal.addEventListener('abort', () => done(new Error('Kafka 消息抽样已取消或超时')), { once: true });

      activeConsumer.on(activeConsumer.events.GROUP_JOIN, event => {
        const assigned = event.payload.memberAssignment[options.topic] ?? [];
        const toPause = assigned.filter(part => part !== chosen.partition);
        if (toPause.length) activeConsumer.pause([{ topic: options.topic, partitions: toPause }]);
        if (assigned.includes(chosen.partition)) {
          activeConsumer.seek({ topic: options.topic, partition: chosen.partition, offset: startOffset.toString() });
        }
      });

      void activeConsumer.run({
        autoCommit: false,
        eachBatchAutoResolve: false,
        eachBatch: async ({ batch }) => {
          if (settled || batch.partition !== chosen.partition) return;
          for (const msg of batch.messages) {
            const current = BigInt(msg.offset);
            if (current < startOffset) continue;
            if (current >= endOffset) { done(); return; }
            if (!seenOffsets.has(msg.offset)) {
              seenOffsets.add(msg.offset);
              messages.push(formatPeekMessage(msg));
            }
            if (messages.length >= targetCount || current >= endOffset - 1n) {
              done();
              return;
            }
          }
        },
      }).catch(done);
    });

    messages.sort((a, b) => (BigInt(a.offset) < BigInt(b.offset) ? -1 : BigInt(a.offset) > BigInt(b.offset) ? 1 : 0));
    return {
      topic: options.topic,
      partition: chosen.partition,
      lowWatermark: chosen.low,
      highWatermark: chosen.high,
      startOffset: startOffset.toString(),
      messages,
    };
  } finally {
    signal.removeEventListener('abort', onAbort);
    await consumer?.disconnect().catch(() => undefined);
    await admin.disconnect().catch(() => undefined);
    runtime.close();
  }
}

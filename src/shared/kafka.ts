import { z } from 'zod';
import { DEFAULT_ENVIRONMENT, environmentName, host, name, port } from './schemaPrimitives.js';

export const KAFKA_AUTH_MECHANISMS = ['none', 'plain', 'scram-sha-256', 'scram-sha-512'] as const;
export type KafkaAuthMechanism = typeof KAFKA_AUTH_MECHANISMS[number];

export const KAFKA_MAX_TOPICS = 100;
export const KAFKA_MAX_GROUPS = 100;
export const KAFKA_MAX_DESCRIBED_GROUPS = 30;
export const KAFKA_MAX_GROUP_TOPICS = 20;
export const KAFKA_PEEK_DEFAULT_LIMIT = 5;
export const KAFKA_PEEK_MAX_LIMIT = 20;
export const KAFKA_PEEK_VALUE_MAX_BYTES = 4096;
export const KAFKA_PEEK_KEY_MAX_BYTES = 512;
export const KAFKA_PEEK_MAX_HEADERS = 20;

const kafkaBroker = z.object({ host, port }).strict();

export const kafkaResourceInput = z.object({
  kind: z.literal('kafka'),
  name,
  environment: environmentName.default(DEFAULT_ENVIRONMENT),
  brokers: z.array(kafkaBroker).min(1).max(20)
    .refine(list => new Set(list.map(entry => `${entry.host}:${entry.port}`)).size === list.length, { message: 'Broker 地址不能重复' }),
  auth: z.enum(KAFKA_AUTH_MECHANISMS).default('none'),
  username: name.optional(),
  tls: z.boolean().default(false),
  insecureTls: z.boolean().optional(),
  caCert: z.string().trim().max(16384).optional(),
  via: z.uuid().optional(),
  allowPeek: z.boolean().default(true),
}).strict().superRefine((value, ctx) => {
  if (value.auth !== 'none' && !value.username) {
    ctx.addIssue({ code: 'custom', path: ['username'], message: '启用 SASL 认证时必须填写用户名' });
  }
});

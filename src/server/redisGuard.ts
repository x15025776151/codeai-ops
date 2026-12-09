/** Allowlisted read-only Redis commands with per-command bounds; supplementary to a read-only ACL account. */
import { REDIS_READ_COMMANDS } from '../shared/contracts.js';

export type RedisReadPlan = { command: string; args: string[] };
export interface RedisLike {
  call(command: string, ...args: string[]): Promise<unknown>;
}

export const REDIS_VALUE_PREVIEW_BYTES = 4096;
const MAX_INPUT = 2048;
const MAX_PATTERN = 256;
const MAX_SCAN_COUNT = 200;
const MAX_KEYS = 20;
const MAX_RANGE_SPAN = 100;
const MAX_SLOWLOG = 50;
const COMMANDS = new Set<string>(REDIS_READ_COMMANDS);

export function tokenizeRedisCommand(source: string): string[] {
  const tokens: string[] = [];
  let token = '';
  let hasToken = false;
  let quote: '"' | "'" | null = null;
  let escaped = false;
  for (const char of source) {
    if (escaped) { token += char; hasToken = true; escaped = false; continue; }
    if (char === '\\' && quote !== "'") { escaped = true; continue; }
    if (quote) {
      if (char === quote) quote = null;
      else { token += char; hasToken = true; }
      continue;
    }
    if (char === '"' || char === "'") { quote = char; hasToken = true; continue; }
    if (/\s/.test(char)) {
      if (hasToken) { tokens.push(token); token = ''; hasToken = false; }
      continue;
    }
    token += char;
    hasToken = true;
  }
  if (escaped) throw new Error('Redis command ends with an unfinished escape');
  if (quote) throw new Error('Redis command has an unterminated quote');
  if (hasToken) tokens.push(token);
  return tokens;
}

export function guardRedisReadCommand(source: string): RedisReadPlan {
  const trimmed = source.trim();
  if (!trimmed) throw new Error('Enter one read-only Redis command');
  if (trimmed.length > MAX_INPUT) throw new Error(`Redis command is too long (${MAX_INPUT} characters max)`);
  if (/[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(trimmed)) throw new Error('Control characters are not allowed');
  const tokens = tokenizeRedisCommand(trimmed);
  const [rawCommand, ...args] = tokens;
  const command = rawCommand.toUpperCase();
  if (!COMMANDS.has(command)) {
    throw new Error(`Redis command not allowed: ${command}. Allowed: ${REDIS_READ_COMMANDS.join(', ')}. Use SCAN instead of KEYS; HGETALL/SMEMBERS and other unbounded dumps are rejected.`);
  }
  if (args.some(arg => arg.length === 0)) throw new Error('Redis arguments must not be empty');
  return { command, args: validateRedisReadArgs(command, args) };
}

function positiveInt(value: string, label: string, max: number) {
  if (!/^\d+$/.test(value)) throw new Error(`${label} must be a non-negative integer`);
  const number = Number(value);
  if (number < 1 || number > max) throw new Error(`${label} must be between 1 and ${max}`);
  return number;
}

function nonNegativeInt(value: string, label: string) {
  if (!/^\d+$/.test(value)) throw new Error(`${label} must be a non-negative integer`);
  return Number(value);
}

function requirePattern(value: string) {
  if (value.length > MAX_PATTERN) throw new Error(`MATCH pattern is too long (${MAX_PATTERN} characters max)`);
  if (/[\x00-\x1f]/.test(value)) throw new Error('Control characters are not allowed');
}

function scanOptions(args: string[], from: number) {
  if ((args.length - from) % 2 !== 0) throw new Error('SCAN options must be MATCH <pattern> and/or COUNT <n>');
  for (let index = from; index < args.length; index += 2) {
    const option = args[index].toUpperCase();
    if (option === 'MATCH') {
      requirePattern(args[index + 1]);
      args[index] = 'MATCH';
    } else if (option === 'COUNT') {
      positiveInt(args[index + 1], 'COUNT', MAX_SCAN_COUNT);
      args[index] = 'COUNT';
    } else {
      throw new Error('SCAN options must be MATCH <pattern> and/or COUNT <n>');
    }
  }
}

function validateRedisReadArgs(command: string, args: string[]): string[] {
  const exact = (count: number) => {
    if (args.length !== count) throw new Error(`${command} expects ${count} argument${count === 1 ? '' : 's'}`);
  };
  switch (command) {
    case 'GET': exact(1); return args;
    case 'MGET':
      if (args.length < 1 || args.length > MAX_KEYS) throw new Error(`MGET accepts 1-${MAX_KEYS} keys`);
      return args;
    case 'GETRANGE': {
      exact(3);
      const start = nonNegativeInt(args[1], 'start');
      const end = nonNegativeInt(args[2], 'end');
      if (end < start || end - start + 1 > REDIS_VALUE_PREVIEW_BYTES) {
        throw new Error(`GETRANGE range must be at most ${REDIS_VALUE_PREVIEW_BYTES} bytes`);
      }
      return args;
    }
    case 'TYPE':
    case 'TTL':
    case 'PTTL':
    case 'STRLEN':
    case 'HLEN':
    case 'LLEN':
    case 'SCARD':
    case 'ZCARD':
    case 'XLEN':
      exact(1);
      return args;
    case 'DBSIZE':
      exact(0);
      return args;
    case 'EXISTS':
      if (args.length < 1 || args.length > MAX_KEYS) throw new Error(`EXISTS accepts 1-${MAX_KEYS} keys`);
      return args;
    case 'HGET':
      exact(2);
      return args;
    case 'HMGET':
      if (args.length < 2 || args.length > MAX_KEYS + 1) throw new Error(`HMGET accepts one key and 1-${MAX_KEYS} fields`);
      return args;
    case 'SISMEMBER':
    case 'ZSCORE':
      exact(2);
      return args;
    case 'LRANGE':
    case 'ZRANGE': {
      const withScores = command === 'ZRANGE' && args.length === 4;
      if (args.length !== 3 && !withScores) {
        throw new Error(`${command} expects key start stop${command === 'ZRANGE' ? ' [WITHSCORES]' : ''}`);
      }
      const start = nonNegativeInt(args[1], 'start');
      const stop = nonNegativeInt(args[2], 'stop');
      if (stop < start || stop - start + 1 > MAX_RANGE_SPAN) throw new Error(`Range span must be between 0 and ${MAX_RANGE_SPAN} elements`);
      if (withScores) {
        if (args[3].toUpperCase() !== 'WITHSCORES') throw new Error('ZRANGE option must be WITHSCORES');
        args[3] = 'WITHSCORES';
      }
      return args;
    }
    case 'SCAN':
    case 'HSCAN':
    case 'SSCAN':
    case 'ZSCAN': {
      const optionStart = command === 'SCAN' ? 1 : 2;
      if (args.length < optionStart) throw new Error(`${command} expects ${command === 'SCAN' ? 'a cursor' : 'a key and cursor'}`);
      if (!/^\d+$/.test(args[optionStart - 1])) throw new Error('SCAN cursor must be a non-negative integer');
      scanOptions(args, optionStart);
      return args;
    }
    case 'XRANGE': {
      if (args.length !== 5) throw new Error('XRANGE expects key start end COUNT <n>');
      const id = /^(?:-|\+|\d+(?:-\d+)?)$/;
      if (!id.test(args[1]) || !id.test(args[2])) throw new Error('XRANGE start/end must be -, +, or a stream ID');
      if (args[3].toUpperCase() !== 'COUNT') throw new Error('XRANGE requires COUNT');
      positiveInt(args[4], 'COUNT', 50);
      args[3] = 'COUNT';
      return args;
    }
    case 'SLOWLOG': {
      if (args.length < 1 || args.length > 2 || args[0].toUpperCase() !== 'GET') throw new Error('SLOWLOG only supports GET [count]');
      args[0] = 'GET';
      if (args.length === 2) positiveInt(args[1], 'SLOWLOG count', MAX_SLOWLOG);
      return args;
    }
    case 'MEMORY': {
      if (args.length !== 2 && args.length !== 4) throw new Error('MEMORY only supports USAGE <key> [SAMPLES n]');
      if (args[0].toUpperCase() !== 'USAGE') throw new Error('MEMORY only supports USAGE');
      args[0] = 'USAGE';
      if (args.length === 4) {
        if (args[2].toUpperCase() !== 'SAMPLES') throw new Error('MEMORY option must be SAMPLES');
        positiveInt(args[3], 'SAMPLES', 1000);
        args[2] = 'SAMPLES';
      }
      return args;
    }
    default:
      throw new Error(`Redis command not allowed: ${command}`);
  }
}

async function boundedString(redis: RedisLike, key: string) {
  const type = String(await redis.call('TYPE', key));
  if (type !== 'string') return { key, type };
  const length = Number(await redis.call('STRLEN', key));
  if (length <= REDIS_VALUE_PREVIEW_BYTES) return { key, type, length, value: await redis.call('GET', key) };
  return { key, type, length, truncated: true, preview: await redis.call('GETRANGE', key, '0', String(REDIS_VALUE_PREVIEW_BYTES - 1)) };
}

async function boundedField(redis: RedisLike, key: string, field: string) {
  const length = Number(await redis.call('HSTRLEN', key, field));
  if (length > REDIS_VALUE_PREVIEW_BYTES) return { key, field, length, truncated: true };
  return { key, field, length, value: await redis.call('HGET', key, field) };
}

export async function executeRedisRead(redis: RedisLike, plan: RedisReadPlan): Promise<unknown> {
  switch (plan.command) {
    case 'GET':
      return { command: 'GET', values: [await boundedString(redis, plan.args[0])] };
    case 'MGET':
      return { command: 'MGET', values: await Promise.all(plan.args.map(key => boundedString(redis, key))) };
    case 'HGET':
      return { command: 'HGET', values: [await boundedField(redis, plan.args[0], plan.args[1])] };
    case 'HMGET': {
      const [key, ...fields] = plan.args;
      return { command: 'HMGET', values: await Promise.all(fields.map(field => boundedField(redis, key, field))) };
    }
    default:
      return { command: plan.command, args: plan.args, result: await redis.call(plan.command, ...plan.args) };
  }
}

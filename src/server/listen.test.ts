import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import express from 'express';
import { listenWithFallback, startupErrorMessage } from './listen.js';

function occupy(port: number): Promise<net.Server> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolve(server));
  });
}

function close(server: net.Server | undefined): Promise<void> {
  if (!server) return Promise.resolve();
  return new Promise(resolve => server.close(() => resolve()));
}

test('端口被占用且窗口内未释放时以 EADDRINUSE 拒绝', async () => {
  const blocker = await occupy(0);
  const occupiedPort = (blocker.address() as net.AddressInfo).port;
  try {
    await assert.rejects(
      listenWithFallback(express(), { host: '127.0.0.1', startPort: occupiedPort, allowIncrement: false, retryWindowMs: 60, retryIntervalMs: 10 }),
      (error: NodeJS.ErrnoException) => error.code === 'EADDRINUSE',
    );
  } finally { await close(blocker); }
});

test('旧实例在重试窗口内释放端口后能在同一端口启动', async () => {
  const blocker = await occupy(0);
  const occupiedPort = (blocker.address() as net.AddressInfo).port;
  setTimeout(() => { void close(blocker); }, 30);
  const { server } = await listenWithFallback(express(), { host: '127.0.0.1', startPort: occupiedPort, allowIncrement: false, retryWindowMs: 1000, retryIntervalMs: 10 });
  try {
    assert.equal((server.address() as net.AddressInfo).port, occupiedPort);
  } finally { await close(server); }
});

test('允许递增时回退到下一个可用端口', async () => {
  const blocker = await occupy(0);
  const basePort = (blocker.address() as net.AddressInfo).port;
  try {
    const { server, port } = await listenWithFallback(express(), { host: '127.0.0.1', startPort: basePort, allowIncrement: true, retryWindowMs: 0, retryIntervalMs: 10 });
    try { assert.notEqual(port, basePort); } finally { await close(server); }
  } finally { await close(blocker); }
});

test('端口占用的启动错误信息包含端口与处理建议', () => {
  const error = Object.assign(new Error('listen EADDRINUSE'), { code: 'EADDRINUSE' });
  const message = startupErrorMessage(error, '127.0.0.1', 38771);
  assert.match(message, /127\.0\.0\.1:38771/);
  assert.match(message, /已被占用/);
});

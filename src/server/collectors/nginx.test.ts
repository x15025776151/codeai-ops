import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Resource } from '../../shared/contracts.js';
import { buildNginxCommand } from './nginx.js';

const nginx = {
  id: 'ng', kind: 'nginx', name: 'edge', environment: 'default', host: '10.0.0.5', port: 22, username: 'ops',
  fingerprint: `SHA256:${'a'.repeat(43)}`, stubStatusPort: 8090, stubStatusPath: '/stub_status',
  logFiles: ['/var/log/nginx/access.log', '/var/log/nginx/error.log'], nginxBinary: 'nginx',
} as Extract<Resource, { kind: 'nginx' }>;

test('nginx_status takes no argument and includes version and master process', () => {
  const command = buildNginxCommand(nginx, 'nginx_status', undefined);
  assert.match(command, /nginx -v 2>&1/);
  assert.match(command, /pgrep -a -x nginx/);
  assert.throws(() => buildNginxCommand(nginx, 'nginx_status', 'config'), /takes no argument/);
});

test('nginx_read config and build take no target', () => {
  assert.match(buildNginxCommand(nginx, 'nginx_read', 'config'), /nginx -T 2>&1 \| head -n 400/);
  assert.match(buildNginxCommand(nginx, 'nginx_read', 'build'), /nginx -V 2>&1$/);
  assert.throws(() => buildNginxCommand(nginx, 'nginx_read', 'config extra'), /takes no target/);
});

test('stub_status uses the configured port and path', () => {
  const command = buildNginxCommand(nginx, 'nginx_read', 'stub_status');
  assert.match(command, /curl -sS -m 5 -i -- 'http:\/\/127\.0\.0\.1:8090\/stub_status'/);
  assert.throws(() => buildNginxCommand({ ...nginx, stubStatusPort: undefined }, 'nginx_read', 'stub_status'), /stub_status 未配置/);
});

test('grep recipes require an allowlisted path and a safe pattern', () => {
  const command = buildNginxCommand(nginx, 'nginx_read', 'grep_error /var/log/nginx/error.log upstream timed out');
  assert.match(command, /grep -F -n -i -m 50 -- 'upstream timed out'/);
  assert.throws(() => buildNginxCommand(nginx, 'nginx_read', 'grep_error /etc/passwd root'), /Log path not allowed/);
  assert.throws(() => buildNginxCommand(nginx, 'nginx_read', 'grep_error /var/log/nginx/error.log'), /grep_error expects/);
  assert.throws(() => buildNginxCommand(nginx, 'nginx_read', 'grep_error /var/log/nginx/error.log a;rm -rf /'), /Invalid grep pattern/);
});

test('unknown recipes and non-nginx operations are rejected', () => {
  assert.throws(() => buildNginxCommand(nginx, 'nginx_read', 'reload'), /Unknown nginx_read recipe/);
  assert.throws(() => buildNginxCommand(nginx, 'nginx_read', ''), /nginx_read requires a recipe/);
  assert.throws(() => buildNginxCommand(nginx, 'host_read', 'processes'), /nginx_status and nginx_read only/);
});

test('nginx grep supports rotated compressed logs and archive::member paths', () => {
  const withDir = { ...nginx, logFiles: ['/var/log/nginx'] };
  const gz = buildNginxCommand(withDir, 'nginx_read', 'grep_access /var/log/nginx/access.log.1.gz 502');
  assert.match(gz, /gzip -dc/);
  const zip = buildNginxCommand(withDir, 'nginx_read', 'grep_error /var/log/nginx/rotated.zip::error.log timeout');
  assert.match(zip, /'error\.log'/);
  assert.match(zip, /unzip -p/);
  assert.throws(() => buildNginxCommand(withDir, 'nginx_read', 'grep_error /var/log/nginx/error.log::a timeout'), /Archive member syntax "::" is only supported/);
  assert.throws(() => buildNginxCommand(withDir, 'nginx_read', 'grep_error /var/log/nginx/rotated.zip::../x timeout'), /Invalid archive member path/);
});

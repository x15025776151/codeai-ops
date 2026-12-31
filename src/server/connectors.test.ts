import assert from 'node:assert/strict';
import { test } from 'node:test';
import { resourceInput } from '../shared/contracts.js';
import type { Resource, ToolInput } from '../shared/contracts.js';
import { collectionTimeoutMs, formatRemoteFailure, globToRegExp, hostCommand, logEntryMatches, logStaticRoot, shellQuote } from './connectors.js';

const host: Extract<Resource, { kind: 'ssh' }> = {
  id: '11111111-1111-4111-8111-111111111111', kind: 'ssh', name: 'host', host: '127.0.0.1', port: 22, username: 'ops',
  fingerprint: `SHA256:${'a'.repeat(43)}`,
  logs: ['/var/log/opsdemo/app.log', '/var/log/nginx', '/var/log/app-*.log'],
  units: ['api.service'],
  environment: 'default',
};
const command = (operation: ToolInput['operation'], argument?: string) => hostCommand(host, { operation, ...(argument === undefined ? {} : { argument }) });

test('host_read recipes build fixed read-only commands', () => {
  assert.match(command('host_read', 'processes'), /ps -eo/);
  assert.match(command('host_read', 'sockets'), /ss -lntup/);
  assert.match(command('host_read', 'disk'), /df -hP/);
  assert.match(command('host_read', 'memory'), /free -m/);
  assert.match(command('host_read', 'load'), /uptime/);
  assert.match(command('host_read', 'sysinfo'), /uname -a/);
  assert.match(command('host_read', 'docker_ps'), /docker ps --no-trunc/);
  assert.match(command('host_read', 'docker_stats'), /docker stats --no-stream/);
  assert.match(command('host_read', 'systemd_status api.service'), /systemctl status --no-pager -l 'api\.service'/);
  assert.match(command('host_read', 'journal api.service'), /journalctl .* -u 'api\.service'/);
  assert.match(command('host_read', 'docker_logs api-1'), /docker logs --tail 80 --timestamps 'api-1'/);
  assert.match(command('host_read', 'http_probe 8080/health'), /'http:\/\/127\.0\.0\.1:8080\/health'/);
  assert.match(command('host_read', 'list_logs'), /sort -u/);
  assert.match(command('host_read', 'list_logs'), /for f in \/var\/log\/app-\*\.log; do/);
  assert.match(command('host_status'), /uptime/);
});

test('log matches exact files, directory roots and globs', () => {
  assert.match(command('log_tail', '/var/log/opsdemo/app.log'), /tail -c 8192 -- "\$r"/);
  assert.match(command('log_tail', '/var/log/nginx/access.log'), /readlink -f/);
  assert.match(command('log_tail', '/var/log/app-2024.log'), /'\/var\/log'\|'\/var\/log'\/\*/);
  assert.throws(() => command('log_tail', '/var/log/app-2024.txt'), /Log path not allowed/);
  assert.throws(() => command('log_tail', '/etc/passwd'), /Log path not allowed/);
  assert.throws(() => command('log_tail', '/var/log/../etc/passwd'), /Invalid log path/);
});

test('glob matching does not cross path separators', () => {
  assert.ok(globToRegExp('/var/log/*.log').test('/var/log/a.log'));
  assert.ok(!globToRegExp('/var/log/*.log').test('/var/log/sub/a.log'));
  assert.ok(globToRegExp('/var/log/app-?.log').test('/var/log/app-1.log'));
  assert.equal(logStaticRoot('/var/log/nginx/*.log'), '/var/log/nginx');
  assert.equal(logStaticRoot('/var/log/*/*.log'), '/var/log');
  assert.ok(logEntryMatches('/var/log/nginx', '/var/log/nginx/access.log'));
  assert.ok(!logEntryMatches('/var/log/nginx', '/var/log/nginx2/access.log'));
});

test('rejects unsafe or unknown recipe arguments', () => {
  assert.throws(() => command('host_read', 'systemd_status nginx; id'), /Invalid systemd unit/);
  assert.throws(() => command('host_read', 'systemd_status --help'), /Invalid systemd unit/);
  assert.throws(() => command('host_read', 'docker_logs --help'), /Invalid container name/);
  assert.throws(() => command('host_read', 'http_probe 8080@evil'), /http_probe expects/);
  assert.throws(() => command('host_read', 'http_probe 0'), /Invalid port/);
  assert.throws(() => command('host_read', 'http_probe 70000'), /Invalid port/);
  assert.throws(() => command('host_read', 'grep_log /var/log/opsdemo/app.log \'; rm -rf /'), /Invalid argument characters/);
  assert.throws(() => command('host_read', 'nope'), /Unknown host_read recipe/);
  assert.throws(() => command('host_read', 'processes extra'), /takes no target/);
  assert.throws(() => command('host_read', 'grep_log /etc/passwd x'), /Log path not allowed/);
  assert.throws(() => shellQuote("a'b"), /Invalid argument characters/);
});

test('log_tail and journal_tail reject unconfigured targets with actionable errors', () => {
  assert.throws(() => command('log_tail', '/etc/passwd'), /Configured log entries: \/var\/log\/opsdemo\/app\.log/);
  assert.throws(() => command('journal_tail', 'other.service'), /Configured units: api\.service/);
  assert.throws(() => command('database_status'), /not supported on SSH hosts/);
});

test('remote failures report the exit code and stderr', () => {
  assert.equal(formatRemoteFailure(3, 'not a regular file: /x'), 'Remote command exited 3: not a regular file: /x');
  assert.equal(formatRemoteFailure(null, ''), 'Remote command exited unknown');
});

test('log guard hints at list_logs when path is not a regular file', () => {
  assert.match(command('log_tail', '/var/log/opsdemo/app.log'), /not a regular file: \$f\. Use host_read list_logs to see configured log files that exist, then retry with a concrete existing file path/);
  assert.match(command('log_tail', '/var/log/app-2024.log'), /Use host_read list_logs to see configured log files that exist/);
  assert.match(command('log_tail', '/var/log/nginx/access.log'), /Use host_read list_logs to see configured log files that exist/);
});

test('host_read suggests recipes when given a path', () => {
  assert.throws(() => command('host_read', '/data04/newapi/'), /takes a recipe name, not a path.*host_read list_logs.*log_tail/);
});

test('log_tail lists files when given a configured directory, grep_log still rejects it', () => {
  const tail = command('log_tail', '/var/log/nginx');
  assert.match(tail, /if \[ -d "\$r" \]; then echo 'directory listing; retry log_tail with a concrete file path/);
  assert.match(tail, /find "\$r" -maxdepth 1 -type f/);
  assert.doesNotMatch(command('host_read', 'grep_log /var/log/nginx error'), /\[ -d "\$r" \]/);
});

test('log configuration accepts files, directories and globs only', () => {
  const config = { kind: 'ssh', name: 'host', host: 'example.com', port: 22, username: 'ops', fingerprint: `SHA256:${'a'.repeat(43)}` };
  assert.ok(resourceInput.parse({ ...config, logs: ['/var/log/nginx/*.log', '/var/log/app/'] }));
  assert.throws(() => resourceInput.parse({ ...config, logs: ['/var/log/../etc/passwd'] }));
  assert.throws(() => resourceInput.parse({ ...config, logs: ['/var/log/app log'] }));
  assert.throws(() => resourceInput.parse({ ...config, logs: ['/var/log/a;b'] }));
});

test('redis accepts optional username and an isolated db slot', () => {
  const legacy = resourceInput.parse({ kind: 'redis', name: 'cache', host: 'redis', port: 6379 });
  assert.equal(legacy.kind === 'redis' && legacy.mode, 'standalone');
  assert.ok(resourceInput.parse({ kind: 'redis', name: 'cache', host: 'redis', port: 6379, db: 3 }));
  assert.ok(resourceInput.parse({ kind: 'redis', name: 'cache', host: 'redis', port: 6379, username: 'app', db: 9999 }));
  assert.throws(() => resourceInput.parse({ kind: 'redis', name: 'cache', host: 'redis', port: 6379, db: -1 }));
  assert.throws(() => resourceInput.parse({ kind: 'redis', name: 'cache', host: 'redis', port: 6379, db: 10000 }));
  assert.throws(() => resourceInput.parse({ kind: 'redis', name: 'cache', host: 'redis', port: 6379, db: 1.5 }));
});

test('redis cluster accepts multiple unique seed nodes and rejects standalone fields', () => {
  const parsed = resourceInput.parse({
    kind: 'redis', mode: 'cluster', name: 'cache', username: 'reader', environment: 'prod',
    seeds: [{ host: '10.0.0.11', port: 7000 }, { host: '10.0.0.12', port: 7000 }],
  });
  assert.equal(parsed.kind === 'redis' && parsed.mode, 'cluster');
  assert.ok(resourceInput.parse({ kind: 'redis', mode: 'cluster', name: 'cache', seeds: [{ host: 'redis', port: 6379 }] }));
  assert.throws(() => resourceInput.parse({ kind: 'redis', mode: 'cluster', name: 'cache', seeds: [] }));
  assert.throws(() => resourceInput.parse({ kind: 'redis', mode: 'cluster', name: 'cache', seeds: [{ host: 'redis', port: 6379 }, { host: 'redis', port: 6379 }] }), /重复/);
  assert.throws(() => resourceInput.parse({ kind: 'redis', mode: 'cluster', name: 'cache', seeds: [{ host: 'redis', port: 6379 }], db: 0 }));
  assert.throws(() => resourceInput.parse({ kind: 'redis', mode: 'cluster', name: 'cache', seeds: [{ host: 'redis', port: 6379 }], host: 'redis', port: 6379 }));
  assert.throws(() => resourceInput.parse({ kind: 'redis', mode: 'cluster', name: 'cache', seeds: [{ host: 'bad host', port: 6379 }] }));
  assert.throws(() => resourceInput.parse({ kind: 'redis', mode: 'cluster', name: 'cache', seeds: [{ host: 'redis', port: 70000 }] }));
  assert.throws(() => resourceInput.parse({ kind: 'redis', mode: 'cluster', name: 'cache', host: 'redis', port: 6379 }));
});

test('mysql still requires a username', () => {
  assert.throws(() => resourceInput.parse({ kind: 'mysql', name: 'orders', host: 'mysql', port: 3306, database: 'orders' }));
});

test('grep_log uses a literal pattern and tail_log reuses log restrictions', () => {
  assert.match(command('host_read', 'grep_log /var/log/opsdemo/app.log ERROR'), /grep -F -n -i -m 50 -- 'ERROR'/);
  assert.match(command('host_read', 'tail_log /var/log/nginx/access.log'), /readlink -f/);
  const empty = hostCommand({ ...host, logs: [] }, { operation: 'host_read', argument: 'list_logs' });
  assert.match(empty, /No log entries configured/);
});

test('ssh log_tail and grep_log support compressed logs and archive::member syntax while rejecting unsafe members', () => {
  const gzTail = command('log_tail', '/var/log/nginx/access.log.1.gz');
  assert.match(gzTail, /readlink -f/);
  assert.match(gzTail, /gzip -dc/);
  const zipMember = command('host_read', 'grep_log /var/log/nginx/bundle.zip::sub/error.log 502');
  assert.match(zipMember, /'sub\/error\.log'/);
  assert.match(zipMember, /unzip -p/);
  assert.throws(() => command('log_tail', '/var/log/nginx/access.log::a.log'), /Archive member syntax "::" is only supported/);
  assert.throws(() => command('log_tail', '/var/log/nginx/access.log.gz::a.log'), /Archive member syntax "::" is only supported/);
  assert.throws(() => command('log_tail', '/var/log/nginx/bundle.zip::../etc/passwd'), /Invalid archive member path/);
  assert.throws(() => command('log_tail', '/var/log/nginx/bundle.zip::*.log'), /Invalid archive member path/);
  assert.throws(() => command('log_tail', '/etc/secret.zip::a.log'), /Log path not allowed/);
});

test('collectionTimeoutMs grants dedicated wall-clock budget to sql_chunked_query', () => {
  const prevSql = process.env.CODEAI_OPS_SQL_TIMEOUT_MS;
  const prevChunked = process.env.CODEAI_OPS_SQL_CHUNKED_TIMEOUT_MS;
  try {
    delete process.env.CODEAI_OPS_SQL_TIMEOUT_MS;
    delete process.env.CODEAI_OPS_SQL_CHUNKED_TIMEOUT_MS;
    assert.equal(collectionTimeoutMs({ kind: 'mysql' }, 'sql_chunked_query'), 300_000);
    assert.equal(collectionTimeoutMs({ kind: 'postgresql' }, 'sql_chunked_query'), 300_000);
    assert.equal(collectionTimeoutMs({ kind: 'mysql' }, 'sql_query'), 90_000);
    assert.equal(collectionTimeoutMs({ kind: 'ssh' }, 'host_read'), 60_000);

    process.env.CODEAI_OPS_SQL_CHUNKED_TIMEOUT_MS = '420000';
    assert.equal(collectionTimeoutMs({ kind: 'mysql' }, 'sql_chunked_query'), 420_000);
  } finally {
    if (prevSql === undefined) delete process.env.CODEAI_OPS_SQL_TIMEOUT_MS;
    else process.env.CODEAI_OPS_SQL_TIMEOUT_MS = prevSql;
    if (prevChunked === undefined) delete process.env.CODEAI_OPS_SQL_CHUNKED_TIMEOUT_MS;
    else process.env.CODEAI_OPS_SQL_CHUNKED_TIMEOUT_MS = prevChunked;
  }
});

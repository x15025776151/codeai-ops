import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { access, mkdtemp, mkdir, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { gzipSync } from 'node:zlib';
import type { Resource } from '../shared/contracts.js';
import { hostCommand } from './collectors/ssh.js';
import { buildNginxCommand } from './collectors/nginx.js';
import {
  containerLogScript,
  createArchiveMarker,
  createListMarker,
  parseContainerListOutput,
  resolveContainerLogPath,
} from './containerLogScript.js';
import {
  buildCompressedReadScript,
  detectLogFormat,
  isArchiveFormat,
} from './logArchive.js';
import { parseLogTarget, shellQuote, validateArchiveMember } from './logGuard.js';

const exec = promisify(execFile);

async function runSh(script: string, args: string[] = [], env?: NodeJS.ProcessEnv) {
  return exec('/bin/sh', ['-c', script, 'sh', ...args], { env: env ?? process.env, maxBuffer: 1024 * 1024 });
}

async function runShResult(script: string, args: string[] = [], env?: NodeJS.ProcessEnv) {
  try {
    const { stdout, stderr } = await runSh(script, args, env);
    return { code: 0, stdout, stderr };
  } catch (error) {
    const err = error as { code?: number; stdout?: string; stderr?: string };
    return { code: typeof err.code === 'number' ? err.code : 1, stdout: err.stdout ?? '', stderr: err.stderr ?? '' };
  }
}

async function findExecutable(name: string): Promise<string | undefined> {
  const dirs = (process.env.PATH ?? '/usr/bin:/bin').split(path.delimiter).filter(Boolean);
  for (const dir of dirs) {
    const candidate = path.join(dir, name);
    try { await access(candidate); return candidate; } catch { /* continue */ }
  }
  return undefined;
}

/** 构造不含 python3 的受限 PATH 目录，验证原生 CLI 兜底链路。 */
async function createNoPythonBinDir(root: string): Promise<string> {
  const binDir = path.join(root, 'no-python-bin');
  await mkdir(binDir, { recursive: true });
  const tools = ['sh', 'gzip', 'zcat', 'bzip2', 'bzcat', 'xz', 'xzcat', 'unzip', 'tar', 'awk', 'grep', 'tail', 'head', 'sort', 'stat', 'wc', 'tr', 'cat', 'readlink', 'dirname', 'basename', 'find', 'cut'];
  for (const tool of tools) {
    const found = await findExecutable(tool);
    if (found) await symlink(found, path.join(binDir, tool));
  }
  return binDir;
}

test('detectLogFormat classifies compound tar suffixes before single-file suffixes', () => {
  assert.equal(detectLogFormat('/var/log/app.log'), 'plain');
  assert.equal(detectLogFormat('/var/log/app.log.1.gz'), 'gz');
  assert.equal(detectLogFormat('/var/log/app.LOG.GZ'), 'gz');
  assert.equal(detectLogFormat('/var/log/app.bz2'), 'bz2');
  assert.equal(detectLogFormat('/var/log/app.xz'), 'xz');
  assert.equal(detectLogFormat('/var/log/bundle.zip'), 'zip');
  assert.equal(detectLogFormat('/var/log/bundle.ZIP'), 'zip');
  assert.equal(detectLogFormat('/var/log/bundle.tar.gz'), 'tar.gz');
  assert.equal(detectLogFormat('/var/log/bundle.tgz'), 'tar.gz');
  assert.equal(detectLogFormat('/var/log/bundle.tar.bz2'), 'tar.bz2');
  assert.equal(detectLogFormat('/var/log/bundle.tbz2'), 'tar.bz2');
  assert.equal(detectLogFormat('/var/log/bundle.tar.xz'), 'tar.xz');
  assert.equal(detectLogFormat('/var/log/bundle.txz'), 'tar.xz');
  assert.equal(isArchiveFormat('zip'), true);
  assert.equal(isArchiveFormat('tar.gz'), true);
  assert.equal(isArchiveFormat('gz'), false);
  assert.equal(isArchiveFormat('plain'), false);
});

test('parseLogTarget and validateArchiveMember enforce safe member paths', () => {
  assert.deepEqual(parseLogTarget('/var/log/app.log'), { filePath: '/var/log/app.log' });
  assert.deepEqual(parseLogTarget('/var/log/bundle.zip::sub/app-2026-12-31T10:20:30.log'), {
    filePath: '/var/log/bundle.zip',
    member: 'sub/app-2026-12-31T10:20:30.log',
  });
  assert.deepEqual(parseLogTarget('/var/log/bundle.tar.gz::./app.log'), {
    filePath: '/var/log/bundle.tar.gz',
    member: './app.log',
  });
  for (const bad of ['', '../etc/passwd', 'a/../b.log', '/abs.log', 'dir/', '-rf', 'a//b', 'a::b', 'a*b.log', 'a?b.log', 'a[0].log', 'a;id', 'a b.log', 'a\nb.log', '.', './', 'a/./b', 'x'.repeat(513)]) {
    assert.throws(() => validateArchiveMember(bad), /Invalid archive member path/, `expected reject for "${bad}"`);
  }
  assert.throws(() => parseLogTarget('/var/log/a.zip::b::c'), /Invalid log path/);
  assert.throws(() => parseLogTarget('::a.log'), /Invalid log path/);
});

test('end-to-end real shell execution covers .gz, .bz2, .xz, .zip, .tar.gz in both python3 and CLI-fallback modes', async () => {
  const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'ops-archive-test-')));
  const logDir = path.join(dir, 'logs');
  await mkdir(logDir, { recursive: true });
  try {
    const sampleLines = Array.from({ length: 70 }, (_, i) => `2026-12-31T10:00:${String(i).padStart(2, '0')}Z ${i % 2 === 0 ? 'ERROR' : 'INFO'} req=${i} upstream timeout`).join('\n') + '\n';
    const tailText = 'first line\nsecond line\nTHIRD ERROR TAIL_MARKER\n';

    // 1. .gz
    const gzPath = path.join(logDir, 'app.log.1.gz');
    await writeFile(gzPath, gzipSync(Buffer.from(sampleLines)));

    // 2. .bz2 & .xz & .zip & .tar.gz & .tgz & empty.zip & corrupt.gz (generated via python3 standard library)
    const pyBin = await findExecutable('python3');
    assert.ok(pyBin, 'python3 is required on test machine to synthesize archive fixtures');
    await exec(pyBin, ['-c', `
import bz2, lzma, io, tarfile, zipfile, os, sys
d = sys.argv[1]
sample = sys.argv[2].encode()
tail_txt = sys.argv[3].encode()
with bz2.open(os.path.join(d, 'app.log.bz2'), 'wb') as f: f.write(tail_txt)
with lzma.open(os.path.join(d, 'app.log.xz'), 'wb') as f: f.write(tail_txt)
with zipfile.ZipFile(os.path.join(d, 'single.zip'), 'w', zipfile.ZIP_DEFLATED) as z:
  z.writestr('only.log', tail_txt)
with zipfile.ZipFile(os.path.join(d, 'multi.zip'), 'w', zipfile.ZIP_DEFLATED) as z:
  z.writestr('sub/', b'')
  z.writestr('app.log', b'info start\\nWARN retry\\n')
  z.writestr('sub/error.log', b'line1 ok\\nline2 FATAL db_down\\n')
with zipfile.ZipFile(os.path.join(d, 'empty.zip'), 'w', zipfile.ZIP_DEFLATED) as z:
  z.writestr('emptydir/', b'')
with tarfile.open(os.path.join(d, 'single.tgz'), 'w:gz') as tf:
  ti = tarfile.TarInfo('service.log')
  ti.size = len(tail_txt)
  tf.addfile(ti, io.BytesIO(tail_txt))
with tarfile.open(os.path.join(d, 'multi.tar.gz'), 'w:gz') as tf:
  for name, body in [('./app.log', b'ok\\nERROR tar_hit_1\\n'), ('sub/gc.log', b'gc pause 200ms\\n')]:
    ti = tarfile.TarInfo(name)
    ti.size = len(body)
    tf.addfile(ti, io.BytesIO(body))
with open(os.path.join(d, 'corrupt.gz'), 'wb') as f: f.write(b'not-a-gzip-file')
with open(os.path.join(d, 'corrupt.zip'), 'wb') as f: f.write(b'not-a-zip-file')
`, logDir, sampleLines, tailText]);

    const sshHost: Extract<Resource, { kind: 'ssh' }> = {
      id: '11111111-1111-4111-8111-111111111111', kind: 'ssh', name: 'h', host: '127.0.0.1', port: 22, username: 'ops',
      fingerprint: `SHA256:${'a'.repeat(43)}`, logs: [logDir], units: [], environment: 'default',
    };
    const nginxRes: Extract<Resource, { kind: 'nginx' }> = {
      id: '22222222-2222-4222-8222-222222222222', kind: 'nginx', name: 'n', host: '127.0.0.1', port: 22, username: 'ops',
      fingerprint: `SHA256:${'a'.repeat(43)}`, logFiles: [logDir], nginxBinary: 'nginx', environment: 'default',
    };

    const noPyBin = await createNoPythonBinDir(dir);
    const modes: Array<{ name: string; env: NodeJS.ProcessEnv }> = [
      { name: 'python3', env: process.env },
      { name: 'cli-fallback', env: { ...process.env, PATH: noPyBin } },
    ];

    for (const { name, env } of modes) {
      // .gz tail & grep (caps at 50 matches? sample has 35 ERROR lines, 70 timeout lines -> max 50)
      const gzTail = await runSh(hostCommand(sshHost, { operation: 'log_tail', argument: gzPath }), [], env);
      assert.match(gzTail.stdout, /req=69/, `${name}: .gz tail`);

      const gzGrep = await runSh(hostCommand(sshHost, { operation: 'host_read', argument: `grep_log ${gzPath} upstream timeout` }), [], env);
      const gzMatches = gzGrep.stdout.trim().split('\n');
      assert.equal(gzMatches.length, 50, `${name}: .gz grep max 50 matches`);
      assert.match(gzMatches[0], /^1:/, `${name}: .gz grep includes line numbers`);

      const gzNoMatch = await runShResult(hostCommand(sshHost, { operation: 'host_read', argument: `grep_log ${gzPath} NEVER_EXISTS_TOKEN` }), [], env);
      assert.equal(gzNoMatch.code, 0, `${name}: .gz grep no match exits 0`);
      assert.equal(gzNoMatch.stdout, '', `${name}: .gz grep no match empty stdout`);

      // .bz2 & .xz
      if (name === 'python3' || await findExecutable('bzip2')) {
        const bz2Tail = await runSh(hostCommand(sshHost, { operation: 'log_tail', argument: path.join(logDir, 'app.log.bz2') }), [], env);
        assert.match(bz2Tail.stdout, /TAIL_MARKER/, `${name}: .bz2 tail`);
      }
      if (name === 'python3' || await findExecutable('xz')) {
        const xzGrep = await runSh(hostCommand(sshHost, { operation: 'host_read', argument: `grep_log ${path.join(logDir, 'app.log.xz')} tail_marker` }), [], env);
        assert.match(xzGrep.stdout, /^3:THIRD ERROR TAIL_MARKER/, `${name}: .xz case-insensitive grep`);
      }

      // Single-file .zip & .tgz auto-read
      const singleZip = path.join(logDir, 'single.zip');
      const zipTail = await runSh(hostCommand(sshHost, { operation: 'log_tail', argument: singleZip }), [], env);
      assert.match(zipTail.stdout, /TAIL_MARKER/, `${name}: single .zip auto tail`);
      const zipGrep = await runSh(hostCommand(sshHost, { operation: 'host_read', argument: `grep_log ${singleZip} error` }), [], env);
      assert.match(zipGrep.stdout, /^3:THIRD ERROR TAIL_MARKER/, `${name}: single .zip auto grep`);

      const singleTgz = path.join(logDir, 'single.tgz');
      const tgzTail = await runSh(hostCommand(sshHost, { operation: 'log_tail', argument: singleTgz }), [], env);
      assert.match(tgzTail.stdout, /TAIL_MARKER/, `${name}: single .tgz auto tail`);

      // Multi-file .zip listing + member read/grep
      const multiZip = path.join(logDir, 'multi.zip');
      const zipList = await runSh(hostCommand(sshHost, { operation: 'log_tail', argument: multiZip }), [], env);
      assert.match(zipList.stdout, /archive listing;/, `${name}: multi .zip header`);
      assert.match(zipList.stdout, new RegExp(`${multiZip.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}::app\\.log`), `${name}: lists app.log`);
      assert.match(zipList.stdout, new RegExp(`${multiZip.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}::sub/error\\.log`), `${name}: lists sub/error.log`);
      assert.doesNotMatch(zipList.stdout, /sub\/\n/, `${name}: excludes directory entries`);

      const zipMemberGrep = await runSh(hostCommand(sshHost, { operation: 'host_read', argument: `grep_log ${multiZip}::sub/error.log fatal` }), [], env);
      assert.match(zipMemberGrep.stdout, /^2:line2 FATAL db_down/, `${name}: multi .zip member grep`);

      // Multi-file .tar.gz listing + ./app.log member read
      const multiTar = path.join(logDir, 'multi.tar.gz');
      const tarList = await runSh(hostCommand(sshHost, { operation: 'log_tail', argument: multiTar }), [], env);
      assert.match(tarList.stdout, /::\.\/app\.log/, `${name}: multi .tar.gz lists ./app.log`);
      const tarMember = await runSh(hostCommand(sshHost, { operation: 'host_read', argument: `grep_log ${multiTar}::./app.log tar_hit_1` }), [], env);
      assert.match(tarMember.stdout, /^2:ERROR tar_hit_1/, `${name}: multi .tar.gz member grep`);

      // Nginx grep_error on .gz and .zip::member
      const ngGz = await runSh(buildNginxCommand(nginxRes, 'nginx_read', `grep_error ${gzPath} upstream timeout`), [], env);
      assert.match(ngGz.stdout, /req=0 upstream timeout/, `${name}: nginx .gz grep`);
      const ngZip = await runSh(buildNginxCommand(nginxRes, 'nginx_read', `grep_error ${multiZip}::sub/error.log db_down`), [], env);
      assert.match(ngZip.stdout, /^2:line2 FATAL db_down/, `${name}: nginx .zip::member grep`);

      // Container script (Docker/K8s) multi-file .zip listing & explicit member via argv
      const listMarker = createListMarker();
      const archiveMarker = createArchiveMarker();
      const resolvedMulti = resolveContainerLogPath([logDir], multiZip);
      const listScript = containerLogScript(resolvedMulti.entry, resolvedMulti.listing, 'tail', listMarker, {
        format: resolvedMulti.format, hasMember: false, archiveMarker,
      });
      const containerListRes = await runSh(listScript, [resolvedMulti.scriptPath], env);
      const parsedListing = parseContainerListOutput(containerListRes.stdout, listMarker, archiveMarker);
      assert.equal(parsedListing?.source, 'archive', `${name}: container detects archive listing`);
      assert.deepEqual(parsedListing?.files, [`${multiZip}::app.log`, `${multiZip}::sub/error.log`], `${name}: container archive entries`);

      const resolvedMember = resolveContainerLogPath([logDir], `${multiZip}::sub/error.log`);
      const grepScript = containerLogScript(resolvedMember.entry, resolvedMember.listing, 'grep', listMarker, {
        format: resolvedMember.format, hasMember: true, archiveMarker,
      });
      const containerGrepRes = await runSh(grepScript, [resolvedMember.scriptPath, 'db_down', resolvedMember.member!], env);
      assert.match(containerGrepRes.stdout, /^2:line2 FATAL db_down/, `${name}: container archive::member grep`);

      // Error handling: empty archive, missing member, corrupt archives
      const emptyRes = await runShResult(hostCommand(sshHost, { operation: 'log_tail', argument: path.join(logDir, 'empty.zip') }), [], env);
      assert.notEqual(emptyRes.code, 0, `${name}: empty zip fails`);
      assert.match(emptyRes.stderr, /no regular files/, `${name}: empty zip error`);

      const missingMemberRes = await runShResult(hostCommand(sshHost, { operation: 'log_tail', argument: `${multiZip}::nope.log` }), [], env);
      assert.notEqual(missingMemberRes.code, 0, `${name}: missing member fails`);
      assert.match(missingMemberRes.stderr, /archive member not found/, `${name}: missing member error`);

      const corruptGzRes = await runShResult(hostCommand(sshHost, { operation: 'log_tail', argument: path.join(logDir, 'corrupt.gz') }), [], env);
      assert.notEqual(corruptGzRes.code, 0, `${name}: corrupt .gz fails`);

      const corruptZipRes = await runShResult(hostCommand(sshHost, { operation: 'log_tail', argument: path.join(logDir, 'corrupt.zip') }), [], env);
      assert.notEqual(corruptZipRes.code, 0, `${name}: corrupt .zip fails`);
    }

    // Security & budget boundaries: compressed file size cap, decompressed tail cap, symlink escape, zero temp files
    const bigGz = path.join(logDir, 'big.log.gz');
    await writeFile(bigGz, gzipSync(Buffer.from('A'.repeat(200_000))));
    const overCompressedScript = `f=${shellQuote(bigGz)}; r="$f"; ${buildCompressedReadScript({
      format: 'gz', mode: 'tail', tailBytes: 8192, tailLines: 0, displayVar: 'f', listLimit: 80, listHeader: 'h', maxCompressedBytes: 100,
    })}`;
    const overCompressed = await runShResult(overCompressedScript);
    assert.notEqual(overCompressed.code, 0);
    assert.match(overCompressed.stderr, /exceeds 1MB limit/);

    const overDecompressedScript = `f=${shellQuote(bigGz)}; r="$f"; ${buildCompressedReadScript({
      format: 'gz', mode: 'tail', tailBytes: 8192, tailLines: 0, displayVar: 'f', listLimit: 80, listHeader: 'h', maxDecompressedBytes: 50_000,
    })}`;
    const overDecompressed = await runShResult(overDecompressedScript);
    assert.notEqual(overDecompressed.code, 0);
    assert.equal(overDecompressed.stdout, '');
    assert.match(overDecompressed.stderr, /use grep with a keyword instead/);

    // Symlink escape out of allowed root is rejected before any decompression
    const outsideFile = path.join(dir, 'outside.log.gz');
    await writeFile(outsideFile, gzipSync(Buffer.from('SECRET_OUTSIDE\n')));
    const escapeLink = path.join(logDir, 'escape.log.gz');
    await symlink(outsideFile, escapeLink);
    const escapeRes = await runShResult(hostCommand(sshHost, { operation: 'log_tail', argument: escapeLink }));
    assert.equal(escapeRes.code, 4);
    assert.match(escapeRes.stderr, /outside configured root/);

    // Missing decompressor returns clear 127 error when neither python3 nor unzip exists
    const emptyBin = path.join(dir, 'empty-bin');
    await mkdir(emptyBin, { recursive: true });
    for (const tool of ['sh', 'stat', 'wc', 'tr', 'readlink', 'dirname', 'basename']) {
      const found = await findExecutable(tool);
      if (found) await symlink(found, path.join(emptyBin, tool));
    }
    const missingTool = await runShResult(
      hostCommand(sshHost, { operation: 'log_tail', argument: path.join(logDir, 'single.zip') }),
      [],
      { ...process.env, PATH: emptyBin },
    );
    assert.equal(missingTool.code, 127);
    assert.match(missingTool.stderr, /neither python3 nor unzip is installed/);

    // Verify no temporary files were written into logDir during read-only operations
    const afterEntries = (await readdir(logDir)).sort();
    assert.deepEqual(afterEntries, [
      'app.log.1.gz', 'app.log.bz2', 'app.log.xz', 'big.log.gz',
      'corrupt.gz', 'corrupt.zip', 'empty.zip', 'escape.log.gz',
      'multi.tar.gz', 'multi.zip', 'single.tgz', 'single.zip',
    ]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

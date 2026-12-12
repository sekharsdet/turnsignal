import { describe, it, expect } from 'vitest';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import path from 'node:path';

const bin = path.resolve(__dirname, '../dist/bin.js');

function run(args: string[], env: Record<string, string> = {}): Promise<{ code: number | null; out: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [bin, ...args], {
      env: { ...process.env, TURNSIGNAL_TOKEN: '', REPORTEE_TOKEN: '', TURNSIGNAL_API_URL: '', REPORTEE_API_URL: '', ...env },
    });
    let out = '';
    child.stdout.on('data', (c) => (out += c));
    child.stderr.on('data', (c) => (out += c));
    child.on('close', (code) => resolve({ code, out }));
  });
}

describe('turnsignal run -- <command> (containers / Kubernetes)', () => {
  it('returns the test command exit code, whatever happens to the upload', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'ts-run-'));
    try {
      for (const code of [0, 1, 3]) {
        const r = await run(['run', '--dir', dir, '--', process.execPath, '-e', `process.exit(${code})`]);
        expect(r.code, r.out).toBe(code);
      }
      // With a token but an unreachable API: still the child's code, never a CI failure of our own.
      const r = await run(['run', '--dir', dir, '--', process.execPath, '-e', 'process.exit(1)'], {
        TURNSIGNAL_TOKEN: 'tsk_x', TURNSIGNAL_API_URL: 'http://127.0.0.1:9',
      });
      expect(r.code).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('passes arguments with spaces and quotes through unchanged', async () => {
    const r = await run(['run', '--', process.execPath, '-e', 'console.log(JSON.stringify(process.argv.slice(1)))', 'a b', 'say "hi"']);
    expect(r.code).toBe(0);
    expect(r.out).toContain('["a b","say \\"hi\\""]');
  });

  // Kubernetes stops a pod with SIGTERM: the test command must get it, and what the reporter saved
  // must still be uploaded before TurnSignal exits with the command's code.
  it.skipIf(process.platform === 'win32')('on SIGTERM: stops the test command, then uploads what was saved', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'ts-run-term-'));
    const marker = path.join(dir, 'child-got-sigterm');
    const line = (seq: number, payload: object) =>
      JSON.stringify({ runKey: 'k8s:uid', executionId: 'e1', jobId: 'j1', shardIndex: 1, shardTotal: 1, event: { id: randomUUID(), seq, ts: new Date().toISOString(), payload } });
    writeFileSync(path.join(dir, 'k8s_uid.shard1.e1.ndjson'), [line(0, { type: 'run_started', ci: { provider: 'kubernetes' }, git: {}, reporterVersion: 't', projects: [] }), line(1, { type: 'test_started', testKey: 'k', attempt: 0 })].join('\n') + '\n');
    const received: string[] = [];
    const srv = http.createServer((req, res) => {
      let b = '';
      req.on('data', (c) => (b += c));
      req.on('end', () => (received.push(`${req.url} ${b.length}`), res.writeHead(200).end('{}')));
    });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
    try {
      const child = spawn(process.execPath, [bin, 'run', '--dir', dir, '--', process.execPath, '-e', `process.on('SIGTERM', () => { require('fs').writeFileSync(${JSON.stringify(marker)}, 'x'); process.exit(143); }); console.log('ready'); setInterval(() => {}, 1000);`], {
        env: { ...process.env, TURNSIGNAL_TOKEN: 'tsk_test', TURNSIGNAL_API_URL: `http://127.0.0.1:${(srv.address() as AddressInfo).port}`, REPORTEE_TOKEN: '', REPORTEE_API_URL: '' },
      });
      await new Promise<void>((r) => child.stdout.on('data', (c) => String(c).includes('ready') && r()));
      child.kill('SIGTERM');
      const code = await new Promise<number | null>((r) => child.on('close', r));
      expect(code).toBe(143);
      expect(existsSync(marker)).toBe(true);
      expect(received.some((r) => r.startsWith('/v1/ingest'))).toBe(true);
    } finally {
      srv.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('explains usage without a command', async () => {
    const r = await run(['run']);
    expect(r.code).toBe(2);
    expect(r.out).toMatch(/usage: turnsignal run -- /);
  });
});

import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { doctor } from '../src/index.js';

const saved = { ...process.env };
afterEach(() => {
  for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
  Object.assign(process.env, saved);
});

const dir = () => mkdtempSync(path.join(os.tmpdir(), 'ts-doctor-'));
const check = (checks: { name: string; ok: boolean; detail: string }[], name: string) => checks.find((c) => c.name === name)!;

describe('turnsignal doctor', () => {
  it('never prints the proxy password (2026-10-25 audit)', async () => {
    process.env.HTTPS_PROXY = 'http://ci-user:s3cret-pass@127.0.0.1:9';
    const checks = await doctor({ dir: dir(), apiUrl: 'https://api.example.invalid', token: undefined });
    expect(JSON.stringify(checks)).not.toContain('s3cret-pass');
    expect(check(checks, 'API reachable').ok).toBe(false);
    expect(check(checks, 'API reachable').detail).toContain('(proxy: 127.0.0.1:9)');
  });

  it('warns when an Indexed Kubernetes Job has no shared run key, and when the branch is unknown', async () => {
    for (const k of Object.keys(process.env)) if (/^(GITHUB_|GITLAB_|CI$|CI_|TURNSIGNAL_|REPORTEE_|ARGO_|BUILDKITE|CIRCLE|JENKINS|BITBUCKET|TF_BUILD|SYSTEM_)/.test(k)) delete process.env[k];
    process.env.KUBERNETES_SERVICE_HOST = '10.0.0.1';
    process.env.JOB_COMPLETION_INDEX = '1';
    const cwd = process.cwd();
    process.chdir(dir()); // no .git here
    try {
      const warned = await doctor({ dir: dir() });
      expect(check(warned, 'CI and run')).toMatchObject({ ok: false });
      expect(check(warned, 'CI and run').detail).toContain('TURNSIGNAL_RUN_KEY');
      expect(check(warned, 'Branch and commit')).toMatchObject({ ok: false });

      process.env.TURNSIGNAL_RUN_KEY = 'job-uid-1';
      process.env.TURNSIGNAL_BRANCH = 'main';
      process.env.TURNSIGNAL_COMMIT = 'abc1234def';
      const fixed = await doctor({ dir: dir() });
      expect(check(fixed, 'CI and run')).toMatchObject({ ok: true, detail: 'kubernetes; run key job-uid-1' });
      expect(check(fixed, 'Branch and commit')).toMatchObject({ ok: true, detail: 'main @ abc1234' });
    } finally {
      process.chdir(cwd);
    }
  });
});

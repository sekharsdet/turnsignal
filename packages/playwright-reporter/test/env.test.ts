import { describe, it, expect } from 'vitest';
import { selectionArgs, detectCi, setting, shardWarning, apiUrlFor, DEFAULT_API_URL } from '../src/env.js';

describe('settings', () => {
  it('prefers TURNSIGNAL_* and falls back to the pre-release REPORTEE_* names', () => {
    expect(setting('TOKEN', { TURNSIGNAL_TOKEN: 'new', REPORTEE_TOKEN: 'old' })).toBe('new');
    expect(setting('TOKEN', { REPORTEE_TOKEN: 'old' })).toBe('old');
    expect(setting('TOKEN', { TURNSIGNAL_TOKEN: '' })).toBeUndefined();
  });

  it('ignores an invisible byte-order mark and surrounding whitespace (seen with tokens piped from PowerShell)', () => {
    expect(setting('TOKEN', { TURNSIGNAL_TOKEN: '\uFEFFtsk_abc\r\n' })).toBe('tsk_abc');
    expect(setting('TOKEN', { TURNSIGNAL_TOKEN: '  tsk_abc  ' })).toBe('tsk_abc');
    expect(setting('TOKEN', { TURNSIGNAL_TOKEN: '\uFEFF ' })).toBeUndefined();
  });
});

describe('job selection from the Playwright CLI (ADR-018)', () => {
  it('distinguishes matrix siblings but not shards of one job', () => {
    const chromium1 = selectionArgs(['node', 'playwright', 'test', '--project=chromium', '--shard=1/4']);
    const chromium2 = selectionArgs(['node', 'playwright', 'test', '--shard=2/4', '--project', 'chromium']);
    const firefox = selectionArgs(['node', 'playwright', 'test', '--project=firefox', '--shard=1/4']);
    expect(chromium1).toEqual(chromium2);
    expect(chromium1).not.toEqual(firefox);
  });

  it('captures grep filters and comma-separated projects', () => {
    expect(selectionArgs(['x', '--project=webkit,chromium', '-g', '@smoke', '--grep-invert=@slow'])).toEqual({
      projects: ['chromium', 'webkit'],
      filters: ['--grep-invert=@slow', '-g=@smoke'],
    });
  });

  it('merges GitHub re-run attempts into one run key', () => {
    const a1 = detectCi({ GITHUB_ACTIONS: 'true', GITHUB_RUN_ID: '42', GITHUB_RUN_ATTEMPT: '1' });
    const a2 = detectCi({ GITHUB_ACTIONS: 'true', GITHUB_RUN_ID: '42', GITHUB_RUN_ATTEMPT: '2' });
    expect(a1.runKey).toBe('github:42');
    expect(a2.runKey).toBe(a1.runKey);
  });

  it('Bitbucket Pipelines: parallel steps of one pipeline share a run, with branch, commit and link', () => {
    const base = { CI: 'true', BITBUCKET_PIPELINE_UUID: '{8a7f-uuid}', BITBUCKET_BUILD_NUMBER: '17', BITBUCKET_REPO_FULL_NAME: 'acme/web', BITBUCKET_BRANCH: 'feature/x', BITBUCKET_COMMIT: 'abc123' };
    const s0 = detectCi({ ...base, BITBUCKET_PARALLEL_STEP: '0', BITBUCKET_PARALLEL_STEP_COUNT: '2' });
    const s1 = detectCi({ ...base, BITBUCKET_PARALLEL_STEP: '1', BITBUCKET_PARALLEL_STEP_COUNT: '2' });
    expect(s0).toMatchObject({ provider: 'bitbucket', runKey: 'bitbucket:{8a7f-uuid}', buildId: '17', branch: 'feature/x', commit: 'abc123', buildUrl: 'https://bitbucket.org/acme/web/pipelines/results/17' });
    expect(s1.runKey).toBe(s0.runKey);
    // Before this, Bitbucket was "unknown-ci" with a random run key per step: one pipeline, many runs.
    expect(detectCi({ CI: 'true' }).provider).toBe('unknown-ci');
  });

  it('Argo Workflows: all pods of one workflow share a run (ARGO_WORKFLOW_NAME is set in every container)', () => {
    const shard1 = detectCi({ KUBERNETES_SERVICE_HOST: '10.0.0.1', ARGO_WORKFLOW_NAME: 'e2e-nightly-1731800000' });
    const shard2 = detectCi({ KUBERNETES_SERVICE_HOST: '10.0.0.1', ARGO_WORKFLOW_NAME: 'e2e-nightly-1731800000' });
    expect(shard1).toMatchObject({ provider: 'argo-workflows', runKey: 'argo:e2e-nightly-1731800000' });
    expect(shard2.runKey).toBe(shard1.runKey);
    expect(detectCi({ ARGO_WORKFLOW_NAME: 'w', TURNSIGNAL_RUN_KEY: 'mine' }).runKey).toBe('mine');
    expect(shardWarning(shard1, { ARGO_WORKFLOW_NAME: 'w', JOB_COMPLETION_INDEX: '0' })).toBeUndefined();
  });

  it('Kubernetes: an Indexed Job without TURNSIGNAL_RUN_KEY gets a warning (each pod would be its own run)', () => {
    const env = { KUBERNETES_SERVICE_HOST: '10.0.0.1', JOB_COMPLETION_INDEX: '2' };
    const ci = detectCi(env);
    expect(ci.provider).toBe('kubernetes');
    expect(shardWarning(ci, env)).toMatch(/batch\.kubernetes\.io\/controller-uid/);
    const keyed = { ...env, TURNSIGNAL_RUN_KEY: '6f1c-uid' };
    expect(detectCi(keyed).runKey).toBe('6f1c-uid');
    expect(shardWarning(detectCi(keyed), keyed)).toBeUndefined();
    // A plain pod (not an Indexed Job) and ordinary CI get no warning.
    expect(shardWarning(detectCi({ KUBERNETES_SERVICE_HOST: '10.0.0.1' }), { KUBERNETES_SERVICE_HOST: '10.0.0.1' })).toBeUndefined();
    expect(shardWarning(detectCi({ GITHUB_ACTIONS: 'true', GITHUB_RUN_ID: '1', JOB_COMPLETION_INDEX: '0' }), { JOB_COMPLETION_INDEX: '0' })).toBeUndefined();
  });

  it('TURNSIGNAL_BRANCH and TURNSIGNAL_COMMIT win over detection (images without .git)', () => {
    expect(detectCi({ KUBERNETES_SERVICE_HOST: 'x', TURNSIGNAL_BRANCH: 'main', TURNSIGNAL_COMMIT: 'abc1234' })).toMatchObject({ branch: 'main', commit: 'abc1234' });
    expect(detectCi({ GITHUB_ACTIONS: 'true', GITHUB_RUN_ID: '1', GITHUB_REF_NAME: 'feature', TURNSIGNAL_BRANCH: 'main' }).branch).toBe('main');
    expect(detectCi({ GITHUB_ACTIONS: 'true', GITHUB_RUN_ID: '1', GITHUB_REF_NAME: 'feature' }).branch).toBe('feature');
  });
});

describe('API URL (ADR-028)', () => {
  it('uses an explicit URL, else the hosted service when a token is set, else none', () => {
    expect(apiUrlFor('http://localhost:4000', 'tsk_x')).toBe('http://localhost:4000');
    expect(apiUrlFor(undefined, 'tsk_x')).toBe(DEFAULT_API_URL);
    expect(apiUrlFor('', 'tsk_x')).toBe(DEFAULT_API_URL);
    expect(apiUrlFor(undefined, undefined)).toBeUndefined();
    expect(apiUrlFor(undefined, '')).toBeUndefined();
    expect(DEFAULT_API_URL).toBe('https://app.turnsignal.ai');
  });
});

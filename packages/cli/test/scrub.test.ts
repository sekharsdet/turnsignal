import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { strToU8, unzipSync, strFromU8, zipSync } from 'fflate';
import { renderScrub, scrub, scrubExitCode } from '../src/scrub.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const loginTrace = readFileSync(path.join(here, '../../shared/test/fixtures/login-trace.zip'));
const SECRETS = ['hunter2', 'second-Secret-55', 'RESPTOKEN-abcdef12', 'COOKIE-abcdef12', 'PLAINCODE77'];
// The app code of a real report names the data element and contains code that looks like key: value.
const reportHtml = (data: Record<string, unknown>) =>
  `<!DOCTYPE html><html><script>const el=document.getElementById("playwrightReportBase64");const token=abcdef(1);</script><template id="playwrightReportBase64">data:application/zip;base64,${Buffer.from(
    zipSync(Object.fromEntries(Object.entries(data).map(([k, v]) => [k, strToU8(JSON.stringify(v))]))),
  ).toString('base64')}</template></html>`;
const step = { title: 'Fill "hunter2-Typed!\\"q"', subtitle: "getByLabel('Password')", snippet: "fill('hunter2-Typed!\"q')" };

let dir: string;
const write = (name: string, data: string | Uint8Array) => {
  mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
  writeFileSync(path.join(dir, name), data);
};
/** Everything readable in a folder: files, zip entries and the data inside an HTML report. */
function readAll(root: string): string {
  let out = '';
  const add = (b: Uint8Array) => {
    if (b[0] === 0x50 && b[1] === 0x4b) for (const d of Object.values(unzipSync(b))) add(d);
    else {
      const t = strFromU8(b, true);
      out += t;
      const m = /data:application\/zip;base64,(UEsDB[\w+/=]+)/.exec(t);
      if (m) add(Buffer.from(m[1]!, 'base64'));
    }
  };
  const go = (d: string) => {
    for (const e of readdirSync(d)) {
      const p = path.join(d, e);
      if (statSync(p).isDirectory()) go(p);
      else add(readFileSync(p));
    }
  };
  go(root);
  return out;
}

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'ts-scrub-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function project() {
  write('test-results/login/trace.zip', loginTrace);
  write('test-results/login/error-context.md', '- textbox "Password": second-Secret-55\n');
  write('test-results/login/shot.png', new Uint8Array([0x89, 0x50, 0x4e, 0x47]));
  write('playwright-report/index.html', reportHtml({ 'report.json': { ok: true }, 'abc.json': { steps: [step] } }));
  write('playwright-report/data/t.zip', loginTrace);
  write('playwright-report/trace/index.html', '<html></html>');
  write('playwright-report/trace/sw.bundle.js', 'const x={token:abcdefgh}');
}

describe('turnsignal scrub (ADR-057)', () => {
  it('cleans traces, the HTML report and loose files; a second run finds nothing', () => {
    project();
    expect(readAll(dir)).toContain('hunter2');
    const r = scrub({ cwd: dir });
    expect(r.failures).toEqual([]);
    expect(r.changed.map((c) => c.file).sort()).toEqual(['playwright-report/data/t.zip', 'playwright-report/index.html', 'test-results/login/error-context.md', 'test-results/login/trace.zip']);
    const after = readAll(dir);
    for (const s of SECRETS) expect(after, s).not.toContain(s);
    expect(after).toContain('ada@example.com');
    const html = readFileSync(path.join(dir, 'playwright-report/index.html'), 'utf8');
    expect(html).toContain('const token=abcdef(1)'); // Playwright's own app code is untouched
    expect(readFileSync(path.join(dir, 'playwright-report/trace/sw.bundle.js'), 'utf8')).toBe('const x={token:abcdefgh}');
    expect(scrubExitCode(r, {})).toBe(0);
    expect(scrub({ cwd: dir }).changed).toEqual([]);
  });

  it('never prints a secret', () => {
    project();
    const r = scrub({ cwd: dir, check: true });
    const text = renderScrub(r, { check: true });
    for (const s of [...SECRETS, 'Xy9']) expect(text, s).not.toContain(s);
    expect(text).toMatch(/^Found secrets in \d+ places in 4 files \(of 7\)\. Nothing was changed/);
    expect(text).toContain('1-trace.trace:');
    expect(text).toContain('Not checked: text inside images and videos');
  });

  it('--check changes nothing and exits 1 when it finds a secret', () => {
    project();
    const before = readAll(dir);
    const r = scrub({ cwd: dir, check: true, out: 'clean' });
    expect(readAll(dir)).toBe(before);
    expect(existsSync(path.join(dir, 'clean'))).toBe(false);
    expect(scrubExitCode(r, { check: true })).toBe(1);
  });

  it('--out writes a complete clean copy and leaves the originals', () => {
    project();
    const r = scrub({ cwd: dir, out: 'clean' });
    expect(r.failures).toEqual([]);
    const copy = readAll(path.join(dir, 'clean'));
    for (const s of SECRETS) expect(copy, s).not.toContain(s);
    for (const f of ['test-results/login/shot.png', 'playwright-report/trace/sw.bundle.js']) expect(existsSync(path.join(dir, 'clean', f)), f).toBe(true);
    expect(readAll(path.join(dir, 'test-results'))).toContain('hunter2');
    expect(scrubExitCode(scrub({ cwd: dir, out: 'test-results/clean' }), {})).toBe(1);
  });

  it('fails when a file cannot be cleaned, still cleans the rest, and leaves the bad file out of --out', () => {
    project();
    write('test-results/broken/trace.zip', loginTrace.subarray(0, 4000));
    write('test-results/fake.zip', 'not a zip');
    write('test-results/new-format/index.html', '<html><script>playwrightReportBase64 = somethingNew</script></html>');
    write('test-results/huge.log', 'x '.repeat(5.3 * 1024 * 1024));
    const r = scrub({ cwd: dir, out: 'clean' });
    expect(r.failures.map((f) => f.file).sort()).toEqual(['test-results/broken/trace.zip', 'test-results/fake.zip', 'test-results/huge.log', 'test-results/new-format/index.html']);
    expect(existsSync(path.join(dir, 'clean/test-results/broken/trace.zip'))).toBe(false);
    expect(r.changed.length).toBe(4);
    expect(scrubExitCode(r, {})).toBe(1);
    expect(renderScrub(r, {})).toContain("Could not clean 4 files. Don't upload them:");
  });

  it('cleans a results.json and masks the values it is given', () => {
    write('results.json', JSON.stringify({ stdout: ['user said Env"Value-99'] }));
    const r = scrub({ cwd: dir, paths: ['results.json'], values: ['Env"Value-99'] });
    expect(r.changed.length).toBe(1);
    expect(JSON.parse(readFileSync(path.join(dir, 'results.json'), 'utf8'))).toEqual({ stdout: ['user said [REDACTED]'] });
  });

  it('the command: exit 0 with nothing to check, 1 for a missing path or a broken file, 2 for a typo', () => {
    const run = (...args: string[]) => spawnSync(process.execPath, [path.join(here, '../dist/bin.js'), 'scrub', ...args], { cwd: dir, encoding: 'utf8' });
    const empty = run();
    expect(empty.status, empty.stderr).toBe(0);
    expect(empty.stdout).toContain('Nothing to check');
    expect(run('no-such-folder').status).toBe(1);
    expect(run('--chek').status).toBe(2);
    expect(run('--out').status).toBe(2);
    write('test-results/a/trace.zip', loginTrace.subarray(0, 4000));
    expect(run().status).toBe(1);
    write('test-results/a/trace.zip', loginTrace);
    expect(run('--check').status).toBe(1);
    expect(run().status).toBe(0);
    expect(run('--check').status).toBe(0);
  });
});

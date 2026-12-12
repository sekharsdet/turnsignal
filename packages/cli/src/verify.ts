import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

/**
 * `turnsignal verify` (fault-sensitivity run): does a test fail when the feature it covers is broken?
 *
 * Runs the Playwright suite once normally, then once per fault, with the browser sent through a local
 * proxy (`use.proxy`, a public Playwright option) that breaks the app's API calls. A test that still
 * passes while API calls it triggered were failing, or returned no data, probably doesn't check what
 * it seems to. Everything runs locally; nothing is uploaded and the user's own reporters don't run.
 */

export type Fault = 'api-error' | 'api-empty';
export const FAULTS: Record<Fault, { label: string; what: string; during: string }> = {
  'api-error': { label: 'API calls fail', what: 'every API call made by the page answered HTTP 500', during: 'its API calls answered HTTP 500' },
  'api-empty': { label: 'API returns no data', what: 'every JSON API response was replaced by an empty `[]` or `{}`', during: 'its API calls returned empty data' },
};

// ---------------------------------------------------------------------------------------------
// Proxy

export interface ProxyEvent {
  at: number;
  /** A fault was applied, an API call or asset went through unchanged, a page (document) was loaded over http, or an HTTPS tunnel was opened. */
  kind: 'fault' | 'pass' | 'page' | 'tunnel';
  url: string;
}

/**
 * Is this request a fetch/XHR API call? Browsers send `Sec-Fetch-Dest` only to secure origins
 * (HTTPS and localhost) [Fetch Metadata spec]: `empty` means fetch/XHR, anything else (document,
 * script, image, ...) is not. Without the header (an http:// host such as a docker-compose service)
 * the answer comes from the response: JSON to a request that didn't ask for HTML. `undefined` = decide
 * from the response.
 */
export function isApiCall(headers: http.IncomingHttpHeaders): boolean | undefined {
  const dest = headers['sec-fetch-dest'];
  if (dest) return dest === 'empty';
  if (/text\/html/i.test(String(headers.accept ?? ''))) return false;
  return /application\/(?:[\w.+-]+\+)?json/i.test(String(headers.accept ?? '')) ? true : undefined;
}
const isJson = (contentType: unknown) => /application\/(?:[\w.+-]+\+)?json/i.test(String(contentType ?? ''));

const HOP = ['proxy-connection', 'proxy-authorization', 'connection', 'keep-alive', 'transfer-encoding', 'upgrade', 'te', 'trailer'];

export async function startFaultProxy(fault: Fault | null): Promise<{ port: number; events: ProxyEvent[]; close: () => Promise<void> }> {
  const events: ProxyEvent[] = [];
  const server = http.createServer((req, res) => {
    let target: URL;
    try {
      target = new URL(req.url ?? '');
    } catch {
      res.writeHead(400).end('turnsignal verify: not a proxy request');
      return;
    }
    const api = isApiCall(req.headers);
    if (api === true && fault === 'api-error') {
      events.push({ at: Date.now(), kind: 'fault', url: target.href });
      req.resume();
      res.writeHead(500, { 'content-type': 'application/json' }).end('{"error":"injected by turnsignal verify"}');
      return;
    }
    const headers: http.OutgoingHttpHeaders = { ...req.headers };
    for (const h of HOP) delete headers[h];
    // Plain bodies, so an empty JSON body can replace the real one.
    if (api !== false && fault) delete headers['accept-encoding'];
    const upstream = http.request(
      { hostname: target.hostname, port: target.port || 80, path: target.pathname + target.search, method: req.method, headers },
      (up) => {
        const out: http.OutgoingHttpHeaders = { ...up.headers };
        for (const h of HOP) delete out[h];
        // An API call the request headers couldn't classify is one if the answer is JSON.
        const isApi = api === true || (api === undefined && isJson(up.headers['content-type']));
        if (isApi && fault === 'api-error') {
          up.resume();
          events.push({ at: Date.now(), kind: 'fault', url: target.href });
          res.writeHead(500, { 'content-type': 'application/json' }).end('{"error":"injected by turnsignal verify"}');
          return;
        }
        if (isApi && fault === 'api-empty' && isJson(up.headers['content-type'])) {
          const chunks: Buffer[] = [];
          up.on('data', (c: Buffer) => chunks.push(c));
          up.on('end', () => {
            const body = Buffer.concat(chunks).toString('utf8').trimStart();
            const empty = body.startsWith('[') ? '[]' : '{}';
            events.push({ at: Date.now(), kind: 'fault', url: target.href });
            delete out['content-encoding'];
            out['content-length'] = String(Buffer.byteLength(empty));
            res.writeHead(up.statusCode ?? 200, out).end(empty);
          });
          return;
        }
        const dest = req.headers['sec-fetch-dest'];
        events.push({ at: Date.now(), kind: dest === 'document' || dest === 'iframe' ? 'page' : 'pass', url: target.href });
        res.writeHead(up.statusCode ?? 502, out);
        up.pipe(res);
      },
    );
    upstream.on('error', () => {
      if (!res.headersSent) res.writeHead(502).end();
      else res.destroy();
    });
    req.pipe(upstream);
  });
  // WebSockets over http:// (dev-server live reload, socket.io): passed through untouched.
  server.on('upgrade', (req: http.IncomingMessage, socket: net.Socket, head: Buffer) => {
    let target: URL;
    try {
      target = new URL(req.url ?? '');
    } catch {
      socket.destroy();
      return;
    }
    const up = net.connect(Number(target.port) || 80, target.hostname, () => {
      const lines = [`${req.method} ${target.pathname}${target.search} HTTP/1.1`];
      for (let i = 0; i < req.rawHeaders.length; i += 2) {
        if (/^proxy-/i.test(req.rawHeaders[i]!)) continue;
        lines.push(`${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}`);
      }
      up.write(lines.join('\r\n') + '\r\n\r\n');
      if (head.length) up.write(head);
      up.pipe(socket);
      socket.pipe(up);
    });
    up.on('error', () => socket.destroy());
    socket.on('error', () => up.destroy());
  });
  // HTTPS goes through as an opaque tunnel: its requests can't be changed (reported, not hidden).
  server.on('connect', (req: http.IncomingMessage, socket: net.Socket, head: Buffer) => {
    const [host, port] = (req.url ?? '').split(':');
    events.push({ at: Date.now(), kind: 'tunnel', url: `https://${req.url}` });
    const up = net.connect(Number(port) || 443, host ?? '', () => {
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length) up.write(head);
      up.pipe(socket);
      socket.pipe(up);
    });
    up.on('error', () => socket.destroy());
    socket.on('error', () => up.destroy());
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as net.AddressInfo).port;
  return {
    port,
    events,
    close: () =>
      new Promise<void>((r) => {
        server.closeAllConnections?.();
        server.close(() => r());
      }),
  };
}

// ---------------------------------------------------------------------------------------------
// Running Playwright

export interface TestRun {
  key: string;
  title: string;
  file: string;
  line: number;
  project: string;
  status: string;
  start: number;
  end: number;
}

const REPORTER = `// Written by turnsignal verify; deleted after the run.
// Times are Date.now() in this process when the test begins and ends: the same clock as the proxy.
// (result.startTime/duration come from the worker and can be hundreds of ms off wall-clock time.)
const fs = require('node:fs');
module.exports = class {
  constructor() { this.rows = []; this.begin = new Map(); }
  printsToStdio() { return false; }
  onTestBegin(test) { this.begin.set(test.id, Date.now()); }
  onTestEnd(test, result) {
    // titlePath(): [root, project, file, ...describes, title]; the root and project may be ''.
    const tp = test.titlePath();
    const project = test.parent.project()?.name ?? '';
    const titles = tp.slice(3);
    const start = this.begin.get(test.id) ?? Date.now() - result.duration;
    this.rows.push({ key: [project, test.location.file, ...titles].join(' \\u203a '), title: titles.join(' \\u203a '), file: test.location.file, line: test.location.line, project, status: result.status, start, end: Date.now() });
  }
  onEnd() { fs.writeFileSync(process.env.TURNSIGNAL_VERIFY_OUT, JSON.stringify(this.rows)); }
};
`;

/** A config next to the user's (relative paths keep working) that adds the proxy to every project. */
export function wrapperConfig(userConfig: string): string {
  const rel = `./${path.basename(userConfig)}`;
  return `// Written by turnsignal verify; deleted after the run.
import base from ${JSON.stringify(rel)};
const proxy = { server: process.env.TURNSIGNAL_VERIFY_PROXY };
const withProxy = (use) => ({ ...(use ?? {}), proxy });
const cfg = base?.default ?? base;
export default { ...cfg, use: withProxy(cfg.use), projects: cfg.projects?.map((p) => ({ ...p, use: withProxy(p.use) })) };
`;
}

const CONFIG_NAMES = ['playwright.config.ts', 'playwright.config.mts', 'playwright.config.cts', 'playwright.config.js', 'playwright.config.mjs', 'playwright.config.cjs'];

export function findConfig(cwd: string, explicit?: string): string | null {
  if (explicit) return existsSync(path.resolve(cwd, explicit)) ? path.resolve(cwd, explicit) : null;
  for (const n of CONFIG_NAMES) if (existsSync(path.join(cwd, n))) return path.join(cwd, n);
  return null;
}

/** The Playwright CLI installed in the user's project (not `npx`: in an npm workspace it runs from the package root). */
export function playwrightCli(cwd: string): string | null {
  try {
    return createRequire(path.join(cwd, 'noop.js')).resolve('@playwright/test/cli');
  } catch {
    return null;
  }
}

function runPlaywright(cwd: string, cli: string, config: string, reporter: string, out: string, proxyPort: number, args: string[], verbose = false): Promise<TestRun[] | null> {
  return new Promise((resolve) => {
    const cmd = [cli, 'test', '-c', config, `--reporter=${reporter}`, '--retries=0', '--workers=1', ...args];
    const env = { ...process.env, TURNSIGNAL_VERIFY_PROXY: `http://127.0.0.1:${proxyPort}`, TURNSIGNAL_VERIFY_OUT: out };
    // --verbose shows Playwright's own output on stderr (stdout stays the verdict / JSON).
    const child = spawn(process.execPath, cmd, { cwd, env, stdio: verbose ? ['ignore', 2, 2] : 'ignore' });
    child.on('error', () => resolve(null));
    child.on('exit', () => {
      try {
        resolve(JSON.parse(readFileSync(out, 'utf8')) as TestRun[]);
      } catch {
        resolve(null);
      }
    });
  });
}

// ---------------------------------------------------------------------------------------------
// Verdict

export interface Finding {
  test: TestRun;
  fault: Fault;
  /** API calls the fault changed while this test ran. */
  hits: number;
}

export interface VerifyResult {
  config: string;
  /** The project directory, for relative file paths in the output. */
  root?: string;
  baseline: { passed: number; total: number };
  findings: Finding[];
  /** Tests that failed under at least one fault: they notice broken data. */
  sensitive: number;
  /** Passing tests whose page made no API call through the proxy (nothing to judge). */
  untouched: number;
  /** The pages under test were loaded over HTTPS (no http page went through the proxy), so nothing could be changed. */
  httpsOnly: boolean;
  faults: Fault[];
}

/** Tests that passed with and without the fault although the fault hit API calls during them. */
export function judge(baseline: TestRun[], byFault: Partial<Record<Fault, { runs: TestRun[]; events: ProxyEvent[] }>>): Pick<VerifyResult, 'findings' | 'sensitive' | 'untouched'> {
  const passed = new Map(baseline.filter((t) => t.status === 'passed').map((t) => [t.key, t]));
  const findings: Finding[] = [];
  const sensitive = new Set<string>();
  const touched = new Set<string>();
  for (const [fault, data] of Object.entries(byFault) as [Fault, { runs: TestRun[]; events: ProxyEvent[] }][]) {
    for (const t of data.runs) {
      if (!passed.has(t.key)) continue;
      const hits = data.events.filter((e) => e.kind === 'fault' && e.at >= t.start && e.at <= t.end).length;
      if (hits) touched.add(t.key);
      // Only a failure counts as noticing the fault: a test skipped because a setup project failed
      // under the fault (or interrupted) says nothing about its own assertions.
      if (t.status === 'failed' || t.status === 'timedOut') sensitive.add(t.key);
      else if (t.status === 'passed' && hits) findings.push({ test: t, fault, hits });
    }
  }
  const flagged = new Set(findings.map((f) => f.test.key));
  return { findings, sensitive: [...sensitive].filter((k) => !flagged.has(k)).length, untouched: [...passed.keys()].filter((k) => !touched.has(k)).length };
}

export async function runVerify(opts: { cwd: string; config?: string; faults?: Fault[]; args: string[]; verbose?: boolean; log?: (m: string) => void }): Promise<{ ok: true; result: VerifyResult } | { ok: false; reason: string }> {
  const log = opts.log ?? (() => undefined);
  const userConfig = findConfig(opts.cwd, opts.config);
  if (!userConfig) return { ok: false, reason: 'no playwright.config found here; pass --config <file>' };
  const cli = playwrightCli(opts.cwd);
  if (!cli) return { ok: false, reason: '@playwright/test is not installed in this project' };
  const faults = opts.faults?.length ? opts.faults : (Object.keys(FAULTS) as Fault[]);
  const ext = /\.[cm]?ts$/.test(userConfig) ? '.ts' : '.mjs';
  const wrapper = path.join(path.dirname(userConfig), `.turnsignal-verify.config${ext}`);
  const tmp = mkdtempSync(path.join(os.tmpdir(), 'turnsignal-verify-'));
  const reporter = path.join(tmp, 'reporter.cjs');
  writeFileSync(wrapper, wrapperConfig(userConfig));
  writeFileSync(reporter, REPORTER);
  try {
    log('run 1: your tests as they are (through the verify proxy)');
    const base = await startFaultProxy(null);
    const baseline = await runPlaywright(opts.cwd, cli, wrapper, reporter, path.join(tmp, 'base.json'), base.port, opts.args, opts.verbose);
    await base.close();
    if (!baseline) return { ok: false, reason: 'Playwright did not finish the normal run (run `npx playwright test` to see why)' };
    const passed = baseline.filter((t) => t.status === 'passed');
    if (!passed.length) return { ok: false, reason: 'no test passed on the normal run, so there is nothing to verify (add --verbose to see Playwright\'s output)' };
    const byFault: Partial<Record<Fault, { runs: TestRun[]; events: ProxyEvent[] }>> = {};
    const httpsOnly = !base.events.some((e) => e.kind === 'page');
    for (const [i, fault] of faults.entries()) {
      log(`run ${i + 2}: ${FAULTS[fault].label.toLowerCase()}`);
      const proxy = await startFaultProxy(fault);
      const runs = await runPlaywright(opts.cwd, cli, wrapper, reporter, path.join(tmp, `${fault}.json`), proxy.port, opts.args, opts.verbose);
      await proxy.close();
      byFault[fault] = { runs: runs ?? [], events: proxy.events };
    }
    const verdict = judge(baseline, byFault);
    return { ok: true, result: { config: path.relative(opts.cwd, userConfig) || userConfig, root: opts.cwd, baseline: { passed: passed.length, total: baseline.length }, ...verdict, httpsOnly, faults } };
  } finally {
    rmSync(wrapper, { force: true });
    rmSync(tmp, { recursive: true, force: true });
  }
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

const cwdOf = (r: VerifyResult) => r.root ?? process.cwd();

export function renderVerifyText(r: VerifyResult): string {
  const flagged = new Map<string, Finding[]>();
  for (const f of r.findings) flagged.set(f.test.key, [...(flagged.get(f.test.key) ?? []), f]);
  const lines: string[] = [];
  lines.push(
    flagged.size
      ? `${plural(flagged.size, 'test stays', 'tests stay')} green when the data it loads is broken: check what ${flagged.size === 1 ? 'it asserts' : 'they assert'}.`
      : 'No test stayed green while its API calls were broken.',
  );
  lines.push(`${plural(r.baseline.passed, 'passing test')} checked against: ${r.faults.map((f) => FAULTS[f].what).join('; ')}.`);
  for (const [, fs] of flagged) {
    const t = fs[0]!.test;
    lines.push('', `[worth a look] ${t.title}  ${path.relative(cwdOf(r), t.file) || t.file}:${t.line}${t.project ? `  (${t.project})` : ''}`);
    for (const f of fs) lines.push(`  - Still passed when ${FAULTS[f.fault].during} (${plural(f.hits, 'call')} changed during the test).`);
  }
  lines.push('', `${plural(r.sensitive, 'test')} failed when the data broke, as a test should.`);
  if (r.untouched) lines.push(`${plural(r.untouched, 'test')} not judged: no API call was changed while ${r.untouched === 1 ? 'it' : 'they'} ran (static pages, cached responses, or a browser other than Chromium; add \`-- --project=<chromium project>\` to run only Chromium).`);
  if (r.httpsOnly) lines.push('Your tests load their pages over HTTPS, which verify cannot change yet: point them at an http:// target for this run (for example the app your webServer starts on localhost).');
  lines.push('', 'Runs locally: nothing is uploaded, and your configured reporters are not used for these runs.');
  return lines.join('\n');
}

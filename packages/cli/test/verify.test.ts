import { describe, it, expect } from 'vitest';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync, readdirSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { chromium } from '@playwright/test';
import { isApiCall, judge, startFaultProxy, wrapperConfig, type TestRun } from '../src/verify.js';

const bin = path.resolve(__dirname, '../dist/bin.js');

/** A proxied GET, like a browser using an HTTP proxy (absolute URL in the request line). */
function viaProxy(proxyPort: number, url: string, headers: Record<string, string>): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: proxyPort, path: url, headers }, (res) => {
      let body = '';
      res.on('data', (c) => (body += c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
    });
    req.on('error', reject);
    req.end();
  });
}

describe('turnsignal verify: fault proxy', () => {
  it('breaks only API calls (fetch/XHR), never pages or assets', async () => {
    const app = http.createServer((req, res) => {
      if (req.url === '/api/cart') res.writeHead(200, { 'content-type': 'application/json' }).end('{"total":89}');
      else if (req.url === '/api/items') res.writeHead(200, { 'content-type': 'application/json' }).end('[1,2]');
      else res.writeHead(200, { 'content-type': 'text/html' }).end('<h1>Shop</h1>');
    });
    await new Promise<void>((r) => app.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${(app.address() as AddressInfo).port}`;
    const api = { 'sec-fetch-dest': 'empty' };
    const page = { 'sec-fetch-dest': 'document' };
    try {
      const err = await startFaultProxy('api-error');
      expect(await viaProxy(err.port, `${base}/api/cart`, api)).toMatchObject({ status: 500 });
      expect(await viaProxy(err.port, `${base}/`, page)).toEqual({ status: 200, body: '<h1>Shop</h1>' });
      expect(err.events.map((e) => e.kind)).toEqual(['fault', 'page']);
      await err.close();

      const empty = await startFaultProxy('api-empty');
      expect(await viaProxy(empty.port, `${base}/api/cart`, api)).toEqual({ status: 200, body: '{}' });
      expect(await viaProxy(empty.port, `${base}/api/items`, api)).toEqual({ status: 200, body: '[]' });
      await empty.close();

      const off = await startFaultProxy(null);
      expect(await viaProxy(off.port, `${base}/api/cart`, api)).toEqual({ status: 200, body: '{"total":89}' });
      await off.close();
    } finally {
      app.close();
    }
    expect(isApiCall({ 'sec-fetch-dest': 'image' })).toBe(false);
    expect(isApiCall({ accept: 'application/json' })).toBe(true);
    expect(isApiCall({ accept: 'text/html,application/xhtml+xml' })).toBe(false);
    expect(isApiCall({ accept: '*/*' })).toBeUndefined(); // decided by the response
  });

  it('on http:// hosts without Sec-Fetch headers (not localhost), JSON answers count as API calls', async () => {
    const app = http.createServer((req, res) => {
      if (req.url === '/api/cart') res.writeHead(200, { 'content-type': 'application/vnd.api+json' }).end('{"total":89}');
      else if (req.url === '/app.js') res.writeHead(200, { 'content-type': 'text/javascript' }).end('1');
      else res.writeHead(200, { 'content-type': 'text/html' }).end('<h1>Shop</h1>');
    });
    await new Promise<void>((r) => app.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${(app.address() as AddressInfo).port}`;
    try {
      const err = await startFaultProxy('api-error');
      // fetch() sends Accept: */* and, to a non-secure origin, no Sec-Fetch-* headers.
      expect(await viaProxy(err.port, `${base}/api/cart`, { accept: '*/*' })).toMatchObject({ status: 500 });
      expect(await viaProxy(err.port, `${base}/app.js`, { accept: '*/*' })).toEqual({ status: 200, body: '1' });
      expect(await viaProxy(err.port, `${base}/`, { accept: 'text/html' })).toEqual({ status: 200, body: '<h1>Shop</h1>' });
      await err.close();
      const empty = await startFaultProxy('api-empty');
      expect(await viaProxy(empty.port, `${base}/api/cart`, { accept: '*/*' })).toEqual({ status: 200, body: '{}' });
      await empty.close();
    } finally {
      app.close();
    }
  });

  it('passes WebSocket upgrades through untouched (dev-server live reload, socket.io)', async () => {
    const app = http.createServer();
    app.on('upgrade', (req, socket) => {
      socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n');
      socket.write(`hello ${req.url}`);
      socket.end();
    });
    await new Promise<void>((r) => app.listen(0, '127.0.0.1', r));
    const appPort = (app.address() as AddressInfo).port;
    const proxy = await startFaultProxy('api-error');
    try {
      const got = await new Promise<{ status: number; data: string }>((resolve, reject) => {
        const req = http.request({ host: '127.0.0.1', port: proxy.port, path: `http://127.0.0.1:${appPort}/ws?x=1`, headers: { connection: 'Upgrade', upgrade: 'websocket' } });
        req.on('upgrade', (res, socket, head) => {
          // Bytes that arrived with the 101 response come as \`head\`, the rest as socket data.
          let data = head.toString();
          socket.on('data', (c) => (data += c));
          socket.on('end', () => resolve({ status: res.statusCode ?? 0, data }));
        });
        req.on('error', reject);
        req.end();
      });
      expect(got).toEqual({ status: 101, data: 'hello /ws?x=1' });
    } finally {
      await proxy.close();
      app.close();
    }
  });

  it('flags a test only when it stayed green while the fault hit API calls during it', () => {
    const t = (key: string, status: string, start: number): TestRun => ({ key, title: key, file: 'a.spec.ts', line: 1, project: '', status, start, end: start + 100 });
    const baseline = [t('strong', 'passed', 0), t('decorative', 'passed', 200), t('static', 'passed', 400), t('broken', 'failed', 600)];
    const runs = [t('strong', 'failed', 1000), t('decorative', 'passed', 1200), t('static', 'passed', 1400), t('broken', 'passed', 1600)];
    const events = [1050, 1250, 1650].map((at) => ({ at, kind: 'fault' as const, url: 'http://x/api' }));
    const v = judge(baseline, { 'api-error': { runs, events } });
    expect(v.findings.map((f) => [f.test.key, f.hits])).toEqual([['decorative', 1]]);
    expect(v.sensitive).toBe(1); // strong
    expect(v.untouched).toBe(1); // static: no API call, nothing to judge
    // Skipped under the fault (e.g. its setup project failed) is not "noticed the fault".
    const skipped = judge([t('a', 'passed', 0)], { 'api-error': { runs: [t('a', 'skipped', 1000)], events: [{ at: 1050, kind: 'fault', url: 'http://x/api' }] } });
    expect(skipped).toMatchObject({ findings: [], sensitive: 0 });
  });

  it('keeps the user config (relative paths) and adds the proxy to every project', () => {
    const src = wrapperConfig('/repo/e2e/playwright.config.ts');
    expect(src).toContain('import base from "./playwright.config.ts"');
    expect(src).toContain('projects: cfg.projects?.map');
  });
});

/** The browser Playwright expects, or a preinstalled one at PLAYWRIGHT_BROWSERS_PATH/chromium (cloud sandboxes). */
const fallbackChromium = process.env.PLAYWRIGHT_BROWSERS_PATH ? path.join(process.env.PLAYWRIGHT_BROWSERS_PATH, 'chromium') : '';
const executable = (() => {
  try {
    if (existsSync(chromium.executablePath())) return '';
  } catch {
    // fall through
  }
  return fallbackChromium && existsSync(fallbackChromium) ? fallbackChromium : null;
})();
const browserReady = executable !== null;

// Real Playwright + Chromium: a strong test, a decorative one and a static one.
describe.skipIf(!browserReady)('turnsignal verify on a real suite', () => {
  it('lists the test that stays green when the API is broken, and only that one', async () => {
    const root = path.resolve(__dirname, '..');
    for (const d of readdirSync(root)) if (d.startsWith('.tmp-verify-')) rmSync(path.join(root, d), { recursive: true, force: true });
    const dir = mkdtempSync(path.join(root, '.tmp-verify-'));
    try {
      writeFileSync(
        path.join(dir, 'server.cjs'),
        `require('http').createServer((req, res) => {
  if (req.url === '/api/cart') return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ total: 89, items: ['tea', 'cake'] }));
  if (req.url === '/about') return res.writeHead(200, { 'content-type': 'text/html' }).end('<h1>About us</h1>');
  res.writeHead(200, { 'content-type': 'text/html' }).end(\`<h1>Cart</h1><p id="total">…</p><ul id="items"></ul>
<script>fetch('/api/cart').then(r => r.json()).then(d => { document.getElementById('total').textContent = '$' + d.total; }).catch(() => {});</script>\`);
}).listen(Number(process.env.PORT));
`,
      );
      const port = 40000 + Math.floor(Math.random() * 10000);
      const launch = executable ? `, launchOptions: { executablePath: ${JSON.stringify(executable)} }` : '';
      writeFileSync(
        path.join(dir, 'playwright.config.ts'),
        `import { defineConfig } from '@playwright/test';
export default defineConfig({
  testDir: './tests',
  reporter: [['list']],
  use: { baseURL: 'http://127.0.0.1:${port}'${launch} },
  webServer: { command: 'node server.cjs', url: 'http://127.0.0.1:${port}/about', env: { PORT: '${port}' } },
});
`,
      );
      mkdirSync(path.join(dir, 'tests'));
      writeFileSync(
        path.join(dir, 'tests/cart.spec.ts'),
        `import { test, expect } from '@playwright/test';
test('shows the cart total', async ({ page }) => {
  await page.goto('/');
  await expect(page.locator('#total')).toHaveText('$89');
});
test('cart renders', async ({ page }) => {
  await page.goto('/');
  await page.waitForLoadState('networkidle');
  await expect(page.locator('#total')).toBeVisible();
});
test('about page', async ({ page }) => {
  await page.goto('/about');
  await expect(page.getByRole('heading')).toHaveText('About us');
});
`,
      );
      const run = await new Promise<{ code: number | null; out: string }>((resolve) => {
        const child = spawn(process.execPath, [bin, 'verify'], { cwd: dir, env: { ...process.env, TURNSIGNAL_TOKEN: '', CI: '1' } });
        let out = '';
        child.stdout.on('data', (c) => (out += c));
        child.stderr.on('data', (c) => (out += c));
        child.on('close', (code) => resolve({ code, out }));
      });
      expect(run.code, run.out).toBe(0);
      expect(run.out).toContain('1 test stays green when the data it loads is broken');
      expect(run.out).toContain('[worth a look] cart renders  ');
      expect(run.out).not.toContain('[worth a look] shows the cart total');
      expect(run.out).toContain('[worth a look] cart renders  tests/cart.spec.ts:6');
      expect(run.out).toContain('Still passed when its API calls answered HTTP 500 (1 call changed during the test).');
      expect(run.out).toContain('Still passed when its API calls returned empty data');
      expect(run.out).not.toContain('HTTPS'); // Chromium's own background connections are not the app
      expect(run.out).toContain('1 test failed when the data broke, as a test should.');
      expect(run.out).toContain('1 test not judged: no API call was changed while it ran');
      expect(existsSync(path.join(dir, '.turnsignal-verify.config.ts'))).toBe(false); // cleaned up
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 240_000);
});

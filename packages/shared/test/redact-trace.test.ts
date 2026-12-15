import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { unzipSync, zipSync, strFromU8, strToU8 } from 'fflate';
import { redactTraceZip } from '../src/redact-trace.js';

/**
 * fixtures/api-trace.zip is a REAL Playwright 1.63 trace of an API test that sent FAKE credentials:
 * Authorization header, request cookie, response set-cookie, password in the body, api_key in the
 * query string, token in the response body, and a console line.
 */
const fixture = readFileSync(fileURLToPath(new URL('./fixtures/api-trace.zip', import.meta.url)));
const text = (bytes: Uint8Array) => Object.values(unzipSync(bytes)).map(strFromU8).join('\n');

describe('redactTraceZip (ADR-029)', () => {
  it('removes every credential from a real trace but keeps it useful', () => {
    const before = text(fixture);
    for (const s of ['HEADERTOKEN', 'COOKIESECRET', 'SESSIONSECRET', 'PLAINPASSWORD', 'QUERYKEY', 'BODYTOKEN']) expect(before).toContain(s);

    const { bytes, droppedSourceFiles } = redactTraceZip(fixture);
    const after = text(bytes);
    for (const s of ['HEADERTOKEN', 'COOKIESECRET', 'SESSIONSECRET', 'PLAINPASSWORD', 'QUERYKEY', 'BODYTOKEN']) expect(after).not.toContain(s);
    expect(after).toContain('[REDACTED]');
    expect(after).toContain('/login'); // the request itself is still visible
    expect(after).toContain('ada'); // non-secret data survives
    expect(droppedSourceFiles).toBe(1);
    expect(Object.keys(unzipSync(bytes)).some((n) => n.startsWith('src/'))).toBe(false);
    // Every JSON-lines entry is still valid JSON (the viewer can parse it).
    for (const [name, data] of Object.entries(unzipSync(bytes))) {
      if (!/\.(trace|network|stacks)$/.test(name)) continue;
      for (const line of strFromU8(data).split('\n').filter(Boolean)) expect(() => JSON.parse(line)).not.toThrow();
    }
  });

  it('keeps test source only when asked, and masks CI secret values anywhere', () => {
    const { droppedSourceFiles } = redactTraceZip(fixture, { keepSource: true });
    expect(droppedSourceFiles).toBe(0);
    const custom = zipSync({ '0-trace.trace': strToU8(JSON.stringify({ type: 'log', message: 'deploying with Zebra-1234567' }) + '\n') });
    expect(text(redactTraceZip(custom, { values: ['Zebra-1234567'] }).bytes)).not.toContain('Zebra-1234567');
  });

  it('blanks every cookie value regardless of the cookie name', () => {
    const har = { type: 'resource-snapshot', snapshot: { request: { cookies: [{ name: 'sid', value: 'abc123secret' }], headers: [{ name: 'Accept', value: 'text/html' }] } } };
    const out = text(redactTraceZip(zipSync({ '0-trace.network': strToU8(JSON.stringify(har)) })).bytes);
    expect(out).not.toContain('abc123secret');
    expect(out).toContain('text/html');
  });

  it('refuses input that is not a zip (the caller must then not upload it)', () => {
    expect(() => redactTraceZip(new Uint8Array([1, 2, 3, 4]))).toThrow();
  });
});

/**
 * fixtures/login-trace.zip is a REAL Playwright 1.64 browser trace (screenshots removed) of a login with
 * FAKE credentials that are in no environment variable: a password filled into a labelled field, typed
 * on (`pressSequentially`), sent in a request body, echoed on the page, then replaced by another one.
 */
const login = readFileSync(fileURLToPath(new URL('./fixtures/login-trace.zip', import.meta.url)));
const jsonl = (...events: unknown[]) => strToU8(events.map((e) => JSON.stringify(e)).join('\n') + '\n');

describe('secrets typed into the page (ADR-057)', () => {
  it('removes typed passwords from actions, titles, logs, snapshots, bodies and source', () => {
    const before = text(login);
    for (const s of ['hunter2', 'second-Secret-55', 'Xy9', 'RESPTOKEN', 'COOKIE-abcdef12']) expect(before, s).toContain(s);
    const { bytes } = redactTraceZip(login, { keepSource: true });
    const after = text(bytes);
    for (const s of ['hunter2', 'second-Secret-55', 'Xy9\\"', 'RESPTOKEN', 'COOKIE-abcdef12', 'PLAINCODE77']) expect(after, s).not.toContain(s);
    expect(after).toContain('Fill \\"[REDACTED]\\"');
    expect(after).toContain('fill(\\"[REDACTED]\\")');
    expect(after).toContain('ada@example.com'); // the user name is not a secret
    expect(after).toContain("getByLabel('Password')"); // still readable: which field was filled
    for (const [name, data] of Object.entries(unzipSync(bytes))) {
      if (!/\.(trace|network|stacks)$/.test(name)) continue;
      for (const line of strFromU8(data).split('\n').filter(Boolean)) expect(() => JSON.parse(line)).not.toThrow();
    }
  });

  it('leaves nothing to find on a second pass', () => {
    const once = redactTraceZip(login, { keepSource: true });
    expect(once.hits.length).toBeGreaterThan(5);
    expect(redactTraceZip(once.bytes, { keepSource: true }).hits).toEqual([]);
  });

  it('recognises a password field by its type when the selector says nothing', () => {
    const zip = zipSync({
      '1-trace.trace': jsonl(
        { type: 'before', callId: 'call@1', class: 'Frame', method: 'fill', params: { selector: '#field-2', value: 'Zebra-Crossing' } },
        { type: 'log', callId: 'call@1', message: '  fill("Zebra-Crossing")' },
        { type: 'before', callId: 'call@2', class: 'Page', method: 'keyboardType', params: { text: 'abc' } },
        { type: 'frame-snapshot', snapshot: { html: ['HTML', {}, ['INPUT', { type: 'password', __playwright_value_: 'Zebra-Crossingabc' }]] } },
        { type: 'before', callId: 'call@3', class: 'Frame', method: 'fill', params: { selector: '#city', value: 'Pune' } },
      ),
      'attachments/0f3c': strToU8('- textbox "Kennwort": Zebra-Crossingabc\n'), // no file extension
      'resources/form.bin': new Uint8Array([0xff, 0x00, ...strToU8('name=p Zebra-Crossingabc'), 0xfe]),
    });
    const out = text(redactTraceZip(zip).bytes);
    expect(out).not.toContain('Zebra');
    expect(out).not.toContain('"abc"');
    expect(out).toContain('Pune');
  });

  it('masks a typed password in an input that also has a name and a value attribute', () => {
    const attrs = (name: string, type: string) => ['INPUT', { id: 'x1', name, type, value: '', __playwright_value_: `Typed-${name}-1` }];
    const r = redactTraceZip(zipSync({ '1-trace.trace': jsonl({ type: 'frame-snapshot', snapshot: { html: ['FORM', {}, attrs('password', 'password'), attrs('login_pw', 'password'), attrs('otp', 'text'), attrs('city', 'text')] } }) }));
    const out = text(r.bytes);
    for (const s of ['Typed-password-1', 'Typed-login_pw-1', 'Typed-otp-1']) expect(out, s).not.toContain(s);
    expect(out).toContain('Typed-city-1');
  });

  it('finds form-encoded, unicode-escaped and binary copies', () => {
    const secret = "pä's(s)!<9>";
    const zip = zipSync({
      '1-trace.trace': jsonl({ type: 'before', callId: 'c', method: 'fill', params: { selector: '#password', value: secret } }),
      'resources/form.txt': strToU8(`x=${new URLSearchParams({ a: secret }).toString().slice(2)}`),
      'resources/page.js': strToU8('var p="p\u00e4\\u0027s(s)!\\u003c9\\u003e"'),
      'resources/body.bin': new Uint8Array([0, 1, ...strToU8(secret), 0]),
      'resources/token.bin': new Uint8Array([0, 1, 32, ...strToU8('ghp_' + 'a1'.repeat(18)), 0]),
    });
    for (const [name, data] of Object.entries(unzipSync(redactTraceZip(zip).bytes))) expect(strFromU8(data, true), name).toContain('[REDACTED]');
  });

  it('does not mask page text because a translation file names it "password"', () => {
    const zip = zipSync({ 'resources/en.json': strToU8('{"forgot_password":"Forgot your password?"}'), 'resources/a.html': strToU8('<a>Forgot your password?</a>') });
    expect(text(redactTraceZip(zip).bytes)).toContain('<a>Forgot your password?</a>');
  });

  it('stays fast on megabytes of base64url text', () => {
    let x = 1;
    const noise = Buffer.from(Array.from({ length: 1_500_000 }, () => ((x = (x * 1103515245 + 12345) & 0x7fffffff) >> 16) & 255)).toString('base64url');
    const started = Date.now();
    redactTraceZip(zipSync({ 'resources/a.json': strToU8(JSON.stringify({ d: noise })) }));
    expect(Date.now() - started).toBeLessThan(10_000); // took minutes before the pattern was bounded
  });

  it('keeps call ids apart: two traces may both have a call@12', () => {
    const trace = (selector: string, value: string) =>
      zipSync({ '1-trace.trace': jsonl({ type: 'before', callId: 'call@12', method: 'fill', params: { selector, value } }, { type: 'log', callId: 'call@12', message: `fill("${value}")` }) });
    const out = unzipSync(redactTraceZip(zipSync({ 'a.zip': trace('#password', 'Secret-Value-1'), 'b.zip': trace('#city', 'Pune') })).bytes);
    expect(text(out['a.zip']!)).toContain('fill(\\"[REDACTED]\\")');
    expect(text(out['b.zip']!)).toContain('fill(\\"Pune\\")');
  });

  it('refuses a zip it cannot read inside the trace, instead of passing it on', () => {
    expect(() => redactTraceZip(zipSync({ 'resources/x.zip': strToU8('not a zip') }))).toThrow(/zip/);
  });

  it('cleans large JSON, leaves out other text too large to check, and keeps code that only reads a secret', () => {
    const big = 'x '.repeat(5.3 * 1024 * 1024);
    const r = redactTraceZip(
      zipSync({ 'a.json': strToU8(JSON.stringify({ big, password: 'Large-File-1' })), 'b.log': strToU8(big + 'Large-File-1'), 'src/a.ts': strToU8('const password = process.env.APP_PASSWORD;') }),
      { keepSource: true },
    );
    const out = unzipSync(r.bytes);
    expect(JSON.parse(strFromU8(out['a.json']!))).toEqual({ big, password: '[REDACTED]' });
    expect(strFromU8(out['b.log']!)).toBe('[REDACTED: too large to check for secrets]');
    expect(strFromU8(out['src/a.ts']!)).toBe('const password = process.env.APP_PASSWORD;');
  });

  it('finds the secret in its escaped forms', () => {
    const zip = zipSync({
      '1-trace.trace': jsonl({ type: 'before', callId: 'c', method: 'fill', params: { selector: 'internal:label="Password"i', value: 'a"b&c d<9' } }),
      'resources/a.json': strToU8(JSON.stringify({ p: 'a"b&c d<9' })),
      'resources/b.txt': strToU8(`p=${encodeURIComponent('a"b&c d<9')}`),
      'resources/c.html': strToU8('<p>a&quot;b&amp;c d&lt;9</p>'),
    });
    for (const data of Object.values(unzipSync(redactTraceZip(zip).bytes))) expect(strFromU8(data)).toContain('[REDACTED]');
  });

  it('masks a short value where it was typed, without hunting for it everywhere', () => {
    const zip = zipSync({
      '1-trace.trace': jsonl({ type: 'before', callId: 'c', method: 'fill', title: 'Fill "12"', params: { selector: '#pin', value: '12' } }, { type: 'log', callId: 'x', message: 'waited 12 ms' }),
    });
    const r = redactTraceZip(zip);
    const out = text(r.bytes);
    expect(out).not.toContain('"12"');
    expect(out).not.toContain('\\"12\\"');
    expect(out).toContain('waited 12 ms');
    expect(r.shortSecrets).toBe(1);
  });

  it('does not treat an ordinary word used as a password as a secret everywhere', () => {
    const zip = zipSync({
      '1-trace.trace': jsonl({ type: 'before', callId: 'c', method: 'fill', params: { selector: '#password', value: 'password' } }),
      'resources/a.html': strToU8('<input type="password" name="password">'),
    });
    expect(text(redactTraceZip(zip).bytes)).toContain('<input type="password" name="password">');
  });

  it('cleans zips inside zips (blob reports) and reports where, never what', () => {
    const inner = zipSync({ '1-trace.trace': jsonl({ type: 'before', callId: 'c', method: 'fill', params: { selector: '#password', value: 'Nested-Secret-1' } }) });
    const r = redactTraceZip(zipSync({ 'report.jsonl': jsonl({ method: 'onStdIO', data: 'Nested-Secret-1' }), 'resources/t.zip': inner }));
    const outer = unzipSync(r.bytes);
    expect(strFromU8(outer['report.jsonl']!)).not.toContain('Nested-Secret-1');
    expect(text(outer['resources/t.zip']!)).not.toContain('Nested-Secret-1');
    expect(r.hits.some((h) => h.entry === 'resources/t.zip › 1-trace.trace' && h.rule === 'typed password')).toBe(true);
    expect(JSON.stringify(r.hits)).not.toContain('Nested');
  });
});

import { unzipSync, zipSync, strFromU8, strToU8 } from 'fflate';
import { KNOWN_RULE, REDACTED, redactSecrets, type RedactOptions } from './redact.js';

/**
 * Trace redaction at source (ADR-029, ADR-057). A Playwright trace.zip holds:
 *   *.trace / *.network / *.stacks   JSON lines: actions (incl. API request headers/bodies, typed values),
 *                                    HAR-style network entries (headers, cookies, URLs), console output
 *   resources/<sha1>.<ext>           response/request bodies, screenshots, DOM snapshot resources
 *   attachments/<sha1>               attachments without an extension (e.g. the error context page snapshot)
 *   src/<sha1>.<ext>                 the TEST SOURCE FILES
 * We drop source files by default (source code never leaves CI, ADR-007), blank sensitive header
 * and cookie values, and run `redactSecrets` over every string and every text entry.
 *
 * Secrets found by their place (typed into a password field, an Authorization header, a cookie) also
 * appear where nothing marks them as secret: `fill("…")` log lines, request bodies, page snapshots.
 * So a first pass collects them and the second pass masks them everywhere.
 */

export interface TraceRedactOptions extends RedactOptions {
  /** Keep test source files (the viewer's Source tab), redacted. Default false. */
  keepSource?: boolean;
  /** Secrets collected from related files (`collectSecrets`), masked here too. */
  secrets?: FoundSecrets;
}

export interface RedactHit {
  /** Entry inside the zip; `outer.zip › inner` for a zip inside the zip. Never the secret. */
  entry: string;
  rule: string;
  count: number;
}

export interface TraceRedactResult {
  bytes: Uint8Array;
  droppedSourceFiles: number;
  hits: RedactHit[];
  /** Typed secrets too short to look for elsewhere: masked only where they were typed. */
  shortSecrets: number;
  /** Screenshots, video frames and other media, copied as they are. */
  media: number;
}

/** Secrets recognised by where they were, to be masked wherever else they appear. */
export interface FoundSecrets {
  /** Typed into (or shown in) a password-like field. */
  typed: Set<string>;
  /** Values of sensitive headers, cookies and fields. */
  other: Set<string>;
  /** Calls that typed a secret: their log lines and titles repeat it. */
  calls: Set<string>;
}

export const noSecrets = (): FoundSecrets => ({ typed: new Set(), other: new Set(), calls: new Set() });

const SENSITIVE_NAME = /^(authorization|proxy-authorization|cookie|set-cookie|x-api-key|x-auth-token|x-access-token|x-csrf-token|x-xsrf-token)$|(token|secret|password|passwd|api[_-]?key|session|credential)/i;
/** A selector, locator or label that points at a field for a secret. */
const SECRET_FIELD = /pass(?:word|wd|phrase|code)|pwd|secret|token|otp|one[-_ ]?time|api[-_ ]?key|cvv|cvc|(?:^|[^a-z])(?:pass|pw|pin)(?:[^a-z]|$)/i;
const JSON_LINES = /\.(trace|network|stacks|jsonl)$/i;
const MEDIA = /\.(png|jpe?g|gif|webp|avif|bmp|ico|webm|mp4|mp3|wav|ogg|woff2?|ttf|otf|eot)$/i;
const IS_JSON = /\.(trace|network|stacks|jsonl|json)$/i;
/** Larger text can't be cleaned in reasonable time, so its content is left out instead of kept as is. */
const MAX_TEXT_ENTRY = 10 * 1024 * 1024;
export const TOO_LARGE_RULE = 'too large to check, content removed';
const TOO_LARGE = '[REDACTED: too large to check for secrets]';
/** Shorter values would match unrelated text. */
const MIN_HUNTED = 6;
/** Words that are part of pages and code; masking them everywhere would break the trace, not protect it. */
const ORDINARY = /^(password|passwd|passcode|secret|token|username|string|hidden|submit|button|include|bearer|cookie|session|undefined|redacted|same-origin|application|localhost)$/i;

type Json = Record<string, unknown>;
interface Pass {
  opts: RedactOptions;
  found: FoundSecrets;
  /** First pass: only fill `found`. */
  collect: boolean;
  hit(rule: string): void;
}

const isMasked = (v: string) => v === '' || v === REDACTED;

/** The secret parts of a masked field: "Bearer x" → x, "sid=x; Path=/" → x. */
function secretParts(name: string, value: string): string[] {
  if (/cookie/i.test(name)) {
    return value
      .split(/[;\n]/)
      .filter((p) => !/^\s*(path|domain|expires|max-age|samesite|priority)\s*=/i.test(p))
      .map((p) => p.slice(p.indexOf('=') + 1).trim());
  }
  return [value.replace(/^(bearer|basic|token|digest)\s+/i, '')];
}

function remember(p: Pass, name: string, value: string): void {
  // Not text with spaces: translation files have "forgot_password": "Forgot your password?".
  if (/password|passwd/i.test(name) && !/\s/.test(value)) return void p.found.typed.add(value);
  // Only values that look generated: "session: active" must not mask every "active".
  for (const part of secretParts(name, value)) if (part.length >= 8 && !/\s/.test(part) && (/\d/.test(part) || part.length >= 20)) p.found.other.add(part);
}

function mask(p: Pass, name: string, value: unknown, rule: string): unknown {
  if (typeof value !== 'string' || isMasked(value)) return value;
  if (rule === 'password field') p.found.typed.add(value);
  else remember(p, name, value);
  p.hit(rule);
  return REDACTED;
}

const str = (v: unknown) => (typeof v === 'string' ? v : undefined);

/** `{type:'before', callId, params:{selector|locator, value|text}}`: an action that typed something. */
function typedAction(obj: Json): { value: string; key: 'value' | 'text'; field: string; callId?: string } | undefined {
  const params = obj.params as Json | undefined;
  if (!params || typeof params !== 'object' || typeof obj.callId !== 'string') return;
  const key = typeof params.value === 'string' ? 'value' : typeof params.text === 'string' ? 'text' : undefined;
  if (!key || !/fill|type|insertText|pw:api/i.test(`${str(obj.method) ?? ''} ${str(obj.apiName) ?? ''}`)) return;
  return { value: params[key] as string, key, field: [params.selector, params.locator, obj.subtitle].filter((x) => typeof x === 'string').join(' '), callId: obj.callId };
}

/**
 * The attributes of an input that holds a secret. Its type says so, or its id, name or autocomplete:
 * a one-time code field is often labelled just "Code", and "show password" turns the type into text.
 */
function isSecretInput(attrs: Json): boolean {
  const type = str(attrs.type)?.toLowerCase();
  if (type === 'password') return true;
  if (typeof attrs.__playwright_value_ !== 'string' || /^(checkbox|radio|button|submit|reset|range|color)$/.test(type ?? '')) return false;
  return SECRET_FIELD.test([attrs.id, attrs.name, attrs.autocomplete].filter((x) => typeof x === 'string').join(' '));
}

const TYPED_TITLE = /^((?:Fill|Type|Insert)\b[^"]*)"([\s\S]*)"$/;

/** Part of a password typed in pieces, e.g. fill("abc") then pressSequentially("def"). */
const partOfTyped = (p: Pass, value: string) => value.length >= 3 && [...p.found.typed].some((s) => s !== value && s.includes(value));

function walkObject(obj: Json, p: Pass, keyHint?: string): Json {
  const out: Json = {};
  // HAR-style {name, value} pairs (headers, cookies, query params): decide by the pair's name.
  // Not the attributes of an input, which may have both too: those are handled below.
  const isInput = '__playwright_value_' in obj || str(obj.type)?.toLowerCase() === 'password';
  if (typeof obj.name === 'string' && 'value' in obj && !isInput && Object.keys(obj).length <= 12) {
    // Every cookie value is a credential, whatever the cookie is called ("sid", "connect.sid", …).
    const inCookies = keyHint !== undefined && /cookie/i.test(keyHint);
    const sensitive = SENSITIVE_NAME.test(obj.name) || inCookies;
    for (const [k, v] of Object.entries(obj)) {
      out[k] = k === 'value' && sensitive && typeof v === 'string' ? mask(p, inCookies ? 'value' : obj.name, v, inCookies ? 'cookie' : 'sensitive field') : walk(v, p, k);
    }
    return out;
  }
  for (const [k, v] of Object.entries(obj)) out[k] = walk(v, p, k);

  // A password input in a page snapshot: ["INPUT", {type: "password", __playwright_value_: "…"}]
  if (isSecretInput(obj)) {
    for (const k of ['__playwright_value_', 'value']) if (typeof obj[k] === 'string') out[k] = mask(p, 'password', obj[k], 'password field');
  }

  const action = typedAction(obj);
  if (action && !isMasked(action.value) && (SECRET_FIELD.test(action.field) || p.found.typed.has(action.value) || partOfTyped(p, action.value))) {
    p.found.calls.add(action.callId!);
    if (!partOfTyped(p, action.value)) p.found.typed.add(action.value);
    p.hit('typed password');
    (out.params as Json)[action.key] = REDACTED;
  }
  // Titles and log lines of those calls, and steps of the HTML report (title + subtitle, no params).
  const title = str(obj.title)?.match(TYPED_TITLE);
  if (title && !isMasked(title[2]!)) {
    const value = title[2]!;
    const known = typeof obj.callId === 'string' && p.found.calls.has(obj.callId);
    const step = typeof obj.subtitle === 'string' && (SECRET_FIELD.test(obj.subtitle) || p.found.typed.has(value) || partOfTyped(p, value));
    if (known || step) {
      if (step && !partOfTyped(p, value)) p.found.typed.add(value);
      p.hit('typed password');
      out.title = `${title[1]}"${REDACTED}"`;
    }
  }
  if (obj.type === 'log' && typeof obj.callId === 'string' && p.found.calls.has(obj.callId) && typeof obj.message === 'string') {
    const message = obj.message.replace(/((?:fill|type|insertText)\()"[\s\S]*"\)/, `$1"${REDACTED}")`);
    if (message !== obj.message) {
      p.hit('typed password');
      out.message = message;
    }
  }
  return out;
}

function walk(value: unknown, p: Pass, keyHint?: string): unknown {
  if (typeof value === 'string') {
    if (keyHint && SENSITIVE_NAME.test(keyHint) && value.length > 0) return mask(p, keyHint, value, 'sensitive field');
    return p.collect ? value : redactSecrets(value, p.opts);
  }
  if (Array.isArray(value)) return value.map((v) => walk(v, p, keyHint));
  if (value && typeof value === 'object') return walkObject(value as Json, p, keyHint);
  return value;
}

function parse(line: string): { json: unknown } | undefined {
  try {
    return { json: JSON.parse(line) };
  } catch {
    return undefined;
  }
}

/** UTF-8 text, or undefined for binary data. */
function asText(data: Uint8Array): string | undefined {
  if (data.includes(0)) return undefined;
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(data);
  } catch {
    return undefined;
  }
}

const isZip = (data: Uint8Array) => data[0] === 0x50 && data[1] === 0x4b && data[2] === 3 && data[3] === 4;

function unzipOrUndefined(data: Uint8Array): Record<string, Uint8Array> | undefined {
  try {
    return unzipSync(data);
  } catch {
    return undefined;
  }
}

/** First pass over one file: adds the secrets it can recognise to `found`. */
export function collectSecrets(name: string, data: Uint8Array, found: FoundSecrets): void {
  if (MEDIA.test(name)) return;
  if (isZip(data)) {
    // Call ids ("call@12") are only unique inside one zip.
    const inner = { ...found, calls: new Set<string>() };
    for (const [n, d] of Object.entries(unzipOrUndefined(data) ?? {})) collectSecrets(n, d, inner);
    return;
  }
  if (name.startsWith('src/') || (data.length > MAX_TEXT_ENTRY && !IS_JSON.test(name))) return;
  const text = asText(data);
  if (text === undefined) return;
  const p: Pass = { opts: {}, found, collect: true, hit: () => {} };
  if (JSON_LINES.test(name)) {
    for (const line of text.split('\n')) if (line.trim()) walk(parse(line)?.json, p);
  } else if (/^\s*[[{]/.test(text)) {
    walk(parse(text)?.json, p);
  }
}

const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Every way a secret may be written in the files: as is, JSON-escaped (also twice), URL- and HTML-encoded, quoted in code. */
function spellings(s: string): string[] {
  const json = JSON.stringify(s).slice(1, -1);
  const unicode = json.replace(/[<>&'\u2028\u2029]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
  // Lone surrogates can't be URL-encoded.
  const wellFormed = s.replace(/[\uD800-\uDFFF]/g, (c, i: number) => (isPaired(s, i) ? c : '\uFFFD'));
  const url = encodeURIComponent(wellFormed);
  const form = new URLSearchParams({ a: wellFormed }).toString().slice(2); // also encodes ! ' ( ) and uses +
  const html = s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const attr = html.replace(/"/g, '&quot;');
  const code = s.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
  // The same characters as bytes, for binary bodies (read as Latin-1).
  const bytes = strFromU8(strToU8(s), true);
  return [s, json, JSON.stringify(json).slice(1, -1), unicode, url, url.replace(/%20/g, '+'), form, html, attr, attr.replace(/'/g, '&#39;'), attr.replace(/'/g, '&#x27;'), code, bytes];
}

function isPaired(s: string, i: number): boolean {
  const c = s.charCodeAt(i);
  const other = c < 0xdc00 ? s.charCodeAt(i + 1) : s.charCodeAt(i - 1);
  return c < 0xdc00 ? other >= 0xdc00 && other <= 0xdfff : other >= 0xd800 && other <= 0xdbff;
}

/** One pattern for all secrets worth looking for, longest first. */
function knownPattern(found: FoundSecrets): RegExp | undefined {
  const all = new Set<string>();
  for (const s of [...found.typed, ...found.other]) if (s.length >= MIN_HUNTED && !ORDINARY.test(s) && !isMasked(s)) for (const v of spellings(s)) all.add(v);
  if (!all.size) return undefined;
  return new RegExp([...all].sort((a, b) => b.length - a.length).map(escapeRegExp).join('|'), 'g');
}

/**
 * Second pass: returns a function that gives a cleaned copy of one file, masking what `found` holds
 * and every known pattern. A file with nothing to mask comes back unchanged (the same object).
 * Throws for a zip that can't be read: the caller must not publish that file.
 */
export function cleaner(opts: RedactOptions, found: FoundSecrets, known = knownPattern(found)) {
  return function clean(name: string, data: Uint8Array): { data: Uint8Array; hits: RedactHit[]; media: number } {
    if (MEDIA.test(name)) return { data, hits: [], media: 1 };
    if (isZip(data)) {
      const entries: Record<string, Uint8Array> = unzipSync(data);
      const own = { ...found, calls: new Set<string>() };
      for (const [n, d] of Object.entries(entries)) collectSecrets(n, d, own);
      const cleanEntry = cleaner(opts, own, known);
      const hits: RedactHit[] = [];
      let media = 0;
      for (const [n, d] of Object.entries(entries)) {
        const r = cleanEntry(n, d);
        entries[n] = r.data;
        media += r.media;
        hits.push(...r.hits.map((h) => ({ ...h, entry: h.entry === n ? n : `${n} › ${h.entry}` })));
      }
      return { data: hits.length ? zipSync(entries, { level: 6 }) : data, hits, media };
    }
    if (/\.zip$/i.test(name) && !(data[0] === 0x50 && data[1] === 0x4b)) throw new Error('not a readable zip file');
    const counts = new Map<string, number>();
    const hit = (rule: string) => counts.set(rule, (counts.get(rule) ?? 0) + 1);
    const done = (out: () => Uint8Array) => ({ data: counts.size ? out() : data, hits: [...counts].map(([rule, count]) => ({ entry: name, rule, count })), media: 0 });
    const p: Pass = { opts: { ...opts, known, onHit: hit }, found, collect: false, hit };

    const text = asText(data);
    if (text === undefined) {
      // Binary (a multipart upload, a protobuf body). Very large ones: only secrets we already know.
      const raw = strFromU8(data, true);
      const out = data.length <= MAX_TEXT_ENTRY ? redactSecrets(raw, p.opts) : known ? raw.replace(known, () => (hit(KNOWN_RULE), REDACTED)) : raw;
      return done(() => strToU8(out, true));
    }
    if (JSON_LINES.test(name)) {
      const out = text.split('\n').map((line) => {
        if (!line.trim()) return line;
        const before = [...counts.values()].reduce((a, b) => a + b, 0);
        const parsed = parse(line);
        const cleaned = parsed ? JSON.stringify(walk(parsed.json, p)) : redactSecrets(line, p.opts);
        // Keep Playwright's own bytes for lines without a secret.
        return [...counts.values()].reduce((a, b) => a + b, 0) === before ? line : cleaned;
      });
      return done(() => strToU8(out.join('\n')));
    }
    if (data.length > MAX_TEXT_ENTRY && !IS_JSON.test(name)) {
      hit(TOO_LARGE_RULE);
      return done(() => strToU8(TOO_LARGE));
    }
    const parsed = /^\s*[[{]/.test(text) ? parse(text) : undefined;
    if (parsed) {
      const value = walk(parsed.json, p);
      return done(() => strToU8(JSON.stringify(value, null, /^\s*[[{]\s*\n/.test(text) ? 2 : undefined)));
    }
    const out = redactSecrets(text, p.opts);
    return done(() => strToU8(out));
  };
}

/** Returns a redacted copy of a trace.zip. Throws if the input isn't a zip (caller must not upload it then). */
export function redactTraceZip(input: Uint8Array, opts: TraceRedactOptions = {}): TraceRedactResult {
  const entries = unzipSync(input);
  const found = noSecrets();
  for (const key of ['typed', 'other', 'calls'] as const) for (const s of opts.secrets?.[key] ?? []) found[key].add(s);
  for (const [name, data] of Object.entries(entries)) collectSecrets(name, data, found);

  const clean = cleaner(opts, found);
  const out: Record<string, Uint8Array> = {};
  const hits: RedactHit[] = [];
  let droppedSourceFiles = 0;
  let media = 0;
  for (const [name, data] of Object.entries(entries)) {
    if (name.startsWith('src/') && !opts.keepSource) {
      droppedSourceFiles++;
      continue;
    }
    const r = clean(name, data);
    out[name] = r.data;
    media += r.media;
    hits.push(...r.hits.map((h) => ({ ...h, entry: h.entry === name ? name : `${name} › ${h.entry}` })));
  }
  return { bytes: zipSync(out, { level: 6 }), droppedSourceFiles, hits, shortSecrets: shortSecretCount(found), media };
}

export const shortSecretCount = (found: FoundSecrets) => [...found.typed].filter((s) => s.length < MIN_HUNTED && s.length > 0).length;

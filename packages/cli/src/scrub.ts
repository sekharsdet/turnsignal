import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import {
  cleaner,
  collectSecrets,
  noSecrets,
  redactTraceZip,
  shortSecretCount,
  TOO_LARGE_RULE,
  type FoundSecrets,
  type RedactHit,
  type RedactOptions,
} from '@reportee/shared';

/**
 * `turnsignal scrub` (ADR-057): removes secrets from Playwright traces, HTML reports and blob reports
 * before CI uploads them. Local only: no token, no network.
 *
 * Unlike our other commands it fails CLOSED. A file that can't be read or cleaned is an error
 * (exit 1), because the next CI step usually publishes these files.
 */

export const DEFAULT_PATHS = ['test-results', 'playwright-report', 'blob-report'];

export interface ScrubOptions extends RedactOptions {
  cwd: string;
  paths?: string[];
  /** Report only; change nothing. */
  check?: boolean;
  /** Write cleaned copies here instead of changing the files. */
  out?: string;
}

export interface ScrubResult {
  files: number;
  changed: { file: string; hits: RedactHit[] }[];
  failures: { file: string; reason: string }[];
  /** Screenshots, video and fonts: can't be checked. */
  media: number;
  shortSecrets: number;
}

interface FileEntry {
  abs: string;
  /** Relative to cwd, with forward slashes. */
  name: string;
  /** Playwright's own trace viewer files: no test data in them. */
  viewer: boolean;
}

/** The report data inside the HTML report: a base64 zip ("UEsDB" is how every zip starts). */
const EMBEDDED_ZIP = /data:application\/zip;base64,(UEsDB[A-Za-z0-9+/=]+)/;
const isHtml = (name: string) => /\.html?$/i.test(name);
const message = (err: unknown) => {
  if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return 'not found';
  return err instanceof Error ? err.message : String(err);
};

function listFiles(abs: string, cwd: string, failures: ScrubResult['failures'], viewer = false): FileEntry[] {
  const rel = path.relative(cwd, abs);
  const name = (rel.startsWith('..') || path.isAbsolute(rel) ? abs : rel).split(path.sep).join('/');
  try {
    if (!statSync(abs).isDirectory()) return [{ abs, name, viewer }];
    const out: FileEntry[] = [];
    for (const e of readdirSync(abs, { withFileTypes: true })) {
      const child = path.join(abs, e.name);
      if (e.isSymbolicLink() && statSync(child).isDirectory()) {
        failures.push({ file: `${name}/${e.name}`, reason: 'a link to another folder is not followed; pass that folder as a path' });
        continue;
      }
      const isViewer = viewer || (e.name === 'trace' && e.isDirectory() && existsSync(path.join(abs, 'index.html')) && existsSync(path.join(child, 'sw.bundle.js')));
      out.push(...listFiles(child, cwd, failures, isViewer));
    }
    return out;
  } catch (err) {
    failures.push({ file: name, reason: message(err) });
    return [];
  }
}

/** The zip inside a Playwright HTML report; undefined for any other HTML file. */
function embeddedReport(html: string): { zip: Uint8Array; replace(zip: Uint8Array): string } | undefined {
  const m = EMBEDDED_ZIP.exec(html);
  if (!m) {
    if (html.includes('playwrightReportBase64')) throw new Error('this HTML report stores its data in a way this version does not know');
    return undefined;
  }
  const start = m.index + m[0].length - m[1]!.length;
  return {
    zip: Buffer.from(m[1]!, 'base64'),
    replace: (zip) => html.slice(0, start) + Buffer.from(zip).toString('base64') + html.slice(start + m[1]!.length),
  };
}

const isZipFile = (data: Uint8Array) => data[0] === 0x50 && data[1] === 0x4b && data[2] === 3 && data[3] === 4;

function cleanFile(f: FileEntry, data: Uint8Array, opts: RedactOptions, found: FoundSecrets, clean: ReturnType<typeof cleaner>) {
  const zipOpts = { values: opts.values, patterns: opts.patterns, secrets: { ...found, calls: new Set<string>() }, keepSource: true };
  if (isZipFile(data)) {
    const r = redactTraceZip(data, zipOpts);
    return { data: r.hits.length ? r.bytes : data, hits: r.hits, media: r.media };
  }
  if (isHtml(f.name)) {
    const report = embeddedReport(Buffer.from(data).toString('utf8'));
    if (report) {
      const r = redactTraceZip(report.zip, zipOpts);
      return { data: r.hits.length ? Buffer.from(report.replace(r.bytes), 'utf8') : data, hits: r.hits, media: r.media };
    }
  }
  const r = clean(f.name, data);
  // Inside a trace the content is left out; a file of the user's own is not ours to empty.
  if (r.hits.some((h) => h.rule === TOO_LARGE_RULE)) throw new Error('text file over 10 MB, too large to check');
  return { ...r, hits: r.hits.map((h) => ({ ...h, entry: '' })) };
}

/** Writes next to the target, then swaps, so a full disk never leaves half a file. */
function writeFile(target: string, data: Uint8Array, mode?: number): void {
  const tmp = `${target}.turnsignal-tmp`;
  try {
    writeFileSync(tmp, data, { mode });
    renameSync(tmp, target);
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  }
}

export function scrub(opts: ScrubOptions): ScrubResult {
  const result: ScrubResult = { files: 0, changed: [], failures: [], media: 0, shortSecrets: 0 };
  const fail = (file: string, err: unknown) => result.failures.push({ file, reason: message(err) });

  const asked = opts.paths?.length ? opts.paths : DEFAULT_PATHS.filter((p) => existsSync(path.resolve(opts.cwd, p)));
  const roots = asked.map((p) => path.resolve(opts.cwd, p));
  const outDir = opts.out === undefined ? undefined : path.resolve(opts.cwd, opts.out);
  if (outDir && roots.some((r) => !path.relative(r, outDir).startsWith('..') && !path.isAbsolute(path.relative(r, outDir)))) {
    fail(opts.out!, '--out must be outside the folders being cleaned');
    return result;
  }
  const seen = new Set<string>();
  const files = roots.flatMap((r) => listFiles(r, opts.cwd, result.failures)).filter((f) => !seen.has(f.abs) && seen.add(f.abs));
  result.files = files.length;

  // First every file, so a password typed in one trace is also found in the report and the other traces.
  const found = noSecrets();
  for (const v of opts.values ?? []) found.other.add(v);
  for (const f of files) {
    if (f.viewer) continue;
    try {
      const data = readFileSync(f.abs);
      const report = isHtml(f.name) ? embeddedReport(data.toString('utf8')) : undefined;
      collectSecrets(f.name, report?.zip ?? data, found);
    } catch {
      // Reported below, where the same file is read again.
    }
  }
  result.shortSecrets = shortSecretCount(found);

  const clean = cleaner({ values: opts.values, patterns: opts.patterns }, { ...found, calls: new Set() });
  for (const f of files) {
    try {
      const target = outDir ? path.join(outDir, path.isAbsolute(f.name) ? path.basename(f.name) : f.name) : f.abs;
      if (outDir && !opts.check) {
        if (path.isAbsolute(f.name)) throw new Error('--out only works for paths inside the current folder');
        mkdirSync(path.dirname(target), { recursive: true });
      }
      if (f.viewer) {
        if (outDir && !opts.check) copyFileSync(f.abs, target);
        continue;
      }
      const data = readFileSync(f.abs);
      const r = cleanFile(f, data, opts, found, clean);
      result.media += r.media;
      if (!opts.check && (r.hits.length || outDir)) writeFile(target, r.data, statSync(f.abs).mode);
      if (r.hits.length) result.changed.push({ file: f.name, hits: r.hits });
    } catch (err) {
      fail(f.name, err);
    }
  }
  return result;
}

const n = (count: number, one: string, many = `${one}s`) => `${count} ${count === 1 ? one : many}`;
const MAX_ENTRIES = 8;
const MAX_FILES = 20;

/** What was found and where; never the secret itself. */
export function renderScrub(r: ScrubResult, opts: { check?: boolean; out?: string }): string {
  const lines: string[] = [];
  const places = r.changed.reduce((a, c) => a + c.hits.reduce((b, h) => b + h.count, 0), 0);
  if (!r.files && !r.failures.length) return `Nothing to check: no ${DEFAULT_PATHS.join(', ')} folder here. Pass the folder or file to check.`;
  if (r.changed.length) {
    lines.push(
      opts.check
        ? `Found secrets in ${n(places, 'place')} in ${n(r.changed.length, 'file')} (of ${r.files}). Nothing was changed; run without --check to clean.`
        : `Removed secrets from ${n(places, 'place')} in ${n(r.changed.length, 'file')} (of ${r.files})${opts.out ? `; clean copies are in ${opts.out}` : ''}.`,
    );
    for (const c of r.changed.slice(0, MAX_FILES)) {
      lines.push('', c.file);
      const byEntry = new Map<string, string[]>();
      for (const h of c.hits) byEntry.set(h.entry, [...(byEntry.get(h.entry) ?? []), `${h.rule} ×${h.count}`]);
      const entries = [...byEntry];
      for (const [entry, rules] of entries.slice(0, MAX_ENTRIES)) lines.push(`  ${entry ? `${entry}: ` : ''}${rules.join(', ')}`);
      if (entries.length > MAX_ENTRIES) lines.push(`  and ${entries.length - MAX_ENTRIES} more entries`);
    }
    if (r.changed.length > MAX_FILES) lines.push('', `and ${n(r.changed.length - MAX_FILES, 'more file')}`);
  } else if (!r.failures.length) {
    lines.push(`No secrets found in ${n(r.files, 'file')}${opts.out && !opts.check ? `; copies are in ${opts.out}` : ''}.`);
  }
  if (r.failures.length) {
    if (lines.length) lines.push('');
    lines.push(`Could not clean ${n(r.failures.length, 'file')}. Don't upload ${r.failures.length === 1 ? 'it' : 'them'}:`);
    for (const f of r.failures) lines.push(`  ${f.file}: ${f.reason}`);
  }
  lines.push('');
  if (r.shortSecrets) lines.push(`${n(r.shortSecrets, 'typed secret')} under 6 characters: masked where typed, but too short to search for, so it can still be in the test source.`);
  lines.push(`Not checked: text inside images and videos${r.media ? ` (${n(r.media, 'media file')} here)` : ''}. A secret in an unusual format can be missed; add a pattern with TURNSIGNAL_REDACT.`);
  return lines.join('\n');
}

export const scrubExitCode = (r: ScrubResult, opts: { check?: boolean }) => (r.failures.length || (opts.check && r.changed.length) ? 1 : 0);

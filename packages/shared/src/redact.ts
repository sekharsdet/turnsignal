/**
 * Secret redaction (ADR-022). Applied in the reporter before anything leaves CI, and again on the
 * server as a safety net. Errors from real test suites routinely contain credentials: URLs with
 * user:pass, Authorization headers, API keys in request bodies, tokens printed by helpers.
 */

export const REDACTED = '[REDACTED]';
/** Rule name for a secret recognised in one place and found again in another. */
export const KNOWN_RULE = 'copy of a secret';

/** Well-known credential formats (value is replaced entirely). */
const TOKEN_PATTERNS: RegExp[] = [
  // PEM and PGP private keys; a key cut off before its END line is redacted to the end of the text.
  /-----BEGIN [A-Z ]*PRIVATE KEY[A-Z ]*-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY[A-Z ]*-----|$)/g,
  /\bgh[pousr]_[A-Za-z0-9]{30,}\b/g, // GitHub tokens
  /\bgithub_pat_[A-Za-z0-9_]{40,}\b/g,
  /\bnpm_[A-Za-z0-9]{30,}\b/g,
  /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g, // AWS access key id
  /\bxox[abposr]-[A-Za-z0-9-]{10,}\b/g, // Slack
  /\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}\b/g, // Stripe
  /\bAIza[0-9A-Za-z_-]{35}\b/g, // Google API key
  /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, // JWT
  /\b(?:rpt|tsk)_[A-Za-z0-9_-]{20,}\b/g, // our own project tokens
  /\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{20,}/g, // OpenAI and Anthropic API keys
  /\bgl(?:pat|dt|rt|ptt|cbt|oas)-[A-Za-z0-9_-]{20,}/g, // GitLab tokens
];

/** Patterns that keep a readable prefix and redact only the secret part (group 2). */
const CONTEXT_PATTERNS: RegExp[] = [
  // Authorization: Bearer xxx / Basic xxx / Token xxx (headers, curl output, logs)
  /(\b(?:authorization|proxy-authorization)\b["']?\s*[:=]\s*["']?(?:bearer|basic|token|digest)?\s*)([^\s"',;]+)/gi,
  /(\b(?:bearer|basic)\s+)([A-Za-z0-9._~+/=-]{8,})/gi,
  // A whole Cookie / Set-Cookie header value (every cookie in it, not only the first)
  /(\b(?:set-)?cookie\b["']?\s*:\s*["']?)([^\r\n"']+)/gi,
  // Webhook URLs whose path is the secret (Slack, Discord)
  /(\bhooks\.slack\.com\/(?:services|workflows|triggers)\/)([A-Za-z0-9/_-]+)/gi,
  /(\bdiscord(?:app)?\.com\/api\/webhooks\/\d+\/)([A-Za-z0-9_-]+)/gi,
  // Azure storage connection strings and SAS signatures
  /(\b(?:AccountKey|SharedAccessKey|SharedAccessSignature)=)([^;\s"'&]+)/gi,
  /([?&]sig=)([^&\s"']+)/gi,
  // Credentials embedded in URLs: scheme://user:password@host
  /(\b[a-z][a-z0-9+.-]{0,30}:\/\/[^\s/:@]+:)([^\s/@]+)(?=@)/gi,
  // key=value, key: value and "key": "value" for secret-looking keys
  // (bounded: an open-ended prefix takes minutes on megabytes of base64url text)
  /(\b[\w-]{0,64}(?:password|passwd|pwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|client[_-]?secret|session[_-]?id|cookie)[\w-]{0,64}["']?\s*[:=]\s*["']?)([^\s"'&,;}]{4,})/gi,
];

/** Source code that reads a secret from the environment doesn't contain the secret. */
const ENV_REFERENCE = /^(?:\$\{)?process\.env\b[\w.]*[!)}\]`]*$/;

export interface RedactOptions {
  /** Exact strings to mask (e.g. values of secret-looking environment variables). */
  values?: readonly string[];
  /** Extra patterns; the whole match is masked. */
  patterns?: readonly RegExp[];
  /** One prebuilt global pattern of secrets found elsewhere in the same files (ADR-057). */
  known?: RegExp;
  /** Called with the rule's name for every value masked; never with the value. */
  onHit?: (rule: string) => void;
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function redactSecrets(text: string, opts: RedactOptions = {}): string {
  if (!text) return text;
  let out = text;
  const masked = (rule: string) => () => {
    opts.onHit?.(rule);
    return REDACTED;
  };
  if (opts.known) out = out.replace(opts.known, masked(KNOWN_RULE));
  for (const v of opts.values ?? []) {
    if (v.length >= 8) out = out.replace(new RegExp(escapeRegExp(v), 'g'), masked('environment secret'));
  }
  for (const p of opts.patterns ?? []) out = out.replace(new RegExp(p.source, p.flags.includes('g') ? p.flags : `${p.flags}g`), masked('your pattern'));
  for (const p of TOKEN_PATTERNS) out = out.replace(p, masked('token or key format'));
  for (const p of CONTEXT_PATTERNS) {
    out = out.replace(p, (m: string, prefix: string, secret: string) => {
      if (ENV_REFERENCE.test(secret)) return m;
      if (secret !== REDACTED) opts.onHit?.('labelled secret');
      return `${prefix}${REDACTED}`;
    });
  }
  return out;
}

const SECRET_ENV_NAME = /(TOKEN|SECRET|PASSWORD|PASSWD|PWD|KEY|CREDENTIAL|AUTH|COOKIE|SESSION)/i;
/** Values that are secret-named but not secret, and would cause noisy false positives. */
const NOT_SECRET = new Set(['true', 'false', 'null', 'undefined']);

/** Values of environment variables whose names look secret (≥ 8 chars), longest first. */
export function secretEnvValues(env: Record<string, string | undefined>): string[] {
  const values = new Set<string>();
  for (const [name, value] of Object.entries(env)) {
    if (!value || value.length < 8 || NOT_SECRET.has(value.toLowerCase())) continue;
    if (SECRET_ENV_NAME.test(name)) values.add(value);
  }
  return [...values].sort((a, b) => b.length - a.length);
}

/** Parse user patterns from TURNSIGNAL_REDACT (comma-separated regex sources). Invalid ones are skipped. */
export function parseRedactPatterns(spec: string | undefined): RegExp[] {
  if (!spec) return [];
  const out: RegExp[] = [];
  for (const src of spec.split(',').map((s) => s.trim()).filter(Boolean)) {
    try {
      out.push(new RegExp(src, 'g'));
    } catch {
      // ignore invalid patterns rather than failing the run
    }
  }
  return out;
}

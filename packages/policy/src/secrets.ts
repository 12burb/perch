/**
 * Secret scanning (spec §5.7 "secret scanning on every agent diff before commit"; task 2.12).
 *
 * An agent that writes a key into a file is one `git commit` away from a key in somebody's history,
 * and history is the one place a secret cannot be taken out of. So every diff is read before it is
 * committed, and a line that looks like a credential stops the commit until a person says otherwise.
 *
 * Pure, and only ever shown what it was given: the scanner returns where it found something and a
 * masked sample, never the secret itself.
 */

import { globToRegExp } from "./document.ts";

export type SecretRule = {
  /** What it is, in the words a card uses. */
  id: string;
  name: string;
  pattern: RegExp;
  /** A match this rule never counts: a placeholder, an example, a redacted value. */
  ignore?: RegExp;
  /** Whether a value the shape fits could be a secret at all. */
  accept?: (value: string) => boolean;
};

/** A value nobody needs to worry about: a placeholder, an example, or something already masked. */
const PLACEHOLDER =
  /(x{6,}|\.{3,}|\*{4,}|<[^>]+>|\$\{[^}]+\}|\byour[-_]?|\bexample\b|\bplaceholder\b|\bredacted\b|\bchangeme\b|\bdummy\b|\bfake\b|\bsample\b|\btest[-_]?key\b)/i;

/** The one rule that goes by a name and not by the value's own shape. */
const GENERIC = "generic.assignment";

/** Words with something between them: a slug, a path, a member of an object, a version, a date. */
const WORDS = /^(?:[a-z]+\d{0,3}|\d+[a-z]?)(?:[-._/:=+]+(?:[a-z]+\d{0,3}|\d+[a-z]?))+$/i;

/**
 * Whether a value beside a name that says secret is one, and not a name somebody chose
 * (`generateAccessTokenV2`, `claude-3-5-sonnet-20241022`): letters and digits mixed as nobody would
 * write them, or letters that are no words, be it for want of an end to one.
 */
function looksSecret(value: string): boolean {
  const said = value.replace(/^[^a-z0-9]+|[^a-z0-9]+$/gi, "");
  const words = said.match(/[A-Z]?[a-z]+|[A-Z]+/g) ?? [];
  if (words.length === 0 || WORDS.test(said)) return false;
  if (said.replace(/\D/g, "").length > 2) return true;
  const letters = words.join("").length / words.length;
  return letters < 4 || letters > 20;
}

/**
 * What a credential looks like. Prefixed tokens first, because a provider's own prefix is the
 * strongest signal there is; then the shapes that need a name beside them to mean anything.
 */
export const SECRET_RULES: readonly SecretRule[] = [
  { id: "aws.access_key", name: "an AWS access key id", pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/ },
  {
    id: "aws.secret_key",
    name: "an AWS secret access key",
    pattern: /\baws_secret_access_key\s*[=:]\s*["']?([A-Za-z0-9/+=]{40})\b/i,
  },
  {
    id: "github.token",
    name: "a GitHub token",
    pattern: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{36,}\b|\bgithub_pat_[A-Za-z0-9_]{60,}\b/,
  },
  {
    id: "openai.key",
    name: "an OpenAI key",
    pattern: /\bsk-(?!ant-)(?:proj-)?[A-Za-z0-9_-]{32,}\b/,
  },
  { id: "anthropic.key", name: "an Anthropic key", pattern: /\bsk-ant-[A-Za-z0-9_-]{24,}\b/ },
  { id: "google.key", name: "a Google API key", pattern: /\bAIza[0-9A-Za-z_-]{35}\b/ },
  { id: "slack.token", name: "a Slack token", pattern: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/ },
  {
    id: "stripe.key",
    name: "a Stripe secret key",
    pattern: /\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}\b/,
  },
  { id: "npm.token", name: "an npm token", pattern: /\bnpm_[A-Za-z0-9]{36}\b/ },
  { id: "hf.token", name: "a Hugging Face token", pattern: /\bhf_[A-Za-z0-9]{32,}\b/ },
  { id: "xai.key", name: "an xAI key", pattern: /\bxai-[A-Za-z0-9]{32,}\b/ },
  {
    id: "private_key",
    name: "a private key",
    pattern: /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP |ENCRYPTED )?PRIVATE KEY(?: BLOCK)?-----/,
  },
  {
    id: "connection_string",
    name: "a password in a connection string",
    pattern: /\b[a-z][a-z0-9+.-]{0,30}:\/\/[^\s:/@]+:([^\s:/@]{8,})@[^\s/]+/i,
  },
  {
    id: GENERIC,
    name: "something that reads like a secret",
    // `SESSION_SECRET=…`, `"clientSecret": "…"`: a word for secret anywhere in a name, then a long
    // value, in quotes or not. What is left of the name has an end to it, or one long line of a
    // bundle would take minutes.
    pattern: new RegExp(
      [
        "(?:api[_-]?key|secret|token|passw(?:or)?d|credential|private[_-]?key|service[_-]?role[_-]?key)",
        String.raw`[\w.-]{0,64}\\?["'\`]?\s*(?::\s*[\w.]{1,40}\s*=|:=|=>|[=:])\s*\\?["'\`]?`,
        String.raw`([A-Za-z0-9/+_=.-]{20,})(?![\w/+=.([-])`,
      ].join(""),
      "i",
    ),
    accept: looksSecret,
  },
];

export type SecretFinding = {
  rule: string;
  name: string;
  /** The file the line was added to, as the diff names it. */
  path: string;
  /** Which added line it was, counting from one within the file's added lines. */
  line: number;
  /** Enough of it to recognise, never enough to use. */
  sample: string;
};

export type ScanOptions = {
  /** Files a finding is expected in: `.env.example`, fixtures, a scanner's own tests. */
  ignorePaths?: readonly string[];
  rules?: readonly SecretRule[];
};

/** Paths where a key-shaped string is the point rather than a mistake. */
export const DEFAULT_IGNORED_PATHS: readonly string[] = [
  "**/*.example",
  "**/*.example.*",
  "**/.env.example",
  "**/.env.sample",
  "**/*.snap",
  "**/fixtures/**",
  "**/__fixtures__/**",
  "**/testdata/**",
];

/** The first and last few characters, with the middle taken out. */
export function mask(value: string): string {
  const trimmed = value.trim();
  if (trimmed.length <= 12) return `${trimmed.slice(0, 2)}…`;
  return `${trimmed.slice(0, 4)}…${trimmed.slice(-4)}`;
}

/** A file's name as a diff has it: git puts one with a quote, a tab or a line break in it in quotes. */
function nameIn(raw: string): string {
  const name = raw.replace(/\t$/, "").trim();
  if (!name.startsWith('"') || !name.endsWith('"')) return name;
  const bytes: number[] = [];
  const encoder = new TextEncoder();
  const escapes: Record<string, string> = {
    a: "\x07",
    b: "\b",
    f: "\f",
    n: "\n",
    r: "\r",
    t: "\t",
    v: "\v",
  };
  for (const [part] of name.slice(1, -1).matchAll(/\\[0-7]{3}|\\.|[^\\]+/gs)) {
    if (/^\\[0-7]{3}$/.test(part)) bytes.push(Number.parseInt(part.slice(1), 8));
    else if (part.startsWith("\\"))
      bytes.push(...encoder.encode(escapes[part[1] ?? ""] ?? part[1]));
    else bytes.push(...encoder.encode(part));
  }
  return new TextDecoder().decode(new Uint8Array(bytes));
}

/** What one line above a file's changes says about which file it is. */
function pathOf(line: string, current: string): string {
  const header = /^\+\+\+ (.+)$/s.exec(line);
  if (header) return nameIn(header[1] ?? "").replace(/^b\//, "");
  const git = /^diff --git (?:a\/.+|"a\/.+") (b\/.+|"b\/.+")$/s.exec(line);
  if (git) return nameIn(git[1] ?? "").replace(/^b\//, "");
  return current;
}

/** Every match on a line, not the first alone: a bundle, or a JSON file, is one line. */
const EVERY = new WeakMap<RegExp, RegExp>();
function every(pattern: RegExp): RegExp {
  let all = EVERY.get(pattern);
  if (!all) {
    all = new RegExp(pattern.source, `${pattern.flags.replace("g", "")}g`);
    EVERY.set(pattern, all);
  }
  return all;
}

function valueOn(text: string, rule: SecretRule): string | null {
  if (!rule.pattern.test(text) || rule.ignore?.test(text)) return null;
  for (const match of text.matchAll(every(rule.pattern))) {
    const value = match[1] ?? match[0];
    if (!PLACEHOLDER.test(value) && (rule.accept?.(value) ?? true)) return value;
  }
  return null;
}

/**
 * Reads a unified diff and answers with what it found in the lines being *added* — a secret being
 * taken out is not a secret being committed. One finding per rule per line, in the order they were
 * found, so a card reads top to bottom; what only looks like a secret beside its name is not said
 * again of a line that has a provider's own token on it.
 */
export function scanDiff(diff: string, options: ScanOptions = {}): SecretFinding[] {
  const rules = options.rules ?? SECRET_RULES;
  const skip = (options.ignorePaths ?? DEFAULT_IGNORED_PATHS).map(globToRegExp);
  const findings: SecretFinding[] = [];
  let path = "";
  let skipped = false;
  let added = 0;
  // Below an `@@` a line is what its first character says it is, so `+++ x` there is `++ x`, added.
  let inHunk = false;
  for (const raw of diff.split("\n")) {
    if (raw.startsWith("diff --git ") || (!inHunk && raw.startsWith("+++ "))) {
      const next = pathOf(raw, path);
      if (next !== path) added = 0;
      path = next;
      skipped = path === "/dev/null" || skip.some((glob) => glob.test(path));
      inHunk = false;
      continue;
    }
    if (raw.startsWith("@@")) {
      inHunk = true;
      continue;
    }
    if (!raw.startsWith("+")) continue;
    added += 1;
    if (skipped) continue;
    const text = raw.slice(1).replace(/\r$/, "");
    let found = false;
    for (const rule of rules) {
      if (found && rule.id === GENERIC) continue;
      const value = valueOn(text, rule);
      if (value === null) continue;
      found = true;
      findings.push({
        rule: rule.id,
        name: rule.name,
        path: path || "(unknown)",
        line: added,
        sample: mask(value),
      });
    }
  }
  return findings;
}

/** The same, for a file's whole content rather than a diff of it. */
export function scanText(path: string, text: string, options: ScanOptions = {}): SecretFinding[] {
  const body = text
    .split("\n")
    .map((line) => `+${line}`)
    .join("\n");
  return scanDiff(`+++ b/${path}\n@@\n${body}`, options);
}

/** One thing that must not be repeated, and the name to put in its place. */
export type Redaction = { key: string; value: string };

/**
 * Values shorter than this are left alone: a two-character secret is indistinguishable from
 * ordinary text, and redacting every "1" in a transcript helps nobody.
 */
const REDACT_MIN = 6;

function worthHiding(secrets: readonly Redaction[]): Redaction[] {
  // Longest first, so a value that contains another is taken out whole.
  return secrets
    .filter((one) => one.value.length >= REDACT_MIN)
    .sort((a, b) => b.value.length - a.value.length);
}

/**
 * Takes a project's own secrets out of anything about to be written down (spec §5.7 "never into a
 * model context"; task 2.13). A transcript is a record people read and agents are shown, so what
 * lands in it says `[redacted: DATABASE_URL]` where the value was.
 */
export function redact(text: string, secrets: readonly Redaction[]): string {
  let out = text;
  for (const secret of worthHiding(secrets)) {
    if (!out.includes(secret.value)) continue;
    out = out.split(secret.value).join(`[redacted: ${secret.key}]`);
  }
  return out;
}

/**
 * The same, for text that arrives in pieces (ADR-0196). An agent's reply comes a few characters at
 * a time, so a value is almost never whole in one of them. Only the end of the text that could
 * still turn out to be a value is held back; everything before it is settled and comes out at once,
 * so ordinary words do not wait. `held` goes back in with the next piece, and through `redact` when
 * there is no next one: it may have a shorter value whole inside it.
 */
export function redactStream(
  held: string,
  delta: string,
  secrets: readonly Redaction[],
): { text: string; held: string } {
  const text = held + delta;
  const ready = worthHiding(secrets);
  const longest = ready[0]?.value.length ?? 0;
  let out = "";
  let settled = 0;
  let at = 0;
  while (at < text.length) {
    // Asked before looking for a whole value: one that is complete may be the start of a longer one.
    const left = text.length - at;
    if (left < longest) {
      const tail = text.slice(at);
      if (ready.some((one) => one.value.length > left && one.value.startsWith(tail))) break;
    }
    const hit = ready.find((one) => text.startsWith(one.value, at));
    if (!hit) {
      at += 1;
      continue;
    }
    out += `${text.slice(settled, at)}[redacted: ${hit.key}]`;
    at += hit.value.length;
    settled = at;
  }
  return { text: out + text.slice(settled, at), held: text.slice(at) };
}

/** The same, through whatever shape it is in: an event, a tool's arguments, a file's content. */
export function redactDeep<T>(value: T, secrets: readonly Redaction[]): T {
  const ready = worthHiding(secrets);
  if (ready.length === 0) return value;
  const walk = (input: unknown): unknown => {
    if (typeof input === "string") return redact(input, ready);
    if (Array.isArray(input)) return input.map(walk);
    if (input && typeof input === "object") {
      const out: Record<string, unknown> = {};
      for (const [key, one] of Object.entries(input as Record<string, unknown>)) {
        out[key] = walk(one);
      }
      return out;
    }
    return input;
  };
  return walk(value) as T;
}

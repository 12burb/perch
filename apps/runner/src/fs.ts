/**
 * fs.* on a runner (spec §7.6, task 1.5): list, read, write, stat, and search inside a project, every
 * path resolved inside the project directory, every call through the policy hook. Search is ripgrep
 * (`rg --json`) when the machine has it (the runner image does) and a walk in-process otherwise.
 *
 * On a hosted runner the agent is root, and a root process following a path a member can change
 * is how a link swapped in at the right moment reads someone else's home. So every call here does
 * its reading and writing with the requesting member's filesystem credentials (`asUserFs`), and
 * ripgrep runs as that member (ADR-0171).
 */
import { createHash, randomUUID } from "node:crypto";
import {
  chmodSync,
  type Dirent,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, relative, sep } from "node:path";
import { JSON_RPC_ERRORS, type RunnerRequestParams, RunnerRpcError } from "@perch/events";
import { childEnv } from "./env.ts";
import { readRegularFile, writeRegularFile } from "./files.ts";
import { asUser, asUserFs } from "./identity.ts";
import type { Notify } from "./notify.ts";
import { enforce, type RunnerPolicy } from "./policy.ts";
import { projectDir, resolveInside } from "./projects.ts";

export type FsOptions = {
  root: string;
  policy: RunnerPolicy;
  notify?: Notify;
  /** fs.read returns at most this many bytes (default 2 MiB) and says so. */
  maxReadBytes?: number;
  /** fs.search stops after this many matches unless the request says otherwise (default 500). */
  searchLimit?: number;
  /** How many entries of a directory an answer that may be cut holds (default 10,000). */
  listLimit?: number;
};

type Entry = {
  name: string;
  type: "file" | "dir" | "symlink" | "other";
  size: number;
  mtime: string;
};

function typeOf(stats: { isFile(): boolean; isDirectory(): boolean; isSymbolicLink(): boolean }) {
  if (stats.isSymbolicLink()) return "symlink" as const;
  if (stats.isDirectory()) return "dir" as const;
  if (stats.isFile()) return "file" as const;
  return "other" as const;
}

function dirOf(options: FsOptions, params: { workspace_id: string; project: string }): string {
  const dir = projectDir(options.root, params.workspace_id, params.project);
  if (!existsSync(dir)) throw new Error("project directory does not exist on this runner");
  return dir;
}

function toPosix(path: string): string {
  return path.split(sep).join("/");
}

export async function fsList(
  options: FsOptions,
  params: RunnerRequestParams<"fs.list">,
): Promise<{ entries: Entry[]; truncated?: boolean }> {
  const dir = dirOf(options, params);
  enforce(options.policy, { kind: "fs.list", project: params.project, path: params.path });
  const entries: Entry[] = asUserFs(params.user_id, () => {
    const target = resolveInside(dir, params.path || ".");
    const found: Entry[] = [];
    for (const dirent of readdirSync(target, { withFileTypes: true })) {
      const full = join(target, dirent.name);
      let stats: ReturnType<typeof lstatSync>;
      try {
        stats = lstatSync(full);
      } catch {
        continue;
      }
      found.push({
        name: dirent.name,
        type: typeOf(stats),
        size: stats.isFile() ? stats.size : 0,
        mtime: stats.mtime.toISOString(),
      });
    }
    return found;
  });
  entries.sort((a, b) =>
    a.type === b.type
      ? a.name.localeCompare(b.name)
      : a.type === "dir"
        ? -1
        : b.type === "dir"
          ? 1
          : 0,
  );
  if (!params.cut) return { entries };
  const limit = options.listLimit ?? 10_000;
  return { entries: entries.slice(0, limit), truncated: entries.length > limit };
}

/** What one fs.read hands over at most, and so the largest file that has a version. */
const MAX_READ_BYTES = 2 * 1024 * 1024;

/**
 * Which bytes a file holds (ADR-0207). The bytes and not the clock: a build or a checkout that writes
 * the same text again has not changed the file under anybody.
 */
function versionOf(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("base64url");
}

const BINARY_PROBE = 8000;

function looksBinary(bytes: Uint8Array): boolean {
  const probe = bytes.subarray(0, BINARY_PROBE);
  return probe.includes(0);
}

export async function fsRead(
  options: FsOptions,
  params: RunnerRequestParams<"fs.read">,
): Promise<{
  content: string;
  encoding: "utf8" | "base64";
  size: number;
  truncated: boolean;
  version?: string;
}> {
  const dir = dirOf(options, params);
  enforce(options.policy, { kind: "fs.read", project: params.project, path: params.path });
  const max = options.maxReadBytes ?? MAX_READ_BYTES;
  // Only as much as the cap: a build artifact or a dump in the project is not read whole into the
  // runner's heap on every open, and `truncated` is answered from the size on disk.
  const { bytes, size } = asUserFs(params.user_id, () =>
    readRegularFile(resolveInside(dir, params.path), {
      maxBytes: max,
      inside: dir,
      name: params.path,
    }),
  );
  const truncated = size > max;
  const about = {
    size,
    truncated,
    ...(params.version && !truncated ? { version: versionOf(bytes) } : {}),
  };
  const binary = () =>
    ({ content: Buffer.from(bytes).toString("base64"), encoding: "base64", ...about }) as const;
  if (looksBinary(bytes)) return binary();
  try {
    // `stream`: the cap can fall inside a character, and what is cut off there is not a wrong byte.
    const decoder = new TextDecoder("utf-8", { fatal: true });
    return { content: decoder.decode(bytes, { stream: truncated }), encoding: "utf8", ...about };
  } catch {
    return binary();
  }
}

/** A write based on a version of the file that is not there any more (ADR-0207). */
export class FileChanged extends Error {
  readonly code = JSON_RPC_ERRORS.conflict;
  constructor(path: string, base: string | null) {
    super(
      base === null
        ? `${path} is there already, so it was not written`
        : `${path} has changed since it was read, so it was not written`,
    );
    this.name = "FileChanged";
  }
}

const BYTE_ORDER_MARK = Buffer.from([0xef, 0xbb, 0xbf]);

function startsWithMark(bytes: Uint8Array): boolean {
  return BYTE_ORDER_MARK.equals(bytes.subarray(0, 3));
}

/** Whether the file on disk begins with the mark; one that cannot be read has none to keep. */
function hasMark(target: string): boolean {
  try {
    return startsWithMark(readRegularFile(target, { maxBytes: 3 }).bytes);
  } catch {
    return false;
  }
}

/**
 * The bytes a write puts on disk. A read leaves a byte-order mark out of the text (a parser would
 * trip over it), so nobody who saves what they read knows there was one: it is put back here.
 */
function bytesToWrite(target: string, params: RunnerRequestParams<"fs.write">): Buffer {
  if (params.encoding === "base64") return Buffer.from(params.content, "base64");
  const bytes = Buffer.from(params.content, "utf8");
  return !startsWithMark(bytes) && hasMark(target)
    ? Buffer.concat([BYTE_ORDER_MARK, bytes])
    : bytes;
}

export async function fsWrite(
  options: FsOptions,
  params: RunnerRequestParams<"fs.write">,
): Promise<{ bytes: number; version?: string }> {
  const dir = dirOf(options, params);
  const max = options.maxReadBytes ?? MAX_READ_BYTES;
  // As the member: the file is theirs, the shared group's, group-writable (ADR-0171).
  const { relPath, existed, bytes } = asUserFs(params.user_id, () => {
    // Never through a symlink: a link committed in a repository or made from a shell could point
    // a write at `.git` or outside the project, past the policy's paths (ADR-0164).
    const target = resolveInside(dir, params.path, { throughSymlinks: false });
    const rel = toPosix(relative(dir, target));
    enforce(options.policy, { kind: "fs.write", project: params.project, path: rel });
    const there = existsSync(target);
    if (params.if_match !== undefined) {
      const now = there ? readRegularFile(target, { maxBytes: max, name: params.path }) : null;
      // One too large for a version is not the file anybody was given a version of.
      const same =
        now === null
          ? params.if_match === null
          : now.size <= max && versionOf(now.bytes) === params.if_match;
      if (!same) throw new FileChanged(rel, params.if_match);
    }
    const content = bytesToWrite(target, params);
    mkdirSync(dirname(target), { recursive: true });
    writeAtomically(target, content);
    return { relPath: rel, existed: there, bytes: content };
  });
  options.notify?.({
    method: "fs.changed",
    params: { project: params.project, paths: [relPath], kind: existed ? "change" : "create" },
  });
  // One that is too large for a version has none here either: every save naming it would be refused.
  return { bytes: bytes.length, ...(bytes.length > max ? {} : { version: versionOf(bytes) }) };
}

export async function fsStat(
  options: FsOptions,
  params: RunnerRequestParams<"fs.stat">,
): Promise<{ exists: boolean; type?: Entry["type"]; size?: number; mtime?: string }> {
  const dir = dirOf(options, params);
  enforce(options.policy, { kind: "fs.stat", project: params.project, path: params.path });
  return asUserFs(params.user_id, () => {
    const target = resolveInside(dir, params.path || ".");
    try {
      const stats = lstatSync(target);
      return {
        exists: true,
        type: typeOf(stats),
        size: stats.isFile() ? stats.size : 0,
        mtime: stats.mtime.toISOString(),
      };
    } catch {
      return { exists: false };
    }
  });
}

/**
 * Whole or not at all: written beside the target and renamed over it, so a runner killed mid-write
 * (an idle stop, a SIGTERM) or a reader racing the write (a dev server's watcher, an agent) never
 * sees a truncated file. The file keeps its permissions: a script edited here is still executable.
 * Where the rename is refused (a file held open on Windows) the write goes
 * straight to the target, which is what it always did.
 */
function writeAtomically(target: string, bytes: Buffer): void {
  const temporary = join(dirname(target), `.${basename(target)}.perch-${randomUUID().slice(0, 8)}`);
  const existing = statSync(target, { throwIfNoEntry: false });
  writeFileSync(temporary, bytes);
  try {
    if (existing) chmodSync(temporary, existing.mode & 0o777);
    renameSync(temporary, target);
  } catch {
    try {
      rmSync(temporary, { force: true });
    } catch {
      // the temporary file is the least of it
    }
    writeRegularFile(target, bytes);
  }
}

export type SearchMatch = { path: string; line: number; column: number; text: string };
export type SearchResult = {
  matches: SearchMatch[];
  truncated: boolean;
  tookMs: number;
  engine: "ripgrep" | "builtin";
};

let ripgrepPath: string | null | undefined;
/** Where ripgrep is, once; null when the machine has none. */
export function ripgrep(): string | null {
  if (ripgrepPath === undefined) ripgrepPath = Bun.which("rg");
  return ripgrepPath;
}

type RgMatch = {
  type: string;
  data: {
    path: { text?: string };
    lines: { text?: string };
    line_number: number | null;
    submatches: { start: number }[];
  };
};

/** How much of a line is shown with a match: a bundle or a data file may be one line of megabytes. */
const MATCH_TEXT = 500;

/** The part of a line around a match, `at` characters into it. */
function around(line: string, at: number): string {
  if (line.length <= MATCH_TEXT) return line;
  const start = Math.max(0, Math.min(at - MATCH_TEXT / 5, line.length - MATCH_TEXT));
  const end = start + MATCH_TEXT;
  return `${start > 0 ? "…" : ""}${line.slice(start, end)}${end < line.length ? "…" : ""}`;
}

/** Why ripgrep did not search, in its own words: the reason it gives, or the first thing it says. */
function whyNot(stderr: string): string {
  const said = /^error: (.+)$/m.exec(stderr)?.[1] ?? stderr.trim().split("\n")[0] ?? "";
  return said.replace(/^rg: /, "").slice(0, 300);
}

async function searchWithRipgrep(
  rg: string,
  dir: string,
  params: RunnerRequestParams<"fs.search">,
  limit: number,
): Promise<{ matches: SearchMatch[]; truncated: boolean }> {
  // The query is always the value of --regexp (with --fixed-strings when it is a literal), never
  // a bare argument: a bare query beginning with a dash is an option to ripgrep, and `--pre=sh`
  // would have it run every file in the project through a shell (ADR-0164). The glob likewise.
  const args = [
    "--json",
    "--no-messages",
    ...(params.regex ? [] : ["--fixed-strings"]),
    `--regexp=${params.query}`,
  ];
  if (params.ignoreCase) args.push("--ignore-case");
  else args.push("--smart-case");
  if (params.glob) args.push(`--glob=${params.glob}`);
  // rg stops early on its own once every file has produced its matches; we cut at the limit.
  args.push("--max-count", String(limit), "--", ".");
  const run = asUser(params.user_id, [rg, ...args], childEnv(), dir);
  const proc = Bun.spawn(run.argv, {
    cwd: dir,
    stdout: "pipe",
    stderr: "pipe",
    env: run.env,
  });
  const stderr = new Response(proc.stderr).text();
  const matches: SearchMatch[] = [];
  let truncated = false;
  /** Whether it got to the end: its last line says so, and one that could not search has none. */
  let finished = false;
  const decoder = new TextDecoder();
  /** The line that is still arriving, in pieces: put together as they come, a long one costs its square. */
  let arriving: string[] = [];
  const consume = (line: string) => {
    if (!line) return;
    let message: RgMatch;
    try {
      message = JSON.parse(line) as RgMatch;
    } catch {
      return;
    }
    if (message.type === "summary") finished = true;
    if (message.type !== "match") return;
    const path = message.data.path.text ?? "";
    const text = (message.data.lines.text ?? "").replace(/\r?\n$/, "");
    // Counted in bytes there, and in characters by whoever opens the line.
    const bytes = message.data.submatches[0]?.start ?? 0;
    const at = Buffer.from(text).subarray(0, bytes).toString("utf8").length;
    matches.push({
      path: toPosix(path.replace(/^\.[\\/]/, "")),
      line: message.data.line_number ?? 0,
      column: at + 1,
      text: around(text, at),
    });
  };
  const reader = proc.stdout.getReader();
  outer: for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    const pieces = decoder.decode(value, { stream: true }).split("\n");
    const rest = pieces.pop() ?? "";
    for (const piece of pieces) {
      consume([...arriving, piece].join(""));
      arriving = [];
      if (matches.length >= limit) {
        truncated = true;
        proc.kill();
        break outer;
      }
    }
    arriving.push(rest);
  }
  if (!truncated) consume(arriving.join(""));
  const exitCode = await proc.exited;
  if (!truncated && !finished) {
    const why = whyNot(await stderr) || `exit ${exitCode}`;
    // 2 is how it answers to a pattern or a glob it cannot read; anything else is not the caller's.
    if (exitCode === 2) throw notSearchable(why);
    throw new Error(`the search failed: ${why}`);
  }
  return { matches: sortMatches(matches.slice(0, limit)), truncated };
}

function notSearchable(why: string): RunnerRpcError {
  return new RunnerRpcError(
    JSON_RPC_ERRORS.invalidParams,
    `this pattern or glob cannot be searched for: ${why}`,
  );
}

function patternOf(source: string, flags: string): RegExp {
  try {
    return new RegExp(source, flags);
  } catch (error) {
    throw notSearchable(error instanceof Error ? error.message : String(error));
  }
}

/** ripgrep walks in parallel and the builtin walks in directory order: both answer sorted. */
function sortMatches(matches: SearchMatch[]): SearchMatch[] {
  return matches.sort(
    (a, b) => a.path.localeCompare(b.path) || a.line - b.line || a.column - b.column,
  );
}

/** How far into one file the in-process search looks; it holds the file in memory to do it. */
const MAX_SEARCHED_BYTES = 32 * 1024 * 1024;

const SKIPPED_DIRS = new Set([".git", "node_modules", ".perch-worktrees"]);

function walk(dir: string, base: string, out: string[]): void {
  let entries: Dirent[];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (entry.isDirectory()) {
      if (!SKIPPED_DIRS.has(entry.name)) walk(join(dir, entry.name), base, out);
    } else if (entry.isFile()) {
      out.push(join(dir, entry.name));
    }
  }
}

export function searchBuiltin(
  dir: string,
  params: RunnerRequestParams<"fs.search">,
  limit: number,
): { matches: SearchMatch[]; truncated: boolean } {
  const flags =
    params.ignoreCase || (!params.regex && params.query === params.query.toLowerCase()) ? "i" : "";
  const pattern = params.regex
    ? patternOf(params.query, flags)
    : new RegExp(params.query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), flags);
  const glob = params.glob ? new Bun.Glob(params.glob) : null;
  const files: string[] = [];
  walk(dir, dir, files);
  const matches: SearchMatch[] = [];
  for (const file of files) {
    const rel = toPosix(relative(dir, file));
    if (glob && !glob.match(rel) && !glob.match(file.slice(file.lastIndexOf(sep) + 1))) continue;
    let bytes: Buffer;
    try {
      bytes = readRegularFile(file, { maxBytes: MAX_SEARCHED_BYTES }).bytes;
    } catch {
      continue;
    }
    if (looksBinary(bytes)) continue;
    const lines = bytes.toString("utf8").split("\n");
    for (let i = 0; i < lines.length; i++) {
      const text = lines[i] ?? "";
      const found = pattern.exec(text);
      if (!found) continue;
      matches.push({
        path: rel,
        line: i + 1,
        column: found.index + 1,
        text: around(text.replace(/\r$/, ""), found.index),
      });
      if (matches.length >= limit) return { matches: sortMatches(matches), truncated: true };
    }
  }
  return { matches: sortMatches(matches), truncated: false };
}

export async function fsSearch(
  options: FsOptions,
  params: RunnerRequestParams<"fs.search">,
): Promise<SearchResult> {
  const dir = dirOf(options, params);
  enforce(options.policy, { kind: "fs.search", project: params.project, path: "." });
  if (!params.query) return { matches: [], truncated: false, tookMs: 0, engine: "builtin" };
  const limit = params.limit ?? options.searchLimit ?? 500;
  const started = performance.now();
  const rg = ripgrep();
  const result = rg
    ? await searchWithRipgrep(rg, dir, params, limit)
    : asUserFs(params.user_id, () => searchBuiltin(dir, params, limit));
  return {
    ...result,
    tookMs: Math.round(performance.now() - started),
    engine: rg ? "ripgrep" : "builtin",
  };
}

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
import { randomUUID } from "node:crypto";
import {
  chmodSync,
  closeSync,
  type Dirent,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, relative, sep } from "node:path";
import type { RunnerRequestParams } from "@perch/events";
import { childEnv } from "./env.ts";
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
): Promise<{ entries: Entry[] }> {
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
  return { entries };
}

const BINARY_PROBE = 8000;

function looksBinary(bytes: Uint8Array): boolean {
  const probe = bytes.subarray(0, BINARY_PROBE);
  return probe.includes(0);
}

export async function fsRead(
  options: FsOptions,
  params: RunnerRequestParams<"fs.read">,
): Promise<{ content: string; encoding: "utf8" | "base64"; size: number; truncated: boolean }> {
  const dir = dirOf(options, params);
  enforce(options.policy, { kind: "fs.read", project: params.project, path: params.path });
  const max = options.maxReadBytes ?? 2 * 1024 * 1024;
  const { bytes, stats } = asUserFs(params.user_id, () => {
    const target = resolveInside(dir, params.path);
    const found = statSync(target);
    if (!found.isFile()) throw new Error(`${params.path} is not a file`);
    // Only as much as the cap: a build artifact or a dump in the project is not read whole into
    // the runner's heap on every open, and `truncated` is answered from the size on disk.
    return { bytes: readAtMost(target, max), stats: found };
  });
  const truncated = stats.size > max;
  if (looksBinary(bytes)) {
    return {
      content: Buffer.from(bytes).toString("base64"),
      encoding: "base64",
      size: stats.size,
      truncated,
    };
  }
  try {
    const content = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    return { content, encoding: "utf8", size: stats.size, truncated };
  } catch {
    return {
      content: Buffer.from(bytes).toString("base64"),
      encoding: "base64",
      size: stats.size,
      truncated,
    };
  }
}

export async function fsWrite(
  options: FsOptions,
  params: RunnerRequestParams<"fs.write">,
): Promise<{ bytes: number }> {
  const dir = dirOf(options, params);
  const bytes =
    params.encoding === "base64"
      ? Buffer.from(params.content, "base64")
      : Buffer.from(params.content, "utf8");
  // As the member: the file is theirs, the shared group's, group-writable (ADR-0171).
  const { relPath, existed } = asUserFs(params.user_id, () => {
    // Never through a symlink: a link committed in a repository or made from a shell could point
    // a write at `.git` or outside the project, past the policy's paths (ADR-0164).
    const target = resolveInside(dir, params.path, { throughSymlinks: false });
    const rel = toPosix(relative(dir, target));
    enforce(options.policy, { kind: "fs.write", project: params.project, path: rel });
    const there = existsSync(target);
    mkdirSync(dirname(target), { recursive: true });
    writeAtomically(target, bytes);
    return { relPath: rel, existed: there };
  });
  options.notify?.({
    method: "fs.changed",
    params: { project: params.project, paths: [relPath], kind: existed ? "change" : "create" },
  });
  return { bytes: bytes.length };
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

/** The first `max` bytes of a file, without reading the rest. */
function readAtMost(path: string, max: number): Buffer {
  const fd = openSync(path, "r");
  try {
    const buffer = Buffer.alloc(max);
    let filled = 0;
    while (filled < max) {
      const got = readSync(fd, buffer, filled, max - filled, filled);
      if (got === 0) break;
      filled += got;
    }
    return buffer.subarray(0, filled);
  } finally {
    closeSync(fd);
  }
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
    writeFileSync(target, bytes);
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
    "--max-columns",
    "500",
    "--max-columns-preview",
    ...(params.regex ? [] : ["--fixed-strings"]),
    `--regexp=${params.query}`,
  ];
  if (params.ignoreCase) args.push("--ignore-case");
  else args.push("--smart-case");
  if (params.glob) args.push(`--glob=${params.glob}`);
  // rg stops early on its own once every file has produced its matches; we cut at the limit.
  args.push("--max-count", String(limit), "--", ".");
  const run = asUser(params.user_id, [rg, ...args], childEnv());
  const proc = Bun.spawn(run.argv, {
    cwd: dir,
    stdout: "pipe",
    stderr: "ignore",
    env: run.env,
  });
  const matches: SearchMatch[] = [];
  let truncated = false;
  const decoder = new TextDecoder();
  let buffered = "";
  const consume = (line: string) => {
    if (!line) return;
    let message: RgMatch;
    try {
      message = JSON.parse(line) as RgMatch;
    } catch {
      return;
    }
    if (message.type !== "match") return;
    const path = message.data.path.text ?? "";
    const text = (message.data.lines.text ?? "").replace(/\r?\n$/, "");
    const first = message.data.submatches[0];
    matches.push({
      path: toPosix(path.replace(/^\.[\\/]/, "")),
      line: message.data.line_number ?? 0,
      column: (first?.start ?? 0) + 1,
      text,
    });
  };
  const reader = proc.stdout.getReader();
  outer: for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buffered += decoder.decode(value, { stream: true });
    let newline = buffered.indexOf("\n");
    while (newline >= 0) {
      consume(buffered.slice(0, newline));
      buffered = buffered.slice(newline + 1);
      if (matches.length >= limit) {
        truncated = true;
        proc.kill();
        break outer;
      }
      newline = buffered.indexOf("\n");
    }
  }
  if (!truncated) consume(buffered);
  await proc.exited;
  return { matches: sortMatches(matches.slice(0, limit)), truncated };
}

/** ripgrep walks in parallel and the builtin walks in directory order: both answer sorted. */
function sortMatches(matches: SearchMatch[]): SearchMatch[] {
  return matches.sort(
    (a, b) => a.path.localeCompare(b.path) || a.line - b.line || a.column - b.column,
  );
}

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
    ? new RegExp(params.query, flags)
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
      bytes = readFileSync(file);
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
        text: text.replace(/\r$/, ""),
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

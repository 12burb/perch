/**
 * The `.env` a compiled `perch` does not read (ADR-0200). The folder it is started in is somebody's
 * project as often as not, so nothing is taken from there; but up to v0.4.0 it was, and a Perch
 * whose data directory was set that way came up empty in ~/.perch without a word. So it is said.
 */
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";

/** No settings file is longer than this, and one that is cannot be worth reading for a hint. */
const MAX_BYTES = 256 * 1024;

/**
 * Whether this is a compiled binary: Bun's embedded file system is /$bunfs/root/... on POSIX and
 * B:\~BUN\root\... on Windows. Run any other way, Bun has read the file before Perch started.
 */
const COMPILED = /\/\$bunfs\/|\\~BUN\\/.test(import.meta.path);

/**
 * One line about Perch's own settings in the folder's `.env` that did not reach this process, or
 * null. Only their names are looked at and shown: a value there may be a secret, and is not Perch's
 * to use. The file is a stranger's in a cloned repository, so what is not a plain file is let be.
 */
export function unreadDotenv(
  options: { dir?: string; env?: Record<string, string | undefined>; platform?: string } = {},
): string | null {
  const { env = process.env, platform = process.platform } = options;
  let text: string;
  try {
    const path = join(options.dir ?? process.cwd(), ".env");
    const file = statSync(path);
    if (!file.isFile() || file.size > MAX_BYTES) return null;
    text = readFileSync(path, "utf8");
  } catch {
    return null;
  }
  const named = [...text.matchAll(/^[ \t]*(?:export[ \t]+)?(PERCH_[A-Z0-9_]+)[ \t]*=/gm)].flatMap(
    (match) => match[1] ?? [],
  );
  const unread = [...new Set(named)].filter((name) => env[name] === undefined);
  if (unread.length === 0) return null;
  const load =
    platform === "win32"
      ? "set them in the environment first"
      : "load them first: set -a; . ./.env; set +a";
  return `perch: ./.env is not read, and it sets ${unread.join(", ")}. Perch takes its settings from flags and the environment; if these are yours, ${load}`;
}

/** Says it on stderr, where a compiled binary was started beside such a file. */
export function noteUnreadDotenv(): void {
  const notice = COMPILED ? unreadDotenv() : null;
  if (notice) console.error(notice);
}

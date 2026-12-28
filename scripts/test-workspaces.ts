/**
 * `bun run test`: every workspace's tests, one `bun test` process per workspace, and one per
 * `MOST_FILES` files where a workspace has more than that (ADR-0168).
 *
 * One process for the whole repository held every PGlite instance the api tests booted, until a
 * db test late in the run could not get memory. The api's own files got there by themselves, a hundred
 * databases later. A process for so many files bounds what one run holds, and a failure names its
 * workspace. The runs are sequential, as `bun test` itself is:
 * the point is the ceiling, not the clock.
 *
 * What git knows about whoever runs them is left out, as on CI's machines, which know nobody: a
 * test that commits without saying who does it fails here first.
 *
 * Arguments go to every run (`bun run test -- --bail`). To run one file, call `bun test <path>`
 * directly, as before.
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";

const root = resolve(import.meta.dir, "..");

/** Every workspace directory the root package.json names, in order. */
export function workspaceDirs(rootDir = root): string[] {
  const rootPkg = JSON.parse(readFileSync(join(rootDir, "package.json"), "utf8")) as {
    workspaces?: string[];
  };
  const dirs: string[] = [];
  for (const pattern of rootPkg.workspaces ?? []) {
    if (pattern.endsWith("/*")) {
      const base = join(rootDir, pattern.slice(0, -2));
      if (!existsSync(base)) continue;
      for (const entry of readdirSync(base).sort()) {
        const dir = join(base, entry);
        if (statSync(dir).isDirectory() && existsSync(join(dir, "package.json"))) dirs.push(dir);
      }
    } else if (existsSync(join(rootDir, pattern, "package.json"))) {
      dirs.push(join(rootDir, pattern));
    }
  }
  return dirs;
}

/** Git without the settings of this account or this machine. */
const NOBODY = { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };

const SKIPPED = new Set(["node_modules", "dist", ".turbo", ".git"]);

/** Every test file under a directory, the way `bun test` finds them. */
export function testFilesUnder(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir).sort()) {
    if (SKIPPED.has(entry)) continue;
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) out.push(...testFilesUnder(path));
    else if (/\.(test|spec)\.(ts|tsx|js|jsx|mts|cts)$/.test(entry)) out.push(path);
  }
  return out;
}

/** What one process runs before the next one starts with nothing in memory. */
const MOST_FILES = 30;

/**
 * The files of a workspace as `bun test` is given them, a process each. Few enough for one are not
 * named at all: bun finds them itself, as it does for whoever runs it by hand.
 */
export function runsOf(dir: string, most = MOST_FILES): string[][] {
  const files = testFilesUnder(dir).map((path) => `./${relative(dir, path).split(sep).join("/")}`);
  if (files.length <= most) return [[]];
  const runs: string[][] = [];
  for (let at = 0; at < files.length; at += most) runs.push(files.slice(at, at + most));
  return runs;
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const dirs = workspaceDirs().filter((dir) => testFilesUnder(dir).length > 0);
  const failed: string[] = [];
  for (const dir of dirs) {
    const rel = dir.slice(root.length + 1);
    const runs = runsOf(dir);
    for (const [at, files] of runs.entries()) {
      const part = runs.length > 1 ? `${rel} (${at + 1} of ${runs.length})` : rel;
      console.log(`\n=== ${part} ===`);
      const run = Bun.spawnSync(["bun", "test", ...args, ...files], {
        cwd: dir,
        stdio: ["inherit", "inherit", "inherit"],
        // Git for Windows keeps in the system's file what it needs to work at all.
        env: process.platform === "win32" ? process.env : { ...process.env, ...NOBODY },
      });
      if (run.exitCode !== 0) failed.push(part);
    }
  }
  console.log(
    `\n${dirs.length} workspaces with tests: ${failed.length === 0 ? "all passed" : `failed in ${failed.join(", ")}`}`,
  );
  process.exit(failed.length === 0 ? 0 : 1);
}

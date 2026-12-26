#!/usr/bin/env bun
/**
 * What the one-container image runs (ADR-0195): the perch CLI, with `perch dev` as the command when
 * none is named. It turns the image's settings into the flags `perch dev` takes them as, checks
 * that the data volume can be written before anything tries, and stays in this process, so docker
 * stop's SIGTERM is `perch dev`'s own.
 */
import { accessSync, chmodSync, constants, mkdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { main } from "./index.ts";
import { CONTAINER_PORT, CONTAINER_PREVIEW_PORT, dataDirFrom } from "./paths.ts";

/** sysexits' EX_CONFIG: it starts once the volume is fixed. */
const EXIT_CONFIG = 78;

/** The commands that serve, which in a container means on every address it has. */
const SERVES = new Set(["dev", "demo"]);

/**
 * The CLI's arguments for what followed the image's name: flags are `perch dev`'s, and a command is
 * itself (`docker run … ghcr.io/12burb/perch backup /data/backups/monday`). What is given comes
 * last, and the last value of a flag is the one that counts.
 */
export function containerArgv(
  given: readonly string[],
  env: Record<string, string | undefined>,
): string[] {
  const [first = ""] = given;
  const asksVersion = first === "-v" || first === "--version";
  const command = !asksVersion && (first === "" || first.startsWith("-")) ? "dev" : first;
  if (!SERVES.has(command)) return [...given];
  // The preview port is named, so it is this one or a start that says why not: a free one instead
  // would be a port nobody published.
  const previewPort = env.PERCH_PREVIEW_PORT || String(CONTAINER_PREVIEW_PORT);
  const flags = ["--host", "0.0.0.0", "--port", String(CONTAINER_PORT)];
  flags.push("--preview-port", previewPort);
  if (env.PERCH_PUBLIC_URL) flags.push("--public-url", env.PERCH_PUBLIC_URL);
  return [command, ...flags, ...given.slice(command === first ? 1 : 0)];
}

/**
 * Makes the data directory ready for this user, and nobody else's to read when it is this user's
 * own (a directory of the machine's is as open as it was made). Answers what to do when it cannot
 * be written; null when it can.
 */
export function dataDirProblem(dir: string): string | null {
  try {
    mkdirSync(dir, { recursive: true });
    accessSync(dir, constants.R_OK | constants.W_OK | constants.X_OK);
    if (statSync(dir).uid === process.getuid?.()) chmodSync(dir, 0o700);
    // The account's own home, where ssh keeps its keys whatever HOME says (the image's /etc/passwd).
    mkdirSync(join(dir, "home"), { recursive: true, mode: 0o700 });
    return null;
  } catch {
    const uid = process.getuid?.() ?? "?";
    const gid = process.getgid?.() ?? "?";
    return [
      `perch: ${dir} cannot be written by uid ${uid}, which is who Perch runs as in this container.`,
      `  A named volume needs nothing done to it: -v perch-data:${dir}`,
      `  A directory of yours has to be that user's: sudo chown -R ${uid}:${gid} <the directory>`,
    ].join("\n");
  }
}

if (import.meta.main) {
  const argv = containerArgv(process.argv.slice(2), process.env);
  const problem = SERVES.has(argv[0] ?? "") ? dataDirProblem(dataDirFrom(undefined)) : null;
  if (problem) {
    console.error(problem);
    process.exit(EXIT_CONFIG);
  }
  process.exit(await main(argv));
}

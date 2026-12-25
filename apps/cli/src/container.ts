#!/usr/bin/env bun
/**
 * What the one-container image runs (ADR-0195): the perch CLI, with `perch dev` as the command when
 * none is named. It turns the image's settings into the flags `perch dev` takes them as, checks
 * that the data volume can be written before anything tries, and stays in this process, so docker
 * stop's SIGTERM is `perch dev`'s own.
 */
import { accessSync, constants, mkdirSync } from "node:fs";
import { main } from "./index.ts";
import { dataDirFrom } from "./paths.ts";

/** sysexits' EX_CONFIG: it starts once the volume is fixed. */
const EXIT_CONFIG = 78;

/**
 * Where Perch listens in the container. Not `perch dev`'s 3000: a project's dev server runs in here
 * too, and 3000 is what most of them want ("PERC" on a phone's keys).
 */
export const CONTAINER_PORT = 7372;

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
  const flags = ["--host", "0.0.0.0", "--port", String(CONTAINER_PORT)];
  if (command === "dev" && env.PERCH_PUBLIC_URL) flags.push("--public-url", env.PERCH_PUBLIC_URL);
  return [command, ...flags, ...given.slice(command === first ? 1 : 0)];
}

/** What to do about a data directory this user cannot write; null when it can. */
export function dataDirProblem(dir: string): string | null {
  try {
    mkdirSync(dir, { recursive: true });
    accessSync(dir, constants.W_OK | constants.X_OK);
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

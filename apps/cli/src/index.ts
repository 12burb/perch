#!/usr/bin/env bun
/**
 * The perch binary (spec §2, §8): `init` writes a deployment; `dev` runs laptop mode; `doctor`,
 * `backup`, `restore` look after it; `runner connect` joins this machine to a Perch as one of your
 * environments; `connectors check` puts a manifest through the harness. `migrate --to-compose`
 * comes later.
 * Argument parsing is node:util's parseArgs; no dependency.
 */
import { PortTaken } from "@perch/api/server";
import { whyNotStarted } from "@perch/api/startup";
import { runBackup, runRestore } from "./commands/backup.ts";
import { runConnectors } from "./commands/connectors.ts";
import { runDemo } from "./commands/demo.ts";
import { runDev } from "./commands/dev.ts";
import { runDoctor } from "./commands/doctor.ts";
import { runInit } from "./commands/init.ts";
import { runRunner } from "./commands/runner.ts";
import { runUpgrade } from "./commands/upgrade.ts";
import { DataDirInUse } from "./data-lock.ts";
import { noteUnreadDotenv } from "./dotenv.ts";
import { currentVersion } from "./upgrade.ts";

export const packageName = "@perch/cli";

const USAGE = `perch <command> [options]

Commands:
  dev         run api + web + the in-process runner on PGlite (laptop mode)
  demo        the same, with a workspace already full of channels, bots and a project
  doctor      check this machine and the laptop-mode data directory
  backup      write a backup directory of the laptop-mode data (stop perch dev first)
  restore     restore a backup directory (stop perch dev first)
  init        write .env, docker-compose.yml, and a Caddyfile for docker compose (team mode)
  runner      connect this machine to a Perch as one of your environments (runner connect <url>)
  connectors  check connector manifests before an instance loads them (connectors check <dir>)
  upgrade     replace this binary with the newest release, checksum and signature checked
  version     print the version this binary was built as
  help        show this help

Run "perch <command> --help" for the options of a command.`;

/** sysexits' EX_TEMPFAIL: nothing is wrong with the command, and it works once the other one stops. */
const EXIT_IN_USE = 75;

/** node:util's parseArgs says what is wrong with an option by throwing: that is a usage error. */
function isUsageError(error: unknown): error is Error {
  return (
    error instanceof Error &&
    String((error as NodeJS.ErrnoException).code ?? "").startsWith("ERR_PARSE_ARGS_")
  );
}

/** What went wrong, for the person at the terminal; where in the code only when it is the code's. */
function inWords(error: unknown): string {
  const why = whyNotStarted(error);
  if (!why) return error instanceof Error ? (error.stack ?? error.message) : String(error);
  const movable = error instanceof PortTaken && error.listener === "perch";
  return movable ? `${why}. Stop that program, or choose another port with --port` : why;
}

export async function main(argv: string[]): Promise<number> {
  try {
    return await dispatch(argv);
  } catch (error) {
    if (error instanceof DataDirInUse) {
      console.error(`perch: ${error.message}`);
      return EXIT_IN_USE;
    }
    if (isUsageError(error)) {
      console.error(`${error.message}\n\nRun "perch ${argv[0]} --help" for its options.`);
      return 2;
    }
    console.error(`perch: ${inWords(error)}`);
    return 1;
  }
}

/** The commands that work on what PERCH_* names: the data directory, the ports, a runner's projects. */
const READS_SETTINGS = new Set(["dev", "demo", "doctor", "backup", "restore", "runner"]);

async function dispatch(argv: string[]): Promise<number> {
  const [command, ...rest] = argv;
  if (READS_SETTINGS.has(command ?? "") && !rest.some((one) => one === "--help" || one === "-h")) {
    noteUnreadDotenv();
  }
  switch (command) {
    case "dev":
      return runDev(rest);
    case "demo":
      return runDemo(rest);
    case "doctor":
      return runDoctor(rest);
    case "backup":
      return runBackup(rest);
    case "restore":
      return runRestore(rest);
    case "init":
      return runInit(rest);
    case "runner":
      return runRunner(rest);
    case "connectors":
      return runConnectors(rest);
    case "upgrade":
      return runUpgrade(rest);
    // The first thing anybody types at a binary they have just downloaded.
    case "version":
    case "--version":
    case "-v":
      console.log(currentVersion());
      return 0;
    case undefined:
    case "help":
    case "--help":
    case "-h":
      console.log(USAGE);
      return 0;
    default:
      console.error(`unknown command: ${command}\n\n${USAGE}`);
      return 2;
  }
}

if (import.meta.main) {
  process.exit(await main(process.argv.slice(2)));
}

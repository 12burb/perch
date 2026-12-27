/**
 * `perch doctor`: checks a laptop-mode installation and its surroundings and prints one line per
 * check (or JSON with --json). Exit 1 when a required check fails.
 */
import { accessSync, constants, existsSync, mkdirSync, readdirSync, statSync } from "node:fs";
import { parseArgs } from "node:util";
import { DEFAULT_PREVIEW_PORT } from "@perch/api/env";
import { lookAtKey } from "@perch/api/services/sealed";
import { loadPatternEngine, testPattern } from "@perch/bots/sandbox";
import { createDb, errorText } from "@perch/db";
import { createVault, generateMasterKey } from "@perch/vault";
import { DataDirInUse, type LockHolder, lockDataDir } from "../data-lock.ts";
import { laptopPort } from "../laptop.ts";
import { CONTAINER_PORT, dataDirFrom, laptopLayout, webDistDir } from "../paths.ts";
import { pgliteRuntime } from "../pglite-runtime.ts";
import { webAssets } from "../web-assets.gen.ts";
import { instanceKey } from "./backup.ts";

export type Check = { name: string; ok: boolean; required: boolean; detail: string };

const MIN_BUN = "1.3.11";
const KEY_CHECK = "master key";

function compareVersions(a: string, b: string): number {
  const pa = a.split(".").map(Number);
  const pb = b.split(".").map(Number);
  for (let i = 0; i < 3; i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}

async function portFree(port: number, host: string): Promise<boolean> {
  try {
    const server = Bun.serve({ port, hostname: host, fetch: () => new Response("") });
    server.stop(true);
    return true;
  } catch {
    return false;
  }
}

async function which(binary: string): Promise<string | null> {
  return Bun.which(binary);
}

/**
 * Opens the database, bringing it up to this build's schema, as `perch dev` would, and asks whether
 * what is sealed in it opens with the key that is here: `perch dev` does not start when it does not.
 * Where there is none yet it makes one in memory, so that a build which left the database's files
 * behind is found out, and none on the disk: an empty one is what `perch restore` would not replace.
 */
async function databaseChecks(layout: ReturnType<typeof laptopLayout>): Promise<Check[]> {
  const made = existsSync(layout.pglite) && readdirSync(layout.pglite).length > 0;
  const handle = await createDb({
    url: made ? layout.databaseUrl : "pglite://memory",
    pglite: await pgliteRuntime(),
  });
  try {
    const result = await handle.migrate();
    const { reason } = await lookAtKey({
      db: handle.db,
      vault: createVault({ masterKey: instanceKey(layout) ?? generateMasterKey() }),
      env: { mode: "laptop", dataDir: layout.dataDir },
    });
    return [
      {
        name: "database (PGlite)",
        ok: true,
        required: true,
        detail: made
          ? `${layout.pglite}: ${result.total} migrations, ${result.applied} applied now`
          : `not made yet (perch dev makes it on first run); a trial one in memory took all ${result.total} migrations`,
      },
      ...(reason ? [{ name: KEY_CHECK, ok: false, required: true, detail: reason }] : []),
    ];
  } finally {
    await handle.close();
  }
}

export async function collectChecks(options: {
  dataDir: string;
  port: number;
  host: string;
  /** Where previews go (ADR-0197). */
  previewPort?: number;
  /** Somebody chose that port, or an address that leads to it: then Perch starts on it or not at all. */
  previewPortNamed?: boolean;
}): Promise<Check[]> {
  const checks: Check[] = [];
  const layout = laptopLayout(options.dataDir);

  checks.push({
    name: "bun",
    ok: compareVersions(Bun.version, MIN_BUN) >= 0,
    required: true,
    detail: `${Bun.version} (need ≥ ${MIN_BUN})`,
  });

  let holder: LockHolder | null = null;
  let dataOk = true;
  let dataDetail = layout.dataDir;
  try {
    mkdirSync(layout.dataDir, { recursive: true });
    accessSync(layout.dataDir, constants.W_OK);
  } catch (error) {
    dataOk = false;
    dataDetail = `${layout.dataDir}: ${error instanceof Error ? error.message : String(error)}`;
  }
  checks.push({ name: "data dir writable", ok: dataOk, required: true, detail: dataDetail });

  if (dataOk) {
    // A running Perch has the database open, and a second opener would overwrite its committed
    // work when it closes (ADR-0175): the check says who has it rather than opening it too.
    let lock: ReturnType<typeof lockDataDir> | null = null;
    try {
      lock = lockDataDir(layout.dataDir, "perch doctor");
      checks.push(...(await databaseChecks(layout)));
    } catch (error) {
      if (error instanceof DataDirInUse) holder = error.holder;
      checks.push(
        error instanceof DataDirInUse
          ? {
              name: "database (PGlite)",
              ok: true,
              required: true,
              detail: `in use by ${error.holder.command} (pid ${error.holder.pid}${error.holder.url ? `, ${error.holder.url}` : ""}); not opened while it runs`,
            }
          : {
              name: "database (PGlite)",
              ok: false,
              required: true,
              detail: errorText(error),
            },
      );
    } finally {
      lock?.release();
    }
  }

  if (!checks.some((check) => check.name === KEY_CHECK)) {
    checks.push({
      name: KEY_CHECK,
      ok: true,
      required: false,
      detail: existsSync(layout.masterKey)
        ? `${layout.masterKey} (${statSync(layout.masterKey).size} bytes)`
        : "not generated yet (perch dev creates it on first run)",
    });
  }

  // The port of the Perch the database check just met is not a problem to report.
  const ownPort =
    holder !== null &&
    (process.env.PERCH_CONTAINER_IMAGE !== undefined ||
      holder.url?.endsWith(`:${options.port}`) === true);
  checks.push({
    name: `port ${options.port}`,
    ok: ownPort || (await portFree(options.port, options.host)),
    required: false,
    detail: ownPort
      ? "in use by the Perch that is running"
      : (await portFree(options.port, options.host))
        ? "free"
        : "in use (pass --port to perch dev)",
  });

  const previewPort = options.previewPort ?? DEFAULT_PREVIEW_PORT;
  const previewsFree = !ownPort && (await portFree(previewPort, options.host));
  checks.push({
    name: `port ${previewPort} (previews)`,
    ok: ownPort || previewsFree,
    required: options.previewPortNamed ?? false,
    detail: ownPort
      ? "for the Perch that is running"
      : previewsFree
        ? "free"
        : options.previewPortNamed
          ? "in use: free it, or name another with PERCH_PREVIEW_PORT"
          : "in use: previews go to a free port instead (--preview-port chooses one)",
  });

  // Code bots and pattern triggers run in a wasm engine that a build can leave behind; asking it
  // something is what says it is here.
  await loadPatternEngine();
  const sandbox = testPattern("^perch", "Perch", 1_000) === true;
  checks.push({
    name: "bot sandbox",
    ok: sandbox,
    required: false,
    detail: sandbox ? "runs" : "did not start: code bots and pattern triggers will not run",
  });

  // A compiled binary carries the web app inside it (ADR-0060), so there is no directory to find
  // and looking for one told everybody who downloaded a release that their web build was missing.
  const embedded = Object.keys(webAssets).length;
  const web = webDistDir();
  checks.push({
    name: "web build",
    ok: embedded > 0 || existsSync(web),
    required: false,
    detail: embedded
      ? `embedded in this binary (${embedded} files)`
      : existsSync(web)
        ? web
        : `${web} missing: bun run --filter @perch/web build`,
  });

  for (const tool of ["git", "docker"] as const) {
    const path = await which(tool);
    checks.push({
      name: tool,
      ok: path !== null,
      required: false,
      detail:
        path ??
        `not found (${tool === "docker" ? "only needed for team mode" : "needed for projects, Phase 1"})`,
    });
  }
  return checks;
}

export function formatChecks(checks: Check[]): string {
  return checks
    .map((c) => `${c.ok ? "ok  " : c.required ? "FAIL" : "warn"}  ${c.name.padEnd(22)} ${c.detail}`)
    .join("\n");
}

export async function runDoctor(argv: string[]): Promise<number> {
  const { values } = parseArgs({
    args: argv,
    options: {
      "data-dir": { type: "string" },
      port: { type: "string" },
      host: { type: "string" },
      json: { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
    strict: true,
  });
  if (values.help) {
    console.log("perch doctor [--data-dir <path>] [--port <n>] [--host <addr>] [--json]");
    return 0;
  }
  const port = laptopPort(
    values.port ?? (process.env.PERCH_CONTAINER_IMAGE ? CONTAINER_PORT : undefined),
  );
  if (port === null) {
    console.error(`bad port: ${values.port ?? process.env.PORT}`);
    return 2;
  }
  const checks = await collectChecks({
    dataDir: dataDirFrom(values["data-dir"]),
    port,
    host: values.host ?? "127.0.0.1",
    previewPort: Number(process.env.PERCH_PREVIEW_PORT || DEFAULT_PREVIEW_PORT),
    // The one-container image names it whatever the environment says (container.ts).
    previewPortNamed: Boolean(
      process.env.PERCH_PREVIEW_PORT ||
        process.env.PERCH_PREVIEW_URL ||
        process.env.PERCH_CONTAINER_IMAGE,
    ),
  });
  console.log(values.json ? JSON.stringify({ checks }, null, 2) : formatChecks(checks));
  return checks.some((c) => c.required && !c.ok) ? 1 : 0;
}

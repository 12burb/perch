import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createLogger } from "@perch/api/logging";
import { BackupsService, fingerprintKey } from "@perch/api/services/backups";
import { backupVolumes } from "@perch/api/supervisor/volumes";
import { createDb, schema } from "@perch/db";
import { createVault, generateMasterKey } from "@perch/vault";
import { within } from "../../../scripts/launch-bar.ts";
import { createBackup, restoreBackup } from "../src/commands/backup.ts";
import { type Check, collectChecks, formatChecks } from "../src/commands/doctor.ts";
import { DataDirInUse, lockDataDir, lockFile } from "../src/data-lock.ts";
import { main } from "../src/index.ts";
import { startLaptop } from "../src/laptop.ts";
import { laptopLayout } from "../src/paths.ts";
import { webAssets } from "../src/web-assets.gen.ts";

/**
 * The laptop smoke test (task 0.14): `perch dev` starts on PGlite with the in-process runner, answers
 * health with mode laptop and one runner, serves the setup wizard, and stops on SIGTERM (or a kill on
 * Windows); then doctor,
 * backup, and restore work against the data it created. CI runs this on Linux, macOS, and Windows.
 */

const cli = resolve(import.meta.dir, "..", "src", "index.ts");
let dataDir = "";

beforeAll(() => {
  dataDir = mkdtempSync(join(tmpdir(), "perch-laptop-"));
});

afterAll(() => {
  rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

async function readUntil(
  stream: ReadableStream<Uint8Array>,
  pattern: RegExp,
  timeoutMs: number,
): Promise<{ match: RegExpMatchArray; output: string }> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let output = "";
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const chunk = await Promise.race([
      reader.read(),
      Bun.sleep(deadline - Date.now()).then(() => null),
    ]);
    if (chunk === null) break;
    if (chunk.done) break;
    output += decoder.decode(chunk.value, { stream: true });
    const match = output.match(pattern);
    if (match) {
      reader.releaseLock();
      return { match, output };
    }
  }
  reader.releaseLock();
  throw new Error(`pattern ${pattern} not seen in:\n${output}`);
}

describe("laptop mode (task 0.14)", () => {
  test("perch dev boots on PGlite with the in-process runner and stops cleanly", async () => {
    // The other way in, and a leg of the launch bar (task 4.13): from the command to an instance
    // that answers, with its runner already in it.
    const started = performance.now();
    const proc = Bun.spawn(
      ["bun", cli, "dev", "--port", "0", "--data-dir", dataDir, "--log-level", "warn"],
      {
        stdout: "pipe",
        stderr: "pipe",
        env: { ...process.env, PERCH_PUBLIC_URL: "", PORT: "" },
      },
    );
    try {
      const { match } = await readUntil(proc.stdout, /perch dev: (http:\/\/[^\s]+)/, 60_000);
      const url = match[1] ?? "";
      const health = (await (await fetch(`${url}/api/health`)).json()) as {
        status: string;
        mode: string;
        checks: { database: string; runners: number };
      };
      expect(health).toMatchObject({
        status: "ok",
        mode: "laptop",
        checks: { database: "ok", runners: 1 },
      });
      const instance = (await (await fetch(`${url}/api/instance`)).json()) as {
        mode: string;
        setup_complete: boolean;
      };
      expect(instance).toMatchObject({ mode: "laptop", setup_complete: false });
      // The web app (when built) and the wizard are served from the same port.
      const page = await fetch(`${url}/setup`);
      expect([200, 404]).toContain(page.status);
      expect(existsSync(join(dataDir, "master.key"))).toBe(true);
      expect(existsSync(join(dataDir, "data"))).toBe(true);
      within("laptop-boot", performance.now() - started);

      // One Perch per data directory (ADR-0175): while it runs, nothing else opens its database —
      // a second opener would overwrite what this one committed when it closed.
      const lock = JSON.parse(readFileSync(lockFile(dataDir), "utf8")) as {
        pid: number;
        url: string;
      };
      expect(lock.pid).toBe(proc.pid);
      expect(lock.url).toBe(url);
      await expect(startLaptop({ dataDir, port: 0, logLevel: "silent" })).rejects.toThrow(
        `pid ${proc.pid}`,
      );
      await expect(createBackup(dataDir, join(dataDir, "not-now"))).rejects.toBeInstanceOf(
        DataDirInUse,
      );
      expect(existsSync(join(dataDir, "not-now"))).toBe(false);
      const checks = await collectChecks({ dataDir, port: 0, host: "127.0.0.1" });
      expect(checks.find((c) => c.name === "database (PGlite)")?.detail).toContain(
        `in use by perch dev (pid ${proc.pid}`,
      );
    } finally {
      proc.kill("SIGTERM");
    }
    // A clean exit code needs signal delivery; Windows terminates the process instead.
    const exit = await proc.exited;
    if (process.platform !== "win32") {
      expect(exit).toBe(0);
      // A clean stop lets go of the directory.
      expect(existsSync(lockFile(dataDir))).toBe(false);
    }
  }, 90_000);

  test("stopping laptop mode closes the instance and lets go of the data directory", async () => {
    // RunningServer.stop() is Booted.close() (ADR-0109); stop() adds the lock's release.
    const own = mkdtempSync(join(tmpdir(), "perch-stop-"));
    try {
      const laptop = await startLaptop({ dataDir: own, port: 0, logLevel: "silent" });
      expect(existsSync(lockFile(own))).toBe(true);
      await laptop.stop();
      expect(existsSync(lockFile(own))).toBe(false);
      const refused = await (async () =>
        laptop.booted.db.db.select().from(schema.workspaces))().then(
        () => null,
        (error: unknown) => error,
      );
      const cause = refused instanceof Error ? refused.cause : null;
      expect(cause instanceof Error ? cause.message : String(cause)).toContain(
        "the database is closing",
      );
      // And the next one may have it.
      const again = lockDataDir(own, "test");
      again.release();
    } finally {
      rmSync(own, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
  }, 90_000);

  test("the same Perch answers at localhost: setting it up, signing in, and passkeys", async () => {
    const own = mkdtempSync(join(tmpdir(), "perch-localhost-"));
    // The port is in the addresses this Perch takes for its own, so it is one that was free just now.
    const probe = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("") });
    const port = probe.port as number;
    await probe.stop(true);
    const args = ["--port", String(port), "--preview-port", "0", "--data-dir", own];
    // As a program and not in this process: better-auth checks no origins where NODE_ENV is test.
    const proc = Bun.spawn(["bun", cli, "dev", ...args, "--log-level", "silent"], {
      stdout: "pipe",
      stderr: "inherit",
      env: { ...process.env, PERCH_PUBLIC_URL: "", NODE_ENV: "" },
    });
    try {
      const { output } = await readUntil(proc.stdout, /runner: /, 60_000);
      expect(output).toContain(`perch dev: http://127.0.0.1:${port}\n`);
      expect(output).toContain(`for passkeys: http://localhost:${port}\n`);
      const origin = `http://localhost:${port}`;
      let cookie = "";
      const post = async (path: string, body: unknown, from = origin) => {
        const res = await fetch(`http://127.0.0.1:${port}${path}`, {
          method: "POST",
          headers: {
            host: new URL(origin).host,
            origin: from,
            "content-type": "application/json",
            ...(cookie ? { cookie } : {}),
          },
          body: JSON.stringify(body),
        });
        cookie =
          res.headers
            .getSetCookie()
            .map((one) => one.split(";")[0])
            .join("; ") || cookie;
        return res.status;
      };
      const admin = { name: "Ada", email: "ada@example.test", password: "correct horse battery" };
      // The wizard fills in the address it was opened at.
      expect(
        await post("/api/setup", {
          admin,
          workspace: { name: "Laptop" },
          public_url: origin,
          telemetry: false,
        }),
      ).toBe(201);
      cookie = "";
      expect(await post("/api/auth/sign-in/email", admin)).toBe(200);
      const options = (await (
        await fetch(`${origin}/api/auth/passkey/generate-register-options`, { headers: { cookie } })
      ).json()) as { rp: { id: string } };
      expect(options.rp.id).toBe("localhost");
      // Another port of this machine is somebody's project, as before.
      expect(await post("/api/auth/sign-in/email", admin, `http://localhost:${port + 1}`)).toBe(
        403,
      );
    } finally {
      proc.kill("SIGTERM");
      await proc.exited;
      rmSync(own, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
  }, 90_000);

  test("a database of a newer Perch, and a port that is taken, are said in one line each", async () => {
    const own = mkdtempSync(join(tmpdir(), "perch-refused-"));
    const other = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("mine") });
    const dev = async () => {
      const proc = Bun.spawn(
        [
          "bun",
          cli,
          "dev",
          "--port",
          String(other.port),
          "--data-dir",
          own,
          "--log-level",
          "silent",
        ],
        { stdout: "pipe", stderr: "pipe", env: { ...process.env, PERCH_PUBLIC_URL: "" } },
      );
      const said = (await new Response(proc.stderr).text())
        .split("\n")
        .filter((line) => line && !line.startsWith("no web build at"));
      return { code: await proc.exited, said };
    };
    try {
      const taken = await dev();
      expect(taken.code).toBe(1);
      expect(taken.said).toEqual([
        `perch: port ${other.port} is in use by another program. Stop that program, or choose another port with --port`,
      ]);
      const handle = await createDb({ url: laptopLayout(own).databaseUrl });
      await handle.db.execute(
        `insert into drizzle.__drizzle_migrations (hash, created_at) values ('from-tomorrow', ${Date.now() + 1e10})`,
      );
      await handle.close();
      const newer = await dev();
      expect(newer.code).toBe(1);
      expect(newer.said).toHaveLength(1);
      expect(newer.said[0]).toStartWith("perch: this database was made by a newer Perch");
      const checks = await collectChecks({ dataDir: own, port: 0, host: "127.0.0.1" });
      const database = checks.find((c) => c.name === "database (PGlite)");
      expect(database).toMatchObject({ ok: false, required: true });
      expect(database?.detail).toContain("newer Perch");
    } finally {
      other.stop(true);
      rmSync(own, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
  }, 120_000);

  test("perch demo says how to sign in before anything can go wrong, and stops when it is told", async () => {
    const own = join(mkdtempSync(join(tmpdir(), "perch-demo-")), "demo");
    const demo = (...args: string[]) =>
      Bun.spawn(["bun", cli, "demo", "--port", "0", "--data-dir", own, ...args], {
        stdout: "pipe",
        stderr: "pipe",
        env: { ...process.env, PERCH_PUBLIC_URL: "" },
      });
    try {
      // A mistyped template is a mistake to correct, not an account to have been made with it.
      const mistyped = demo("--template", "nope");
      expect(await new Response(mistyped.stderr).text()).toContain("no such template: nope (have ");
      expect(await mistyped.exited).toBe(2);
      expect(existsSync(own)).toBe(false);

      const proc = demo();
      const { match } = await readUntil(proc.stdout, /sign in: (\S+) \/ (\S+)/, 60_000);
      expect(match[1]).toBe("demo@perch.local");
      expect(match[2]).toMatch(/^perch-/);
      proc.kill("SIGTERM");
      const exit = await proc.exited;
      if (process.platform !== "win32") {
        expect(exit).toBe(0);
        expect(existsSync(lockFile(own))).toBe(false);
      }
    } finally {
      rmSync(resolve(own, ".."), { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
  }, 90_000);

  test("the nightly backup and the audit retention run here as they do for a team", async () => {
    const dir = mkdtempSync(join(tmpdir(), "perch-laptop-nightly-"));
    const backups = join(dir, "backups");
    const before = process.env.PERCH_BACKUP_DIR;
    process.env.PERCH_BACKUP_DIR = backups;
    let laptop: Awaited<ReturnType<typeof startLaptop>> | undefined;
    try {
      laptop = await startLaptop({ dataDir: join(dir, "data"), port: 0, logLevel: "error" });
      const { db } = laptop.booted.db;
      const [workspace] = await db
        .insert(schema.workspaces)
        .values({ slug: "nest", name: "Nest" })
        .returning();
      await db.insert(schema.instanceSettings).values({ key: "audit.retention_days", value: 30 });
      await db.insert(schema.auditLog).values({
        workspaceId: workspace?.id ?? "",
        actorType: "system",
        action: "workspace.updated",
        targetType: "workspace",
        ts: new Date("2020-01-01T00:00:00Z"),
      });
      // Night falls on both schedules.
      const due = await db
        .update(schema.jobs)
        .set({ runAt: new Date("2020-01-01T03:00:00Z") })
        .returning({ key: schema.jobs.key });
      expect(due.map((row) => row.key).sort()).toEqual([
        "audit:retention",
        "backup:nightly",
        "housekeeping:daily",
      ]);
      // What is past the retention goes, and the night's backup is on the record.
      const logged = async () =>
        (await db.select().from(schema.auditLog)).map((row) => row.action).join();
      const done = async () =>
        (await logged()) === "backup.created" &&
        existsSync(backups) &&
        readdirSync(backups).some((one) => existsSync(join(backups, one, "manifest.json")));
      for (const until = Date.now() + 20_000; !(await done()) && Date.now() < until; ) {
        await Bun.sleep(100);
      }
      expect(await done()).toBe(true);
    } finally {
      if (before === undefined) delete process.env.PERCH_BACKUP_DIR;
      else process.env.PERCH_BACKUP_DIR = before;
      await laptop?.stop();
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
  }, 60_000);

  test("a schedule that is none is refused by name, and nothing is left running", async () => {
    const dir = mkdtempSync(join(tmpdir(), "perch-laptop-cron-"));
    const names = ["PERCH_BACKUP_DIR", "PERCH_BACKUP_CRON"] as const;
    const before = names.map((name) => process.env[name]);
    process.env.PERCH_BACKUP_DIR = join(dir, "backups");
    process.env.PERCH_BACKUP_CRON = "at three";
    const start = () => startLaptop({ dataDir: join(dir, "data"), port: 0, logLevel: "silent" });
    try {
      await expect(start()).rejects.toThrow(/PERCH_BACKUP_CRON/);
      process.env.PERCH_BACKUP_CRON = "0 3 * * *";
      // The database was closed, so the next one can open it.
      await (await start()).stop();
    } finally {
      names.forEach((name, index) => {
        if (before[index] === undefined) delete process.env[name];
        else process.env[name] = before[index];
      });
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
  }, 60_000);

  test("the public URL is the environment's when no flag names one", async () => {
    const dir = mkdtempSync(join(tmpdir(), "perch-laptop-url-"));
    const before = process.env.PERCH_PUBLIC_URL;
    process.env.PERCH_PUBLIC_URL = "https://perch.example.com";
    const urlOf = async (options: { publicUrl?: string }) => {
      const laptop = await startLaptop({ ...options, dataDir: dir, port: 0, logLevel: "silent" });
      try {
        return laptop.booted.env.publicUrl;
      } finally {
        await laptop.stop();
      }
    };
    try {
      expect(await urlOf({})).toBe("https://perch.example.com");
      expect(await urlOf({ publicUrl: "http://perch.lan" })).toBe("http://perch.lan");
    } finally {
      if (before === undefined) delete process.env.PERCH_PUBLIC_URL;
      else process.env.PERCH_PUBLIC_URL = before;
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
  }, 60_000);

  test("previews have a port of their own, and a second Perch finds itself another", async () => {
    const own = mkdtempSync(join(tmpdir(), "perch-previews-"));
    // Something of this machine's on the port previews would have had.
    const other = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("mine") });
    const taken = other.port as number;
    try {
      const laptop = await startLaptop({
        dataDir: own,
        port: 0,
        defaultPreviewPort: taken,
        logLevel: "silent",
      });
      const previews = new URL(laptop.previewUrl ?? "");
      expect(previews.origin).not.toBe(new URL(laptop.url).origin);
      expect(Number(previews.port)).not.toBe(taken);
      // Previews, and nothing else of Perch.
      expect((await fetch(`${previews.origin}/api/health`)).status).toBe(404);
      await laptop.stop();
      await expect(fetch(previews.origin)).rejects.toThrow();
      // Asked for by name, that port or nothing: and the data directory is let go of again.
      await expect(
        startLaptop({ dataDir: own, port: 0, previewPort: taken, logLevel: "silent" }),
      ).rejects.toThrow(`port ${taken}, which previews are served on, is taken`);
      lockDataDir(own, "test").release();
    } finally {
      other.stop(true);
      rmSync(own, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
  }, 90_000);

  test("perch doctor reports the data dir, database, and tools", async () => {
    const checks = await collectChecks({ dataDir, port: 0, host: "127.0.0.1" });
    const byName = Object.fromEntries(checks.map((c) => [c.name, c]));
    expect(byName.bun?.ok).toBe(true);
    expect(byName["data dir writable"]?.ok).toBe(true);
    expect(byName["database (PGlite)"]?.ok).toBe(true);
    expect(byName["database (PGlite)"]?.detail).toContain("0 applied now");
    expect(byName["master key"]?.detail).toContain("master.key");
    expect(formatChecks(checks)).toContain("ok    bun");
    expect(checks.map((c) => c.name)).toContain("port 7373 (previews)");
    expect(checks.filter((c) => c.required && !c.ok)).toEqual([]);
  }, 60_000);

  test("doctor says when the master key is not the one the credentials here need", async () => {
    const own = mkdtempSync(join(tmpdir(), "perch-lost-key-"));
    const about = async () =>
      (await collectChecks({ dataDir: own, port: 0, host: "127.0.0.1" })).filter(
        (one) => one.name === "master key",
      );
    try {
      const url = `pglite://${join(own, "data")}`;
      const made = await createDb({ url });
      await made.migrate();
      await made.close();
      // Nothing is sealed yet, so any key will do.
      expect(await about()).toMatchObject([{ ok: true }]);
      const old = createVault({ masterKey: generateMasterKey() });
      const push = await old.encrypt("the private half", "push:vapid");
      const used = await createDb({ url });
      await used.db.insert(schema.instanceSettings).values({
        key: "push.vapid_private_key",
        value: Buffer.from(push).toString("base64url"),
      });
      await used.close();
      const [missing] = await about();
      expect(missing).toMatchObject({ ok: false, required: true });
      expect(missing?.detail).toContain(old.keyId);
      expect(missing?.detail).toContain(join(own, "master.key"));
    } finally {
      rmSync(own, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
  }, 90_000);

  test("doctor says what becomes of a taken preview port: a free one, or no start when it was named", async () => {
    const other = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("mine") });
    const taken = other.port as number;
    const about = (checks: Check[]) => checks.find((c) => c.name === `port ${taken} (previews)`);
    const before = process.env.PERCH_PREVIEW_PORT;
    const log = console.log;
    try {
      const at = { dataDir, port: 0, host: "127.0.0.1", previewPort: taken };
      const free = about(await collectChecks(at));
      expect(free).toMatchObject({ ok: false, required: false });
      expect(free?.detail).toContain("a free port instead");

      // `perch dev` refuses to start here, so doctor does not call it well.
      const said: string[] = [];
      console.log = (line: string) => said.push(line);
      process.env.PERCH_PREVIEW_PORT = String(taken);
      expect(await main(["doctor", "--json", "--data-dir", dataDir, "--port", "0"])).toBe(1);
      const named = about((JSON.parse(said.join("")) as { checks: Check[] }).checks);
      expect(named).toMatchObject({ ok: false, required: true });
      expect(named?.detail).toContain("PERCH_PREVIEW_PORT");
      expect(named?.detail).not.toContain("a free port instead");
    } finally {
      console.log = log;
      if (before === undefined) delete process.env.PERCH_PREVIEW_PORT;
      else process.env.PERCH_PREVIEW_PORT = before;
      other.stop(true);
    }
  }, 60_000);

  test("doctor does not claim the web app is missing from a binary that carries it", async () => {
    // A compiled `perch` embeds the web app, so there is no directory to stat; before v0.3.0 the
    // check looked for one anyway and told everybody who downloaded a release that their web build
    // was missing, on a binary that was serving it perfectly well.
    const checks = await collectChecks({ dataDir, port: 0, host: "127.0.0.1" });
    const web = checks.find((one) => one.name === "web build");
    expect(web).toBeDefined();
    const embedded = Object.keys(webAssets).length;
    if (embedded > 0) {
      expect(web?.ok).toBe(true);
      expect(web?.detail).toContain(`embedded in this binary (${embedded} files)`);
    } else {
      // Running from the source tree: what it says depends on whether the app has been built, and
      // either way it is never "embedded".
      expect(web?.detail).not.toContain("embedded");
    }
  }, 60_000);

  test("backup and restore round-trip the PGlite data, files, and master key", async () => {
    const layout = laptopLayout(dataDir);
    mkdirSync(layout.files, { recursive: true });
    writeFileSync(join(layout.files, "hello.txt"), "hi");
    const key = readFileSync(layout.masterKey, "utf8").trim();

    // By default the vault key stays home: the backup records its fingerprint (docs/backups.md).
    const sealed = join(dataDir, "backup-sealed");
    const plain = await createBackup(dataDir, sealed, { includeKey: false });
    expect(plain.masterKey).toEqual({ included: false, fingerprint: fingerprintKey(key) });
    expect(existsSync(join(sealed, "master.key"))).toBe(false);
    if (process.platform !== "win32") expect(statSync(sealed).mode & 0o777).toBe(0o700);

    const out = join(dataDir, "backup");
    const manifest = await createBackup(dataDir, out, { includeKey: true });
    // The one format a team instance writes too (ADR-0175), with the exact copy beside the dump.
    expect(manifest).toMatchObject({
      format: "perch-instance-backup",
      version: 1,
      mode: "laptop",
      driver: "pglite",
      files: { dir: "files", count: 1 },
      masterKey: { included: true, fingerprint: fingerprintKey(key) },
      pglite: "pglite.tar.gz",
    });
    // A backup carries both copies: the exact one, and the one that restores anywhere (task 4.4).
    expect(readdirSync(out).sort()).toEqual([
      "database.jsonl.gz",
      "files",
      "manifest.json",
      "master.key",
      "pglite.tar.gz",
    ]);
    expect(manifest.database.tables).toBeGreaterThan(50);
    await expect(createBackup(dataDir, out)).rejects.toThrow(/not empty/);

    const restored = mkdtempSync(join(tmpdir(), "perch-restore-"));
    try {
      const outcome = await restoreBackup(out, restored);
      expect(outcome).toMatchObject({ from: "exact", keyRestored: true, keyMatches: true });
      const restoredLayout = laptopLayout(restored);
      expect(existsSync(join(restoredLayout.files, "hello.txt"))).toBe(true);
      expect(readFileSync(restoredLayout.masterKey, "utf8").trim()).toBe(key);
      // A directory another Perch holds is not restored into.
      const held = lockDataDir(restored, "a test holding it");
      await expect(restoreBackup(out, restored, { force: true })).rejects.toBeInstanceOf(
        DataDirInUse,
      );
      held.release();
      const checks = await collectChecks({ dataDir: restored, port: 0, host: "127.0.0.1" });
      expect(checks.find((c) => c.name === "database (PGlite)")?.detail).toContain("0 applied now");
      await expect(restoreBackup(out, restored)).rejects.toThrow(/--force/);
      await restoreBackup(out, restored, { force: true });
      // And the portable dump restores into an empty data directory on its own: migrations first,
      // then the rows, which is exactly what a team instance does with the same file.
      await restoreBackup(out, restored, { force: true, portable: true });
      const portableChecks = await collectChecks({ dataDir: restored, port: 0, host: "127.0.0.1" });
      expect(portableChecks.find((c) => c.name === "database (PGlite)")?.detail).toContain(
        "0 applied now",
      );
      // A damaged backup restored into a fresh directory leaves it fresh: a half-loaded database
      // there is what `perch dev` would open next, and what a second try would refuse to replace.
      const dump = join(out, "database.jsonl.gz");
      const whole = readFileSync(dump);
      writeFileSync(dump, whole.subarray(0, whole.length >> 1));
      const fresh = join(restored, "fresh");
      await expect(restoreBackup(out, fresh, { portable: true })).rejects.toThrow();
      expect(existsSync(laptopLayout(fresh).pglite)).toBe(false);
    } finally {
      rmSync(restored, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    }
  }, 120_000);

  test("a restore that fails leaves everything as it was, and one that works keeps the old key", async () => {
    const there = mkdtempSync(join(tmpdir(), "perch-replaced-"));
    const layout = laptopLayout(there);
    const backup = join(dataDir, "backup-with-key");
    const now = spyOn(Date, "now");
    try {
      await createBackup(dataDir, backup, { includeKey: true });
      const other = generateMasterKey();
      const workspaces = async () => {
        const handle = await createDb({ url: layout.databaseUrl });
        try {
          return (await handle.db.select().from(schema.workspaces)).map((one) => one.slug);
        } finally {
          await handle.close();
        }
      };
      const handle = await createDb({ url: layout.databaseUrl });
      await handle.migrate();
      await handle.db.insert(schema.workspaces).values({ name: "Here", slug: "here" });
      await handle.close();
      mkdirSync(layout.files);
      writeFileSync(join(layout.files, "mine.txt"), "mine");
      writeFileSync(layout.masterKey, `${other}\n`);
      const asItWas = async () => {
        expect(await workspaces()).toEqual(["here"]);
        expect(readdirSync(layout.files)).toEqual(["mine.txt"]);
        expect(readFileSync(layout.masterKey, "utf8").trim()).toBe(other);
      };

      // The last step fails, with the database and the files already in their places: the name the old
      // key is to be kept under is taken by a directory.
      const stamp = Date.now();
      const inTheWay = `${layout.masterKey}.old-${stamp}`;
      mkdirSync(join(inTheWay, "something"), { recursive: true });
      now.mockReturnValue(stamp);
      await expect(restoreBackup(backup, there, { force: true })).rejects.toThrow();
      now.mockRestore();
      rmSync(inTheWay, { recursive: true });
      await asItWas();
      const names = () =>
        readdirSync(there)
          .filter((name) => name !== "perch.flock")
          .sort();
      expect(names()).toEqual(["data", "files", "master.key"]);

      const outcome = await restoreBackup(backup, there, { force: true });
      expect(await workspaces()).toEqual([]);
      expect(readFileSync(layout.masterKey, "utf8")).toBe(
        readFileSync(join(backup, "master.key"), "utf8"),
      );
      // Nothing else opens the backups this directory has made so far.
      expect(readFileSync(outcome.oldKey ?? "", "utf8").trim()).toBe(other);
      expect(names()).toHaveLength(4);
      if (process.platform !== "win32") {
        expect(statSync(layout.masterKey).mode & 0o777).toBe(0o600);
      }
      // With the same key again there is no other to keep.
      expect((await restoreBackup(backup, there, { force: true })).oldKey).toBeNull();
    } finally {
      now.mockRestore();
      for (const dir of [there, backup]) {
        rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
      }
    }
  }, 120_000);

  test("looking at a directory with no database makes none, so a backup restores into it", async () => {
    const fresh = mkdtempSync(join(tmpdir(), "perch-fresh-"));
    const backup = join(dataDir, "backup-for-fresh");
    try {
      const checks = await collectChecks({ dataDir: fresh, port: 0, host: "127.0.0.1" });
      expect(checks.find((c) => c.name === "database (PGlite)")).toMatchObject({
        ok: true,
        // The database's own files are tried all the same: a build can leave them behind.
        detail: expect.stringMatching(
          /^not made yet \(perch dev makes it on first run\); a trial one in memory took all \d+ migrations$/,
        ),
      });
      expect(existsSync(laptopLayout(fresh).pglite)).toBe(false);
      await createBackup(dataDir, backup);
      // Files with no database beside them are not nothing.
      const mine = join(laptopLayout(fresh).files, "mine.txt");
      mkdirSync(laptopLayout(fresh).files);
      writeFileSync(mine, "mine");
      await expect(restoreBackup(backup, fresh)).rejects.toThrow(
        /files already holds data.*--force/,
      );
      expect(readFileSync(mine, "utf8")).toBe("mine");
      rmSync(mine);
      await restoreBackup(backup, fresh);
      const error = spyOn(console, "error").mockImplementation(() => {});
      try {
        expect(await main(["doctor", "--data-dir", fresh, "--port", "abc"])).toBe(2);
        expect(error.mock.calls).toEqual([["bad port: abc"]]);
      } finally {
        error.mockRestore();
      }
    } finally {
      for (const dir of [fresh, backup]) {
        rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
      }
    }
  }, 90_000);

  test("a laptop backup restores into a team instance, and a team backup into laptop mode", async () => {
    // The README's promise: `perch backup` carries a laptop into the compose stack and back.
    const silent = createLogger({ level: "silent" });
    const teamFiles = mkdtempSync(join(tmpdir(), "perch-team-files-"));
    const teamBackups = mkdtempSync(join(tmpdir(), "perch-team-backups-"));
    const back = mkdtempSync(join(tmpdir(), "perch-back-"));
    const laptopBackup = join(dataDir, "backup-for-team");
    const teamKey = generateMasterKey();
    const team = await createDb({ url: "pglite://memory" });
    try {
      // Something in the laptop's database worth carrying.
      const writer = lockDataDir(dataDir, "the test");
      const laptopDb = await createDb({ url: laptopLayout(dataDir).databaseUrl });
      try {
        await laptopDb.db.insert(schema.workspaces).values({ name: "Carried", slug: "carried" });
      } finally {
        await laptopDb.close();
        writer.release();
      }
      const written = await createBackup(dataDir, laptopBackup);
      const service = new BackupsService({
        env: {
          mode: "team",
          filesDir: teamFiles,
          masterKey: teamKey,
          backup: { dir: teamBackups, cron: "0 3 * * *", keep: 7, includeKey: false },
        },
        db: team,
        log: silent,
        version: { version: "test" },
      });
      const restored = await service.restore(laptopBackup);
      // Every row the laptop's dump carried went in.
      expect(restored.rows).toBe(written.database.rows);
      const carried = await team.db.select().from(schema.workspaces);
      expect(carried.filter((one) => one.slug === "carried").map((one) => one.name)).toEqual([
        "Carried",
      ]);
      // A different key on the team side, and the manifest says so.
      expect(restored.keyMatches).toBe(false);
      expect(readFileSync(join(teamFiles, "hello.txt"), "utf8")).toBe("hi");

      // And back: the team's own backup, into an empty laptop data directory, from its dump.
      const taken = await service.create();
      // With the working copies, which the team's supervisor has added by the time it is copied.
      const volume = mkdtempSync(join(tmpdir(), "perch-team-projects-"));
      const project = join("0190f2d0-0000-7000-8000-000000000009", "p1");
      mkdirSync(join(volume, project), { recursive: true });
      writeFileSync(join(volume, project, "never-pushed.txt"), "only here");
      if (process.platform !== "win32")
        await backupVolumes(taken.path, silent, { projects: volume });
      rmSync(volume, { recursive: true, force: true });
      const outcome = await restoreBackup(taken.path, back);
      if (process.platform !== "win32") {
        expect(outcome.projects).toBe(1);
        const copy = join(laptopLayout(back).projects, project, "never-pushed.txt");
        expect(readFileSync(copy, "utf8")).toBe("only here");

        // The very last step fails, with the rest in its place: none of it stays.
        const layout = laptopLayout(join(back, "undone"));
        const stamp = Date.now();
        const workspace = join(layout.projects, dirname(project));
        const inTheWay = `${workspace}.old-${stamp}`;
        for (const one of [workspace, join(inTheWay, "x")]) mkdirSync(one, { recursive: true });
        const now = spyOn(Date, "now").mockReturnValue(stamp);
        try {
          await expect(restoreBackup(taken.path, layout.dataDir)).rejects.toThrow();
        } finally {
          now.mockRestore();
        }
        expect(existsSync(layout.pglite)).toBe(false);
        expect(existsSync(layout.files)).toBe(false);
        expect(readdirSync(workspace)).toEqual([]);
        expect(readdirSync(layout.projects)).toHaveLength(2);
      }
      expect(outcome.from).toBe("portable");
      expect(outcome.keyRestored).toBe(false);
      expect(existsSync(join(laptopLayout(back).files, "hello.txt"))).toBe(true);
      const checks = await collectChecks({ dataDir: back, port: 0, host: "127.0.0.1" });
      expect(checks.find((c) => c.name === "database (PGlite)")?.detail).toContain("0 applied now");
      const home = await createDb({ url: laptopLayout(back).databaseUrl });
      try {
        const there = await home.db.select().from(schema.workspaces);
        expect(there.filter((one) => one.slug === "carried")).toHaveLength(1);
      } finally {
        await home.close();
      }

      // One that has lost a part of itself is refused, and leaves nothing `perch dev` would open.
      const manifest = join(taken.path, "manifest.json");
      const said = JSON.parse(readFileSync(manifest, "utf8"));
      said.projects = { file: "projects.tar.gz", bytes: 9, projects: 1 };
      writeFileSync(manifest, JSON.stringify(said));
      writeFileSync(join(taken.path, "projects.tar.gz"), "no archive");
      const fresh = join(back, "fresh");
      const database = laptopLayout(fresh).pglite;
      await expect(restoreBackup(taken.path, fresh)).rejects.toThrow(/tar .*--without-projects/s);
      expect(existsSync(database)).toBe(false);
      // Whoever wants the rest without the working copies says so.
      const without = { withoutProjects: true };
      renameSync(join(taken.path, "files"), join(taken.path, "elsewhere"));
      await expect(restoreBackup(taken.path, fresh, without)).rejects.toThrow(/no files/);
      expect(existsSync(database)).toBe(false);
      renameSync(join(taken.path, "elsewhere"), join(taken.path, "files"));
      const rest = await restoreBackup(taken.path, fresh, without);
      expect(rest).toMatchObject({ projects: 0, projectsLeft: 1 });
    } finally {
      await team.close();
      for (const dir of [teamFiles, teamBackups, back, laptopBackup]) {
        rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
      }
    }
  }, 180_000);
});

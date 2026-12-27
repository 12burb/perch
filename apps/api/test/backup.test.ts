import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { databaseIsEmpty, schema } from "@perch/db";
import { generateMasterKey } from "@perch/vault";
import { eq } from "drizzle-orm";
import type { Booted } from "../src/boot.ts";
import { type RunningServer, serve } from "../src/server.ts";
import { BackupsService, fingerprintKey, readManifest } from "../src/services/backups.ts";
import { bootTestApp, TEST_ADMIN } from "../src/testing.ts";

/**
 * Backups you can trust (task 4.4).
 *
 * The acceptance is the second test: a backup taken from one instance restores into an empty one,
 * and the workspace is all there — the same person signs in, the channel and its message are where
 * they were, the uploaded file is beside them, and a vault-encrypted credential still decrypts.
 */

let one: Booted;
let running: RunningServer;
let base = "";
let cookie = "";
let ws = "";
let channelId = "";
let backupsDir = "";
let filesOne = "";
let filesTwo = "";
const masterKey = generateMasterKey();
const secret = "sk-the-one-that-must-survive";

function cookiesFrom(res: Response): string {
  return res.headers
    .getSetCookie()
    .map((part) => part.split(";")[0] ?? "")
    .filter(Boolean)
    .join("; ");
}

async function call(path: string, init: { method?: string; json?: unknown; as?: string } = {}) {
  const res = await fetch(`${base}${path}`, {
    method: init.method ?? "GET",
    headers: { cookie: init.as ?? cookie, "content-type": "application/json", origin: base },
    body: init.json === undefined ? undefined : JSON.stringify(init.json),
  });
  const text = await res.text();
  return { status: res.status, body: (text ? JSON.parse(text) : null) as never };
}

async function signIn(url: string, who = TEST_ADMIN): Promise<string> {
  const res = await fetch(`${url}/api/auth/sign-in/email`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: url },
    body: JSON.stringify({ email: who.email, password: who.password }),
  });
  expect(res.status).toBe(200);
  return cookiesFrom(res);
}

beforeAll(async () => {
  backupsDir = mkdtempSync(join(tmpdir(), "perch-backups-"));
  filesOne = mkdtempSync(join(tmpdir(), "perch-files-one-"));
  filesTwo = mkdtempSync(join(tmpdir(), "perch-files-two-"));
  one = await bootTestApp({
    PERCH_MASTER_KEY: masterKey,
    PERCH_BACKUP_DIR: backupsDir,
    PERCH_FILES_DIR: filesOne,
  });
  running = serve(one, { port: 0, hostname: "127.0.0.1" });
  base = running.url;
  cookie = await signIn(base);

  ws = (
    (await call("/api/workspaces", { method: "POST", json: { name: "The Nest" } })).body as {
      id: string;
    }
  ).id;
  channelId = (
    (
      await call(`/api/workspaces/${ws}/channels`, {
        method: "POST",
        json: { type: "public", name: "general" },
      })
    ).body as { id: string }
  ).id;
  await call(`/api/workspaces/${ws}/channels/${channelId}/messages`, {
    method: "POST",
    json: { blocks: [{ type: "text", text: "we are all here" }] },
  });
  // A credential, so the backup is carrying something only the vault key can read.
  const credential = await call(`/api/workspaces/${ws}/credentials`, {
    method: "POST",
    json: { provider: "openai", kind: "api_key", scope: "workspace", label: "Key", secret },
  });
  expect(credential.status).toBe(201);
  // And a file beside the database.
  writeFileSync(join(filesOne, "hello.txt"), "hi");
  // A bot's scheduled trigger, which lives nowhere but its row in the queue.
  await one.queue.schedule({
    key: "bot:digest:0",
    queue: "bots",
    cron: "0 9 * * 1-5",
    payload: { botId: "digest", index: 0 },
  });
}, 120_000);

afterAll(async () => {
  await running?.stop();
  for (const dir of [backupsDir, filesOne, filesTwo]) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("backups (task 4.4)", () => {
  test("only the instance's admin may take one, and the directory is the record", async () => {
    const taken = await call("/api/admin/backup", { method: "POST" });
    expect(taken.status).toBe(201);
    const backup = taken.body as { id: string; rows: number; files: number };
    expect(backup.id).toMatch(/^perch-\d{4}-\d{2}-\d{2}T/);
    expect(backup.rows).toBeGreaterThan(0);
    expect(backup.files).toBe(1);
    expect(existsSync(join(backupsDir, backup.id, "database.jsonl.gz"))).toBe(true);
    // The key is fingerprinted, never written, unless the operator asks for it.
    expect(existsSync(join(backupsDir, backup.id, "master.key"))).toBe(false);
    const manifest = JSON.parse(
      readFileSync(join(backupsDir, backup.id, "manifest.json"), "utf8"),
    ) as {
      masterKey: { included: boolean; fingerprint: string };
      database: { migrations: number };
    };
    expect(manifest.masterKey.included).toBe(false);
    expect(manifest.masterKey.fingerprint).toHaveLength(16);
    // The schema the rows were read at travels with them.
    expect(manifest.database.migrations).toBeGreaterThan(40);
    // A backup holds everything: only its owner may look inside (not on Windows, which has no modes).
    if (process.platform !== "win32") {
      expect(statSync(join(backupsDir, backup.id)).mode & 0o777).toBe(0o700);
    }

    const listed = await call("/api/admin/backup");
    expect(listed.status).toBe(200);
    const body = listed.body as { directory: string; cron: string; backups: { id: string }[] };
    expect(body.directory).toBe(backupsDir);
    expect(body.cron).toBe("0 3 * * *");
    expect(body.backups.map((one) => one.id)).toEqual([backup.id]);

    // Anybody else is refused, however many workspaces of their own they own.
    const signedUp = await fetch(`${base}/api/auth/sign-up/email`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: base },
      body: JSON.stringify({
        name: "Sam",
        email: "sam@perch.test",
        password: "correct horse battery staple",
      }),
    });
    const theirs = cookiesFrom(signedUp);
    expect((await call("/api/admin/backup", { as: theirs })).status).toBe(403);
    expect((await call("/api/admin/backup", { method: "POST", as: theirs })).status).toBe(403);
  }, 120_000);

  test("retention keeps the newest and removes the rest", async () => {
    const dir = mkdtempSync(join(tmpdir(), "perch-keep-"));
    try {
      // A clock the test moves, because two backups in the same second would share a name.
      let day = 1;
      const service = new BackupsService({
        env: { ...one.env, backup: { ...one.env.backup, dir, keep: 2 } },
        db: one.db,
        log: one.log,
        version: { version: "test" },
        now: () => new Date(Date.UTC(2026, 0, day, 3)),
      });
      for (day = 1; day <= 4; day += 1) await service.create();
      expect(service.list().map((backup) => backup.id)).toEqual([
        "perch-2026-01-04T03-00-00Z",
        "perch-2026-01-03T03-00-00Z",
      ]);
      expect(existsSync(join(dir, "perch-2026-01-01T03-00-00Z"))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);

  test("a failure to prune an older backup keeps the one just taken", async () => {
    const dir = mkdtempSync(join(tmpdir(), "perch-prune-"));
    try {
      // An older directory that cannot be removed (a file busy on Windows, a permission).
      class Stuck extends BackupsService {
        override prune(): string[] {
          throw new Error("EBUSY: resource busy or locked");
        }
      }
      const service = new Stuck({
        env: { ...one.env, backup: { ...one.env.backup, dir, keep: 1 } },
        db: one.db,
        log: one.log,
        version: { version: "test" },
        now: () => new Date(Date.UTC(2026, 1, 1, 3)),
      });
      const taken = await service.create();
      expect(existsSync(join(taken.path, "manifest.json"))).toBe(true);
      expect(existsSync(join(taken.path, "database.jsonl.gz"))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);

  test("a backup that was cut off is never one of them, and does not stay on the disk", async () => {
    const dir = mkdtempSync(join(tmpdir(), "perch-cut-off-"));
    try {
      // What a killed process leaves, from this version and from the ones before it.
      const leave = (name: string, files: string[]) => {
        mkdirSync(join(dir, name));
        for (const file of files) writeFileSync(join(dir, name, file), "half");
      };
      leave("perch-2026-01-01T03-00-00Z", ["database.jsonl.gz"]);
      leave("perch-2026-01-02T03-00-00Z.partial", ["database.jsonl.gz", "manifest.json"]);
      // One that is being written now, by somebody who asked for a backup of their own.
      leave("perch-2026-01-10T02-59-00Z.partial", ["database.jsonl.gz"]);
      leave("notes", ["todo.txt"]);
      const seen: string[] = [];
      const service = new BackupsService({
        env: { ...one.env, backup: { ...one.env.backup, dir, keep: 1 } },
        db: one.db,
        log: one.log,
        version: { version: "test" },
        now: () => new Date(Date.UTC(2026, 0, 10, 3)),
        // The supervisor is handed the directory the backup will be found in, and finds it whole.
        requestVolumes: async (path) => {
          seen.push(path);
          expect(existsSync(join(path, "manifest.json"))).toBe(true);
        },
      });
      const taken = await service.create();
      expect(seen).toEqual([taken.path]);
      expect(service.list().map((backup) => backup.id)).toEqual([taken.id]);
      expect(readdirSync(dir).sort()).toEqual([
        "notes",
        "perch-2026-01-10T02-59-00Z.partial",
        "perch-2026-01-10T03-00-00Z",
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);

  test("a backup that cannot be brought back whole is refused before anything is touched", async () => {
    const [backup] = one.backups.list();
    if (!backup) throw new Error("no backup to copy");
    const dir = mkdtempSync(join(tmpdir(), "perch-whole-"));
    const files = mkdtempSync(join(tmpdir(), "perch-whole-files-"));
    const two = await bootTestApp(
      { PERCH_MASTER_KEY: masterKey, PERCH_FILES_DIR: files },
      { setup: false },
    );
    const write = (change: Partial<typeof backup.manifest>) =>
      writeFileSync(join(dir, "manifest.json"), JSON.stringify({ ...backup.manifest, ...change }));
    const untouched = async () => {
      expect(await databaseIsEmpty(two.db.db)).toBe(true);
      expect(readdirSync(files)).toEqual([]);
    };
    try {
      cpSync(backup.path, dir, { recursive: true });
      rmSync(join(dir, "files"), { recursive: true });
      await expect(two.backups.restore(dir)).rejects.toThrow(/files/);
      await untouched();

      cpSync(join(backup.path, "files"), join(dir, "files"), { recursive: true });
      write({ projects: { file: "projects.tar.gz", bytes: 9, projects: 3 } });
      // The projects' files are on a volume the api does not have: it says who puts them back.
      await expect(two.backups.restore(dir)).rejects.toThrow(/3 projects.*restore-projects/s);
      await untouched();
      // The files are ready before the database is loaded, and go where they belong after it.
      const dump = join(dir, backup.manifest.database.file);
      const whole = readFileSync(dump);
      writeFileSync(dump, whole.subarray(0, whole.length >> 1));
      await expect(two.backups.restore(dir, { withoutProjects: true })).rejects.toThrow();
      await untouched();
      writeFileSync(dump, whole);
      const restored = await two.backups.restore(dir, { withoutProjects: true });
      expect(restored).toMatchObject({ files: 1, projectsLeft: 3 });
      expect(readdirSync(files)).toEqual(["hello.txt"]);
    } finally {
      await two.close();
      for (const one of [dir, files]) rmSync(one, { recursive: true, force: true });
    }
  }, 120_000);

  // Root reads everything, and Windows has no such modes.
  test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "a backup somebody else copied here is said to be unreadable, not to be none",
    () => {
      const dir = mkdtempSync(join(tmpdir(), "perch-unreadable-"));
      try {
        writeFileSync(join(dir, "manifest.json"), "{}");
        chmodSync(dir, 0o000);
        expect(() => readManifest(dir)).toThrow(/chown/);
      } finally {
        chmodSync(dir, 0o700);
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  test("a laptop backup's manifest reads as an instance backup, and a manifest cannot point outside its directory", () => {
    const [backup] = one.backups.list();
    if (!backup) throw new Error("no backup to copy");
    const dir = mkdtempSync(join(tmpdir(), "perch-laptop-manifest-"));
    try {
      // What `perch backup` wrote before both writers shared one format.
      cpSync(join(backup.path, "database.jsonl.gz"), join(dir, "database.jsonl.gz"));
      mkdirSync(join(dir, "files"));
      writeFileSync(join(dir, "files", "a.txt"), "a");
      writeFileSync(join(dir, "master.key"), `${masterKey}\n`);
      writeFileSync(
        join(dir, "manifest.json"),
        JSON.stringify({
          format: "perch-backup",
          version: 2,
          createdAt: "2026-09-01T00:00:00.000Z",
          dataDir: "/home/someone/.perch",
          pglite: "pglite.tar.gz",
          database: { file: "database.jsonl.gz", tables: 60, rows: 12 },
          files: true,
          masterKey: true,
        }),
      );
      const read = readManifest(dir);
      expect(read).toMatchObject({
        format: "perch-instance-backup",
        mode: "laptop",
        driver: "pglite",
        database: { file: "database.jsonl.gz", rows: 12 },
        files: { dir: "files", count: 1 },
        masterKey: { included: true, fingerprint: fingerprintKey(masterKey) },
        pglite: "pglite.tar.gz",
      });

      // A manifest naming a path outside the backup is refused before anything is read or copied.
      writeFileSync(
        join(dir, "manifest.json"),
        JSON.stringify({ ...backup.manifest, files: { dir: "../../etc", count: 1, bytes: 1 } }),
      );
      expect(() => readManifest(dir)).toThrow("not a Perch backup");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a backup restores into an empty instance and the workspace is all there", async () => {
    const [backup] = one.backups.list();
    expect(backup).toBeDefined();
    if (!backup) return;

    // A second Perch that knows nothing: no setup wizard, no rows, its own files directory.
    const two = await bootTestApp(
      { PERCH_MASTER_KEY: masterKey, PERCH_FILES_DIR: filesTwo },
      { setup: false },
    );
    const secondServer = serve(two, { port: 0, hostname: "127.0.0.1" });
    try {
      const restored = await two.backups.restore(backup.path);
      expect(restored.rows).toBeGreaterThan(0);
      expect(restored.keyMatches).toBe(true);

      // The same person signs in — their account came back with everything else.
      const theirCookie = await signIn(secondServer.url);
      const workspaces = await fetch(`${secondServer.url}/api/workspaces`, {
        headers: { cookie: theirCookie },
      });
      const list = (await workspaces.json()) as { workspaces: { id: string; name: string }[] };
      expect(list.workspaces.map((one) => one.name).sort()).toEqual(["Admin", "The Nest"]);

      const messages = await fetch(
        `${secondServer.url}/api/workspaces/${ws}/channels/${channelId}/messages`,
        { headers: { cookie: theirCookie } },
      );
      const said = (await messages.json()) as { messages: { blocks: { text?: string }[] }[] };
      expect(said.messages.map((m) => m.blocks[0]?.text)).toContain("we are all here");

      // The uploaded file came across too.
      expect(readFileSync(join(filesTwo, "hello.txt"), "utf8")).toBe("hi");

      // And the bot's schedule, which lived nowhere but the queue.
      const schedules = await two.db.db
        .select()
        .from(schema.jobs)
        .where(eq(schema.jobs.key, "bot:digest:0"));
      expect(schedules.map((job) => job.cron)).toEqual(["0 9 * * 1-5"]);

      // And the vault still opens what it was given, because the key is the same key.
      const [credential] = await two.db.db
        .select()
        .from(schema.providerCredentials)
        .where(eq(schema.providerCredentials.workspaceId, ws));
      expect(credential).toBeDefined();
      expect(
        await two.vault.decryptString(
          credential?.ciphertext ?? new Uint8Array(),
          `provider_credential:${ws}`,
        ),
      ).toBe(secret);

      // Restoring on top of a Perch that already has rows is refused, not merged.
      const refused = await two.backups.restore(backup.path).catch((error: Error) => error.message);
      expect(refused).toContain("already has data");
      // And it does not offer a way around it that has never worked.
      expect(refused).not.toContain("force");
      expect(refused).toContain("empty database");
    } finally {
      // stop() closes the instance it is serving, so there is nothing left to close after it.
      await secondServer.stop();
    }
  }, 180_000);
});

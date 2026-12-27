import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Db, schema } from "@perch/db";
import { createVault, generateMasterKey, type Vault } from "@perch/vault";
import { and, eq, getTableName, is } from "drizzle-orm";
import { type AnyPgColumn, getTableConfig, PgTable } from "drizzle-orm/pg-core";
import { type Booted, boot } from "../src/boot.ts";
import { loadEnv } from "../src/env.ts";
import { silentLogger } from "../src/logging.ts";
import { startRun } from "../src/repos/bots.ts";
import { getConnection, insertConnection } from "../src/repos/connections.ts";
import { enqueue, getEntry, updateEntry } from "../src/repos/merge.ts";
import { getEntrant, getRace, insertEntrant, insertRace } from "../src/repos/races.ts";
import { getSession, insertSession, listEvents } from "../src/repos/sessions.ts";
import { getWorkItem, insertWorkItem } from "../src/repos/work.ts";
import { INTERRUPTED } from "../src/services/bots.ts";
import { decryptDeployKey, getOrCreateDeployKey } from "../src/services/deploy-keys.ts";
import { publicKey } from "../src/services/push.ts";
import { lookAtKey, SEALED } from "../src/services/sealed.ts";
import { completeSetup } from "../src/services/setup.ts";
import { whyNotStarted } from "../src/startup.ts";
import { bootTestApp, sessionIs, TEST_ADMIN } from "../src/testing.ts";

/**
 * What a restart leaves behind (ADR-0165, ADR-0177). A session's round, a bot's run and a landing
 * all live in the process that started them; after a restart nothing will ever finish them, so the
 * process that owns that work settles it at boot — and only that process: the supervisor and a
 * backup boot beside a running api, and settling from there would fail the api's own work.
 *
 * Three boots over one PGlite directory: the one that leaves the mess, one the way the supervisor
 * boots (which must leave it alone), and one the way the api boots (which must clear it up).
 */

const dir = mkdtempSync(join(tmpdir(), "perch-restart-"));
const masterKey = generateMasterKey();
const overrides = {
  DATABASE_URL: `pglite://${join(dir, "db")}`,
  PERCH_MASTER_KEY: masterKey,
  PERCH_LOG_LEVEL: "silent",
  PERCH_DATA_DIR: join(dir, "data"),
};

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

/** A later boot over the same database, the way an entrypoint boots it. */
function bootAgain(recover: boolean | undefined): Promise<Booted> {
  return boot({
    env: loadEnv(overrides),
    log: silentLogger(),
    mergeQueueResumeMs: 50,
    ...(recover === undefined ? {} : { recover }),
  });
}

async function until(check: () => Promise<boolean>, ms = 30_000): Promise<void> {
  const stop = Date.now() + ms;
  while (Date.now() < stop) {
    if (await check()) return;
    await Bun.sleep(50);
  }
  throw new Error("it never happened");
}

/** Everything the first process left mid-flight, by id. */
type Left = {
  settingUp: string;
  running: string;
  asking: string;
  idle: string;
  between: string;
  item: string;
  entrant: string;
  race: string;
  unasked: string;
  run: string;
  /** What two bots had written of their answers: half of one, and nothing yet. */
  half: string;
  nothing: string;
  hop: string;
  landing: string;
  waiting: string;
  owner: string;
};

async function leaveItRunning(db: Db): Promise<Left> {
  const [owner] = await db
    .select()
    .from(schema.users)
    .where(eq(schema.users.email, TEST_ADMIN.email));
  const [workspace] = await db.select().from(schema.workspaces).limit(1);
  if (!owner || !workspace) throw new Error("setup made no admin or workspace");
  const workspaceId = workspace.id;
  const [project] = await db
    .insert(schema.projects)
    .values({ workspaceId, key: "RS", name: "restart", status: "ready", createdBy: owner.id })
    .returning();
  const [settingUp] = await db
    .insert(schema.projects)
    .values({ workspaceId, key: "SU", name: "setting-up", status: "setting_up" })
    .returning();
  if (!project || !settingUp) throw new Error("no projects");
  const projectId = project.id;

  const session = async (status: "running" | "needs_you" | "idle", unattended = false) => {
    const row = await insertSession(db, {
      workspaceId,
      projectId,
      runnerId: null,
      userId: owner.id,
      engine: "fake",
      model: { provider: "fake", modelId: "fake" },
      mode: "build",
      title: status,
      unattended,
    });
    await sessionIs(db, row.id, status);
    return row.id;
  };
  const running = await session("running");
  const asking = await session("needs_you");
  const idle = await session("idle");
  // Opened for a card, and stopped before its first turn was sent.
  const between = await session("idle", true);

  // The board shows the running one working on an item, and a race waits on the asking one.
  const item = await insertWorkItem(db, {
    workspaceId,
    projectId,
    title: "Fix the header",
    state: "running",
    sessionId: running,
  });
  const race = await insertRace(db, { workspaceId, projectId, prompt: "fix it" });
  const entrant = await insertEntrant(db, {
    raceId: race.id,
    branch: "perch/race/fake",
    engine: "fake",
    sessionId: asking,
  });

  // Another race had all its entrants' rows, and none of them had been given its session yet.
  const begun = await insertRace(db, { workspaceId, projectId, prompt: "fix it too" });
  const unasked = await insertEntrant(db, { raceId: begun.id, branch: "perch/x", engine: "fake" });

  // A bot halfway through answering, as one hop of a chain.
  const [bot] = await db
    .insert(schema.bots)
    .values({ workspaceId, handle: "wren", name: "Wren", ownerId: owner.id })
    .returning();
  const [channel] = await db
    .insert(schema.channels)
    .values({ workspaceId, type: "public", name: "restart" })
    .returning();
  if (!bot || !channel) throw new Error("no bot or channel");
  const [root] = await db
    .insert(schema.messages)
    .values({ workspaceId, channelId: channel.id, authorType: "user", authorId: owner.id })
    .returning();
  if (!root) throw new Error("no message");
  const answering = async (text: string) => {
    const [message] = await db
      .insert(schema.messages)
      .values({
        workspaceId,
        channelId: channel.id,
        threadRootId: root.id,
        authorType: "bot",
        authorId: bot.id,
        blocks: [{ type: "text", text }],
      })
      .returning();
    if (!message) throw new Error("no answer");
    const messageId = message.id;
    const run = await startRun(db, { workspaceId, botId: bot.id, trigger: "mention", messageId });
    return { run, messageId };
  };
  const { run, messageId: half } = await answering("Half a sentence and then");
  const { messageId: nothing } = await answering("…");
  const [hop] = await db
    .insert(schema.botChains)
    .values({
      workspaceId,
      threadRootId: root.id,
      fromType: "user",
      fromId: owner.id,
      toBotId: bot.id,
    })
    .returning();
  if (!hop) throw new Error("no hop");

  // A landing claimed a minute ago — inside its lease — and a branch waiting behind it.
  const landing = await enqueue(db, {
    workspaceId,
    projectId,
    branch: "perch/landing",
    base: "main",
    requestedBy: owner.id,
  });
  await updateEntry(db, landing.id, {
    state: "landing",
    startedAt: new Date(Date.now() - 60_000),
  });
  const waiting = await enqueue(db, {
    workspaceId,
    projectId,
    branch: "perch/waiting",
    base: "main",
    requestedBy: owner.id,
  });

  return {
    settingUp: settingUp.id,
    running,
    asking,
    idle,
    between,
    item: item.id,
    entrant: entrant.id,
    race: race.id,
    unasked: unasked.id,
    run: run.id,
    half,
    nothing,
    hop: hop.id,
    landing: landing.id,
    waiting: waiting.id,
    owner: owner.id,
  };
}

let left: Left;

describe("a restart (ADR-0165, ADR-0177)", () => {
  test("the first process leaves sessions, runs, a setup and a landing in flight", async () => {
    const first = await bootTestApp(overrides);
    try {
      left = await leaveItRunning(first.db.db);
    } finally {
      await first.close();
    }
  }, 120_000);

  test("a process that does not own that work (the supervisor, a backup) leaves it alone (A-co-16)", async () => {
    const supervisor = await bootAgain(false);
    try {
      // Long enough for a queue timer to have fired many times, had one been started.
      await Bun.sleep(500);
      const db = supervisor.db.db;
      const [project] = await db
        .select()
        .from(schema.projects)
        .where(eq(schema.projects.id, left.settingUp));
      expect(project?.status).toBe("setting_up");
      expect((await getSession(db, left.running))?.status).toBe("running");
      expect((await getSession(db, left.asking))?.status).toBe("needs_you");
      const [run] = await db.select().from(schema.botRuns).where(eq(schema.botRuns.id, left.run));
      expect(run?.status).toBe("running");
      expect((await getEntry(db, left.landing))?.state).toBe("landing");
      expect((await getEntrant(db, left.unasked))?.state).toBe("running");
      expect((await getEntry(db, left.waiting))?.state).toBe("waiting");
    } finally {
      await supervisor.close();
    }
  }, 120_000);

  test("the api that boots next ends what was interrupted and says so, so what waits on it moves (X-data-14, A-sm-12)", async () => {
    const api = await bootAgain(undefined);
    try {
      const db = api.db.db;
      // The setup is failed, as before (ADR-0165).
      const [project] = await db
        .select()
        .from(schema.projects)
        .where(eq(schema.projects.id, left.settingUp));
      expect(project?.status).toBe("error");

      // Sessions mid-round, or stopped on a permission nobody can answer now, are errors with the
      // reason, and so is one Perch was about to send its next turn; a person's own that was between
      // rounds is untouched.
      for (const id of [left.running, left.asking, left.between]) {
        const session = await getSession(db, id);
        expect(session?.status).toBe("error");
        expect(session?.statusMessage).toBe(INTERRUPTED);
        // And the transcript says what happened.
        const events = await listEvents(db, id);
        expect(events.at(-1)?.event).toEqual({ type: "error", message: INTERRUPTED });
      }
      expect((await getSession(db, left.idle))?.status).toBe("idle");

      // `session.status` went out: the board and the race followed it.
      await until(async () => (await getWorkItem(db, left.item))?.state === "needs_you");
      await until(async () => (await getEntrant(db, left.entrant))?.state === "failed");
      // That was its last one, and a race nobody is left in is over (ADR-0203).
      await until(async () => (await getRace(db, left.race))?.state === "cancelled");
      await until(async () => (await getEntrant(db, left.unasked))?.state === "failed");

      // The bot's run and its hop are over, and the bot's owner is told it could not answer.
      const [run] = await db.select().from(schema.botRuns).where(eq(schema.botRuns.id, left.run));
      expect(run?.status).toBe("error");
      expect(run?.error).toBe(INTERRUPTED);
      expect(run?.endedAt).not.toBeNull();
      // And what it had written says that it is not the whole answer, which half of one does not show.
      const said = async (id: string) => {
        const [row] = await db.select().from(schema.messages).where(eq(schema.messages.id, id));
        return row?.blocks;
      };
      expect(await said(left.half)).toEqual([
        { type: "text", text: `Half a sentence and then\n\n_${INTERRUPTED}._` },
      ]);
      expect(await said(left.nothing)).toEqual([{ type: "text", text: INTERRUPTED }]);
      const [hop] = await db
        .select()
        .from(schema.botChains)
        .where(eq(schema.botChains.id, left.hop));
      expect(hop?.status).toBe("error");
      await until(async () => {
        const told = await db
          .select()
          .from(schema.inboxItems)
          .where(
            and(eq(schema.inboxItems.userId, left.owner), eq(schema.inboxItems.refId, left.run)),
          );
        return told.length === 1;
      });

      // And the merge queue is picked up without anything new being queued (X-data-13): the
      // landing the old process claimed is released at once rather than after its lease, and the
      // branch behind it is taken (there is no runner here, so it fails rather than lands).
      await until(async () => (await getEntry(db, left.landing))?.state === "failed");
      expect((await getEntry(db, left.landing))?.detail ?? "").toContain("interrupted");
      await until(async () => {
        const state = (await getEntry(db, left.waiting))?.state;
        return state !== "waiting" && state !== "landing";
      });
    } finally {
      await api.mergeQueue.settled(30_000);
      await api.close();
    }
  }, 120_000);
});

/**
 * A master key that is not the one the credentials here were sealed with (ADR-0222). Laptop mode's is
 * a file beside the database, so it is the one that gets left behind when a directory is moved.
 */
describe("a master key that opens nothing", () => {
  const dataDir = join(dir, "laptop");
  const keyFile = join(dataDir, "master.key");
  const start = (more: Record<string, string> = {}) =>
    boot({
      env: loadEnv({
        DATABASE_URL: `pglite://${join(dir, "laptop-db")}`,
        PERCH_DATA_DIR: dataDir,
        PERCH_LOG_LEVEL: "silent",
        ...more,
      }),
      log: silentLogger(),
    });

  test("Perch does not start, writes no other key, and says which one is missing", async () => {
    const first = await start();
    const { db } = first.db;
    await completeSetup(
      { db, bus: first.bus, auth: first.auth, publicUrl: first.env.publicUrl },
      {
        admin: TEST_ADMIN,
        workspace: { name: "Keys" },
        publicUrl: first.env.publicUrl,
        telemetry: false,
      },
    );
    const [owner] = await db.select().from(schema.users);
    const [ws] = await db.select().from(schema.workspaces);
    if (!owner || !ws) throw new Error("nobody to hold a key");
    const keep = { db, vault: first.vault, bus: first.bus };
    const deployKey = await getOrCreateDeployKey(keep, ws.id);
    const connection = await insertConnection(db, {
      workspaceId: ws.id,
      ownerType: "workspace",
      ownerId: owner.id,
      provider: "github",
      kind: "token",
      ciphertext: await first.vault.encrypt("github_pat_1", `connection:${ws.id}`),
      scopes: [],
      expiresAt: null,
      metadata: {},
    });
    const push = await publicKey(first);
    await first.close();
    const key = readFileSync(keyFile, "utf8");

    rmSync(keyFile);
    const refused = await start().catch((error: unknown) => error);
    expect(whyNotStarted(refused)).toContain(first.vault.keyId);
    expect(whyNotStarted(refused)).toContain(keyFile);
    expect(existsSync(keyFile)).toBe(false);
    // One that was put in its place by hand opens as little.
    const other = generateMasterKey();
    await expect(start({ PERCH_MASTER_KEY: other })).rejects.toThrow(/PERCH_MASTER_KEY_LOST/);

    // With the right one back, everything is as it was.
    writeFileSync(keyFile, key);
    const back = await start();
    expect((await getConnection(back.db.db, connection.id))?.status).toBe("active");
    await back.close();

    // Lost for good, and said to be: Perch starts, and nothing pretends to work any more.
    rmSync(keyFile);
    const anew = await start({ PERCH_MASTER_KEY_LOST: "on" });
    expect(existsSync(keyFile)).toBe(true);
    expect((await getConnection(anew.db.db, connection.id))?.status).toBe("invalid");
    const fresh = await getOrCreateDeployKey({ ...keep, db: anew.db.db, vault: anew.vault }, ws.id);
    expect(fresh.fingerprint).not.toBe(deployKey.fingerprint);
    expect(await decryptDeployKey({ db: anew.db.db, vault: anew.vault }, ws.id)).toContain("KEY");
    const newPush = await publicKey(anew);
    expect(newPush).not.toBe(push);
    expect(await publicKey(anew)).toBe(newPush);
    await anew.close();
    // It is said once.
    await (await start()).close();
  }, 120_000);

  test("whatever is sealed in the database is looked at", () => {
    const sealed = Object.values(schema)
      .filter((one) => is(one, PgTable))
      .flatMap((table) => getTableConfig(table).columns)
      .filter((column) => column.getSQLType() === "bytea");
    const name = (column: AnyPgColumn) => `${getTableName(column.table)}.${column.name}`;
    expect(sealed.map(name).sort()).toEqual(SEALED.map(([, column]) => name(column)).sort());
  });

  test("a Perch with nothing sealed in it takes a new key without a word", async () => {
    const empty = {
      DATABASE_URL: `pglite://${join(dir, "empty-db")}`,
      PERCH_DATA_DIR: join(dir, "empty"),
    };
    await (await start(empty)).close();
    rmSync(join(dir, "empty", "master.key"));
    await (await start(empty)).close();
    expect(existsSync(join(dir, "empty", "master.key"))).toBe(true);
  }, 60_000);
});

test("a model key that was removed from under a brain is not one that needs another key", async () => {
  const booted = await bootTestApp();
  const { db } = booted.db;
  const [ws] = await db.select().from(schema.workspaces).limit(1);
  const [owner] = await db.select().from(schema.users).limit(1);
  // What `removeCredential` leaves of one: its name, with nothing sealed in it.
  await db.insert(schema.providerCredentials).values({
    workspaceId: ws?.id ?? "",
    scope: "workspace",
    ownerId: owner?.id ?? "",
    provider: "openai",
    ciphertext: new Uint8Array(0),
    status: "revoked",
    label: "Gone",
  });
  const env = { mode: "laptop", dataDir: dir } as const;
  const said = await lookAtKey({ db, vault: booted.vault, env });
  expect(said).toEqual({ others: [], missing: [], reason: null });
  await booted.close();
}, 30_000);

test("two people who open the deploy key at once are shown the same one", async () => {
  const booted = await bootTestApp();
  const { db } = booted.db;
  const [ws] = await db.select().from(schema.workspaces).limit(1);
  const id = ws?.id ?? "";
  const shown = async (vault: Vault) => {
    const deps = { db, vault, bus: booted.bus };
    const both = await Promise.all([
      getOrCreateDeployKey(deps, id),
      getOrCreateDeployKey(deps, id),
    ]);
    const kept = (await getOrCreateDeployKey(deps, id)).fingerprint;
    expect(both.map((one) => one.fingerprint)).toEqual([kept, kept]);
    return kept;
  };
  const first = await shown(booted.vault);
  // And the one that takes its place when the master key it was sealed with is lost.
  expect(await shown(createVault({ masterKey: generateMasterKey() }))).not.toBe(first);
  await booted.close();
}, 30_000);

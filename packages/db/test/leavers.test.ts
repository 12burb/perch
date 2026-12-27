import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { asc, sql } from "drizzle-orm";
import {
  createDb,
  type DbHandle,
  embeddedMigrations,
  migrateTo,
  newId,
  schema,
} from "../src/index.ts";

/**
 * What a membership gave ends when it does (ADR-0199). Migration 0041 does for the people who left
 * before that rule what removing somebody does now: their places in the workspace's channels, the
 * machines they had connected to it, and the invites they never used all go. Nobody else's do.
 */

const BEFORE = embeddedMigrations().findIndex((m) =>
  m.sql.some((statement) => statement.includes('"invites_invited_by_users_id_fk"')),
);

let handle: DbHandle;
const [ada, bo] = [newId(), newId()];
const [nest, other] = [newId(), newId()];
const [payroll, elsewhere] = [newId(), newId()];

beforeAll(async () => {
  handle = await createDb({ url: "pglite://memory" });
  expect(BEFORE).toBeGreaterThan(0);
  await migrateTo(handle.db, BEFORE);
  for (const [id, name] of [
    [ada, "ada"],
    [bo, "bo"],
  ] as const) {
    const email = `${name}@perch.test`;
    await handle.db.insert(schema.authUser).values({ id: `auth-${name}`, name, email });
    await handle.db
      .insert(schema.users)
      .values({ id, authUserId: `auth-${name}`, email, handle: name, name });
  }
  await handle.db.insert(schema.workspaces).values([
    { id: nest, name: "Nest", slug: "nest" },
    { id: other, name: "Other", slug: "other" },
  ]);
  // Bo has left the Nest and is still in the other workspace.
  await handle.db.insert(schema.memberships).values([
    { workspaceId: nest, userId: ada, role: "owner" },
    { workspaceId: other, userId: bo, role: "owner" },
  ]);
}, 60_000);

afterAll(async () => {
  await handle?.close();
});

describe("people who had left before leaving meant leaving", () => {
  test("the migration clears what they still had, and nothing of anybody else's", async () => {
    await handle.db.insert(schema.channels).values([
      { id: payroll, workspaceId: nest, type: "private", name: "payroll" },
      { id: elsewhere, workspaceId: other, type: "private", name: "payroll" },
    ]);
    const bot = newId();
    // One that was deleted, whose seat was left behind until migration 0045.
    const deleted = newId();
    await handle.db.execute(sql`
      insert into bots (id, workspace_id, owner_id, handle, name)
      values (${bot}, ${nest}, ${ada}, 'scout', 'Scout')`);
    await handle.db.insert(schema.channelMembers).values([
      { channelId: payroll, memberType: "user", memberId: ada },
      { channelId: payroll, memberType: "user", memberId: bo },
      { channelId: payroll, memberType: "bot", memberId: bot },
      { channelId: payroll, memberType: "bot", memberId: deleted },
      { channelId: elsewhere, memberType: "user", memberId: bo },
    ]);
    await handle.db.insert(schema.runners).values([
      { workspaceId: nest, kind: "local", name: "ada's", ownerUserId: ada },
      { workspaceId: nest, kind: "local", name: "bo's", ownerUserId: bo },
      { workspaceId: nest, kind: "hosted", name: "hosted" },
      { workspaceId: null, kind: "hosted", name: "shared" },
      { workspaceId: other, kind: "local", name: "bo's here", ownerUserId: bo },
    ]);
    // Written the way that build wrote them: the sender's column is what this migration adds.
    const invite = (workspace: string, name: string, made: string, accepted: string | null) =>
      handle.db.execute(sql`
        insert into invites (id, workspace_id, email, role, token_hash, expires_at, accepted_at, created_at)
        values (${newId()}, ${workspace}, ${name.split(" ")[0]}, 'admin', ${`${workspace} ${name}`},
                '2026-12-31', ${accepted}, ${made})`);
    await invite(nest, "bo@perch.test joined", "2026-12-20", "2026-12-21");
    await invite(nest, "bo@perch.test spare", "2026-12-19", null);
    await invite(nest, "bo@perch.test back", "2026-12-23", null);
    await invite(nest, "cy@perch.test waiting", "2026-12-20", null);
    await invite(other, "bo@perch.test elsewhere", "2026-12-19", null);

    await handle.migrate();

    const seats = await handle.db.select().from(schema.channelMembers);
    expect(seats.map((row) => [row.channelId, row.memberId]).sort()).toEqual(
      [
        [payroll, ada],
        [payroll, bot],
        [elsewhere, bo],
      ].sort(),
    );
    const machines = await handle.db
      .select()
      .from(schema.runners)
      .orderBy(asc(schema.runners.name));
    expect(machines.map((row) => row.name)).toEqual(["ada's", "bo's here", "hosted", "shared"]);
    const invites = await handle.db.select().from(schema.invites);
    expect(invites.map((row) => row.tokenHash.split(" ").at(-1)).sort()).toEqual([
      "back",
      "elsewhere",
      "joined",
      "waiting",
    ]);
    expect(invites.every((row) => row.invitedBy === null)).toBe(true);
  }, 60_000);
});

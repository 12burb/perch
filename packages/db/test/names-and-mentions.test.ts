import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import {
  createDb,
  type DbHandle,
  embeddedMigrations,
  migrateTo,
  newId,
  schema,
} from "../src/index.ts";
import { createPostgresTestDb } from "../src/testing.ts";

/**
 * Migration 0045 (ADR-0220): the unread mentions somebody had when it runs are the ones they have after
 * it, and from then on the database lets no bot and no person of one workspace share a handle.
 */

const BEFORE = embeddedMigrations().findIndex((m) =>
  m.sql.some((statement) => statement.includes('CREATE TABLE "message_mentions"')),
);

const { users, bots, memberships, workspaces, channels, messages, inboxItems, readState } = schema;

let handle: DbHandle;
const [ada, bo] = [newId(), newId()];
const [nest, other] = [newId(), newId()];

async function person(id: string, name: string): Promise<void> {
  const email = `${name}@perch.test`;
  await handle.db.insert(schema.authUser).values({ id: `auth-${id}`, name, email });
  await handle.db.insert(users).values({ id, authUserId: `auth-${id}`, email, handle: name, name });
}

const bot = (workspaceId: string, name: string) =>
  handle.db.insert(bots).values({ workspaceId, ownerId: ada, handle: name, name });

/** What the database says no to, by the name of what refused it. */
async function refusal(write: PromiseLike<unknown>): Promise<string | null> {
  try {
    await write;
    return null;
  } catch (error) {
    // The one driver calls it `constraint`, the other `constraint_name`.
    type Refused = { code?: string; constraint?: string; constraint_name?: string };
    const { cause } = error as { cause?: Refused };
    return `${cause?.code} ${cause?.constraint_name ?? cause?.constraint}`;
  }
}
const CLASH = "23505 workspace_handle_unique";

beforeAll(async () => {
  handle = await createDb({ url: "pglite://memory" });
  expect(BEFORE).toBeGreaterThan(0);
  await migrateTo(handle.db, BEFORE);
  await person(ada, "ada");
  await person(bo, "bo");
  await handle.db.insert(workspaces).values([
    { id: nest, name: "Nest", slug: "nest" },
    { id: other, name: "Other", slug: "other" },
  ]);
  await handle.db.insert(memberships).values([
    { workspaceId: nest, userId: ada, role: "owner" },
    { workspaceId: nest, userId: bo, role: "member" },
  ]);
}, 60_000);

afterAll(async () => {
  await handle?.close();
});

describe("migration 0045", () => {
  test("what named somebody and is unread still does, and a clash there was does not stop it", async () => {
    const { db } = handle;
    await db.insert(users).values({
      authUserId: await (async () => {
        await db.insert(schema.authUser).values({ id: "auth-s", name: "s", email: "s@perch.test" });
        return "auth-s";
      })(),
      email: "s@perch.test",
      handle: "sam",
      name: "Sam",
    });
    const [sam] = await db.select().from(users).where(eq(users.handle, "sam"));
    if (!sam) throw new Error("no such user");
    await db.insert(memberships).values({ workspaceId: nest, userId: sam.id, role: "member" });
    await bot(nest, "sam");

    const channelId = newId();
    await db
      .insert(channels)
      .values({ id: channelId, workspaceId: nest, type: "public", name: "g" });
    const said = Array.from({ length: 4 }, () => newId());
    const [read, unread, deleted] = said as [string, string, string, string];
    await db.insert(messages).values(
      said.map((id) => ({
        id,
        workspaceId: nest,
        channelId,
        authorType: "user" as const,
        authorId: ada,
        blocks: [{ type: "text" as const, text: "<@bo>" }],
        deletedAt: id === deleted ? new Date() : null,
      })),
    );
    await db.insert(inboxItems).values([
      ...[read, unread, deleted].map((refId) => ({
        workspaceId: nest,
        userId: bo,
        kind: "mention" as const,
        refType: "message",
        refId,
      })),
      {
        workspaceId: nest,
        userId: bo,
        kind: "permission" as const,
        refType: "session_permission",
        refId: "not a uuid",
      },
    ]);
    await db
      .insert(readState)
      .values({ userId: bo, channelId, lastReadMessageId: read, mentionCount: 1 });

    await handle.migrate();
    const kept = await db.select().from(schema.messageMentions);
    expect(kept.map(({ messageId, userId }) => ({ messageId, userId }))).toEqual([
      { messageId: unread, userId: bo },
    ]);
    // Sam can still change anything else, and take a name of his own.
    await db.update(users).set({ name: "Samuel", handle: "sam" }).where(eq(users.id, sam.id));
    await db.update(users).set({ handle: "samuel" }).where(eq(users.id, sam.id));
    expect(await refusal(db.update(users).set({ handle: "sam" }).where(eq(users.id, sam.id)))).toBe(
      CLASH,
    );
  });

  test("a bot and a person of one workspace never share a handle, whoever comes second", async () => {
    const { db } = handle;
    expect(await refusal(bot(nest, "Bo"))).toBe(CLASH);
    expect(await refusal(bot(other, "bo"))).toBeNull();
    const join = db.insert(memberships).values({ workspaceId: other, userId: bo, role: "member" });
    expect(await refusal(join)).toBe(CLASH);
    expect(await refusal(bot(nest, "deployer"))).toBeNull();
    const rename = (name: string) =>
      refusal(db.update(users).set({ handle: name }).where(eq(users.id, bo)));
    expect(await rename("Deployer")).toBe(CLASH);
    expect(await rename("bobby")).toBeNull();
    // Of a workspace he is not in, a bot's name is his to take.
    expect(await refusal(bot(other, "bee"))).toBeNull();
    expect(await rename("bee")).toBeNull();
    const [deployer] = await db.select().from(bots).where(eq(bots.handle, "deployer"));
    const change = (name: string) =>
      db
        .update(bots)
        .set({ handle: name })
        .where(eq(bots.id, deployer?.id ?? ""));
    expect(await refusal(change("bee"))).toBe(CLASH);
    expect(await refusal(change("deployer"))).toBeNull();
  });
});

describe.skipIf(!process.env.PERCH_TEST_DATABASE_URL)("two who take one name at once", () => {
  test("one of them gets it, on a database that does several things at a time", async () => {
    const postgres = await createPostgresTestDb();
    if (!postgres) return;
    const { db } = postgres;
    const lite = handle;
    handle = postgres;
    try {
      await person(ada, "ada");
      await db.insert(workspaces).values({ id: nest, name: "Nest", slug: "nest" });
      for (let round = 0; round < 25; round++) {
        const [id, name] = [newId(), `r${round}`];
        // Somebody inside takes the name a bot is given, and somebody who has it comes in as it is.
        await person(id, `was-${name}`);
        await db.insert(memberships).values({ workspaceId: nest, userId: id, role: "member" });
        const takes = await Promise.all([
          refusal(bot(nest, name)),
          refusal(db.update(users).set({ handle: name }).where(eq(users.id, id))),
        ]);
        expect(takes.filter((one) => one === CLASH)).toHaveLength(1);
        const joining = newId();
        await person(joining, `j${round}`);
        const joins = await Promise.all([
          refusal(
            db.insert(memberships).values({ workspaceId: nest, userId: joining, role: "member" }),
          ),
          refusal(bot(nest, `j${round}`)),
        ]);
        expect(joins.filter((one) => one === CLASH)).toHaveLength(1);
        // And comes in while changing to it.
        const changing = newId();
        await person(changing, `c${round}`);
        await bot(nest, `k${round}`);
        const both = await Promise.all([
          refusal(
            db.insert(memberships).values({ workspaceId: nest, userId: changing, role: "member" }),
          ),
          refusal(
            db
              .update(users)
              .set({ handle: `k${round}` })
              .where(eq(users.id, changing)),
          ),
        ]);
        expect(both.filter((one) => one === CLASH)).toHaveLength(1);
      }
    } finally {
      handle = lite;
      await postgres.close();
    }
  }, 60_000);
});

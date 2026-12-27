import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { asc } from "drizzle-orm";
import {
  createDb,
  type DbHandle,
  embeddedMigrations,
  migrateTo,
  newId,
  schema,
} from "../src/index.ts";

/**
 * One place in the merge queue for a branch (ADR-0202). Migration 0042 takes out the second place
 * two presses at the same moment could get, and then makes one impossible.
 */

const BEFORE_UNIQUE = embeddedMigrations().findIndex((m) =>
  m.sql.some((statement) => statement.includes('"merge_queue_branch_idx"')),
);

let handle: DbHandle;
const workspaceId = newId();
const [site, docs] = [newId(), newId()];

beforeAll(async () => {
  handle = await createDb({ url: "pglite://memory" });
  expect(BEFORE_UNIQUE).toBeGreaterThan(0);
  await migrateTo(handle.db, BEFORE_UNIQUE);
  await handle.db.insert(schema.workspaces).values({ id: workspaceId, name: "Nest", slug: "nest" });
  await handle.db.insert(schema.projects).values([
    { id: site, workspaceId, key: "SITE", name: "site" },
    { id: docs, workspaceId, key: "DOCS", name: "docs" },
  ]);
}, 60_000);

afterAll(async () => {
  await handle?.close();
});

describe("a branch has one place in the queue", () => {
  test("the migration keeps the one that is landing, else the first, and refuses a second after it", async () => {
    let position = 0;
    const entry = (projectId: string, branch: string, state: "waiting" | "landing" | "landed") => ({
      workspaceId,
      projectId,
      branch,
      base: "main",
      state,
      position: ++position,
    });
    await handle.db
      .insert(schema.mergeQueueEntries)
      .values([
        entry(site, "twice", "landed"),
        entry(site, "twice", "waiting"),
        entry(site, "twice", "waiting"),
        entry(site, "twice", "waiting"),
        entry(site, "going", "waiting"),
        entry(site, "going", "landing"),
        entry(docs, "twice", "waiting"),
      ]);

    await handle.migrate();

    const rows = await handle.db
      .select()
      .from(schema.mergeQueueEntries)
      .orderBy(asc(schema.mergeQueueEntries.position));
    expect(rows.map((row) => row.state)).toEqual([
      "landed",
      "waiting",
      "cancelled",
      "cancelled",
      "cancelled",
      "landing",
      "waiting",
    ]);
    expect(rows[2]?.finishedAt).toBeInstanceOf(Date);

    const add = async (row: ReturnType<typeof entry>) =>
      handle.db.insert(schema.mergeQueueEntries).values(row);
    await expect(add(entry(site, "twice", "waiting"))).rejects.toThrow();
    // What is over does not stand in the way of the next time.
    await add(entry(site, "twice", "landed"));
    await add(entry(docs, "going", "waiting"));
  }, 60_000);
});

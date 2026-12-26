import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Db, schema } from "@perch/db";
import { JSON_RPC_ERRORS, type RunnerLink, RunnerRpcError } from "@perch/events";
import { generateMasterKey } from "@perch/vault";
import type { Booted } from "../src/boot.ts";
import { type Leaver, shellsOwed } from "../src/repos/shells.ts";
import { insertMembership } from "../src/repos/workspaces.ts";
import { createRunner, removeRunner } from "../src/services/runners.ts";
import { removeMember } from "../src/services/workspaces.ts";
import { bootTestApp } from "../src/testing.ts";

/**
 * A runner that was away when somebody left still has their shells to end (ADR-0199). What is asked of
 * it when it is back is here, against a link that only writes down what it is told, and across a
 * restart of the api; terminal.test.ts does it to real shells on a real runner.
 */

const dir = mkdtempSync(join(tmpdir(), "perch-owed-"));
const overrides = {
  DATABASE_URL: `pglite://${join(dir, "db")}`,
  PERCH_MASTER_KEY: generateMasterKey(),
  PERCH_DATA_DIR: join(dir, "data"),
};

let booted: Booted;
let workspaceId = "";
let owner = "";
let bo: Leaver;
let runnerId = "";

const by = () => ({ actor: { type: "user" as const, id: owner }, meta: {} });
const db = (): Db => booted.db.db;

/** The way boot leaves an instance that has been set up before. */
const bootAgain = () => bootTestApp(overrides, { setup: false });

const leave = () => removeMember(db(), booted.bus, { ...bo, by: by() });
const joinAgain = () => insertMembership(db(), { ...bo, role: "member" });

/** A runner registering, as the control channel does it, and what it is asked from then on. */
async function registers(
  answer: (method: string) => Promise<unknown> = async () => ({ ended: 1 }),
  id = runnerId,
) {
  const asked: { method: string; user: string; workspace: string }[] = [];
  const runner: RunnerLink = {
    id,
    info: { name: "hosted", kind: "hosted", capabilities: {} } as unknown as RunnerLink["info"],
    call: async (method, params) => {
      asked.push({ method, user: params.user_id, workspace: params.workspace_id });
      return await answer(method);
    },
    onNotification: () => () => {},
    close: async () => {},
  };
  booted.runners.attach(runner, { workspaceId });
  await booted.bus.publish("runner.registered", { workspaceId, runnerId: id, kind: "hosted" });
  return asked;
}
const link = () => {
  const found = booted.runners.get(runnerId)?.link;
  if (!found) throw new Error("no runner");
  return found;
};
const once = async (check: () => Promise<boolean> | boolean) => {
  const until = Date.now() + 10_000;
  while (!(await check()) && Date.now() < until) await Bun.sleep(10);
  expect(await check()).toBe(true);
};
const owed = (id = runnerId) => shellsOwed(db(), id);
const settled = () => once(async () => (await owed()).length === 0);
const theirs = () => ({ method: "pty.end", user: bo.userId, workspace: bo.workspaceId });

beforeAll(async () => {
  booted = await bootTestApp(overrides);
  const [workspace] = await db().select().from(schema.workspaces);
  const [admin] = await db().select().from(schema.users);
  workspaceId = workspace?.id ?? "";
  owner = admin?.id ?? "";
  await db().insert(schema.authUser).values({ id: "bo", name: "Bo", email: "bo@owed.test" });
  const [user] = await db()
    .insert(schema.users)
    .values({ authUserId: "bo", email: "bo@owed.test", handle: "bo", name: "Bo" })
    .returning();
  bo = { workspaceId, userId: user?.id ?? "" };
}, 120_000);

afterAll(async () => {
  await booted.close();
  rmSync(dir, { recursive: true, force: true });
});

beforeEach(async () => {
  runnerId = (await createRunner(db(), { workspaceId, kind: "hosted", name: "hosted" })).id;
  await joinAgain();
});

describe("what a runner that was away still has to end", () => {
  test("it is asked when it registers, after a restart of the api too, and once", async () => {
    // Somebody else's own machine runs nothing for them, and is owed nothing.
    const own = await createRunner(db(), {
      workspaceId,
      kind: "local",
      name: "laptop",
      ownerUserId: owner,
    });
    await leave();
    expect(await owed()).toEqual([bo]);
    expect(await owed(own.id)).toEqual([]);

    await booted.close();
    booted = await bootAgain();
    const asked = await registers();
    await settled();
    expect(asked).toEqual([theirs()]);
    const again = await registers();
    await Bun.sleep(100);
    expect(again).toEqual([]);
  }, 120_000);

  test("one that is there is asked at once, and nothing stays written down", async () => {
    const asked = await registers();
    await leave();
    await settled();
    expect(asked).toEqual([theirs()]);
  });

  test("somebody who is a member again by then keeps what they have", async () => {
    await leave();
    await joinAgain();
    const asked = await registers();
    await settled();
    expect(asked).toEqual([]);
  });

  test("a call that fails, or that the api does not live to see answered, is made again", async () => {
    await leave();
    const failing = await registers(async () => {
      throw new RunnerRpcError(JSON_RPC_ERRORS.internal, "no such luck");
    });
    await once(() => failing.length === 1);
    expect(await owed()).toEqual([bo]);

    const cut = await registers(() => new Promise(() => {}));
    await once(() => cut.length === 1);
    await booted.close();
    booted = await bootAgain();
    expect(await owed()).toEqual([bo]);
    await registers();
    await settled();
  }, 120_000);

  test("a runner from before pty.end is asked again once it has been updated", async () => {
    const old = await registers(async (method) => {
      if (method === "pty.end") {
        throw new RunnerRpcError(JSON_RPC_ERRORS.methodNotFound, "unknown method pty.end");
      }
      return { closed: true };
    });
    await leave();
    await booted.shells.ended(link(), bo);
    expect(old).toEqual([theirs()]);
    expect(await owed()).toEqual([bo]);
    const updated = await registers();
    await settled();
    expect(updated).toEqual([theirs()]);
  });

  test("whoever comes back waits for the end of the shells they had", async () => {
    let answer: () => void = () => {};
    const asked = await registers(
      () =>
        new Promise((resolve) => {
          answer = () => resolve({ ended: 1 });
        }),
    );
    await leave();
    await joinAgain();
    let open = false;
    const opening = booted.shells.ended(link(), bo).then(() => {
      open = true;
    });
    await Bun.sleep(20);
    expect(open).toBe(false);
    answer();
    await opening;
    expect(asked).toEqual([theirs()]);
    // And nobody else does.
    await booted.shells.ended(link(), { workspaceId, userId: owner });
  });

  test("a runner that is removed is owed nothing any more", async () => {
    await leave();
    expect(await owed()).toEqual([bo]);
    await removeRunner(db(), booted.runners, runnerId);
    expect(await owed()).toEqual([]);
  });
});

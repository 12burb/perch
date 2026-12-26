import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { type Db, schema } from "@perch/db";
import { eq } from "drizzle-orm";
import { type Credential, CredentialWatch } from "../src/auth/credential.ts";
import type { Booted } from "../src/boot.ts";
import { silentLogger } from "../src/logging.ts";
import { bootTestApp } from "../src/testing.ts";

/**
 * The watch behind every open socket (ADR-0199). What it is told closes at once (ws.test.ts); this is
 * the rest: the look once a minute that finds what nobody told it, and what that look must not do.
 */

let booted: Booted;
let person = "";
let authUserId = "";

beforeAll(async () => {
  booted = await bootTestApp();
  const [user] = await booted.db.db.select().from(schema.users).limit(1);
  person = user?.id ?? "";
  authUserId = user?.authUserId ?? "";
}, 60_000);

afterAll(async () => {
  await booted.close();
});

const inAnHour = () => new Date(Date.now() + 3_600_000);

async function session(expiresAt = inAnHour()): Promise<Credential> {
  const id = crypto.randomUUID();
  await booted.db.db
    .insert(schema.authSession)
    .values({ id, token: `t-${id}`, userId: authUserId, expiresAt });
  return { kind: "session", id };
}

async function token(expiresAt: Date | null = null): Promise<Credential> {
  const [row] = await booted.db.db
    .insert(schema.apiTokens)
    .values({ userId: person, name: "t", tokenHash: crypto.randomUUID(), scopes: [], expiresAt })
    .returning();
  return { kind: "token", id: row?.id ?? "", expiresAt };
}

const watching = (everyMs: number, db: Db = booted.db.db) =>
  new CredentialWatch({ db, log: silentLogger() }, { everyMs });

describe("watching the credentials of open sockets", () => {
  test("a row that goes without a word is found by the next look, and only its sockets close", async () => {
    const watch = watching(20);
    const closed: string[] = [];
    const [gone, revoked, ranOut, kept] = [
      await session(),
      await token(),
      await session(),
      await token(inAnHour()),
    ];
    watch.hold(gone, () => closed.push("gone"));
    watch.hold(gone, () => closed.push("gone too"));
    watch.hold(revoked, () => closed.push("revoked"));
    watch.hold(ranOut, () => closed.push("ran out"));
    const still = watch.hold(kept, () => closed.push("kept"));
    await Bun.sleep(80);
    expect(closed).toEqual([]);

    await booted.db.db.delete(schema.authSession).where(eq(schema.authSession.id, gone.id));
    await booted.db.db.delete(schema.apiTokens).where(eq(schema.apiTokens.id, revoked.id));
    await booted.db.db
      .update(schema.authSession)
      .set({ expiresAt: new Date(Date.now() - 1) })
      .where(eq(schema.authSession.id, ranOut.id));
    const until = Date.now() + 5_000;
    while (closed.length < 4 && Date.now() < until) await Bun.sleep(10);
    await Bun.sleep(60);
    // Each is told once, however many looks go by afterwards.
    expect(closed.sort()).toEqual(["gone", "gone too", "ran out", "revoked"]);
    expect(await still.good()).toBe(true);
    await watch.stop();
  });

  test("a socket that has gone is not told, and a session kept in use past its first end is not over", async () => {
    const watch = watching(60_000);
    const closed: string[] = [];
    const [left, renewed] = [await session(), await session(new Date(Date.now() + 50))];
    watch.hold(left, () => closed.push("left")).release();
    watch.ended("session", left.id);
    const held = watch.hold(renewed, () => closed.push("renewed"));
    // better-auth moves a session's end along as it is used; the row is what says when that is.
    await booted.db.db
      .update(schema.authSession)
      .set({ expiresAt: inAnHour() })
      .where(eq(schema.authSession.id, renewed.id));
    await Bun.sleep(80);
    await watch.lookAtAll();
    expect(await held.good()).toBe(true);
    expect(closed).toEqual([]);
    await watch.stop();
  });

  test("many sessions ending at once are one look, and it finds the ones nobody named", async () => {
    let asked = 0;
    const counting = new Proxy(booted.db.db, {
      get(target, name, receiver) {
        if (name === "select") asked += 1;
        return Reflect.get(target, name, receiver);
      },
    });
    const watch = watching(60_000, counting);
    const closed: string[] = [];
    const [gone, kept] = [await session(), await session()];
    watch.hold(gone, () => closed.push("gone"));
    watch.hold(kept, () => closed.push("kept"));
    await booted.db.db.delete(schema.authSession).where(eq(schema.authSession.id, gone.id));
    for (let i = 0; i < 100; i += 1) watch.lookSoon();
    const until = Date.now() + 5_000;
    while (closed.length < 1 && Date.now() < until) await Bun.sleep(5);
    expect(closed).toEqual(["gone"]);
    expect(asked).toBe(1);
    // Once it has stopped, nothing more is asked of a database that is about to close.
    watch.lookSoon();
    await watch.stop();
    watch.lookSoon();
    await Bun.sleep(20);
    expect(asked).toBe(1);
  });

  test("a database that does not answer closes nobody's socket, and lets no op through", async () => {
    const down = new Proxy({} as Db, {
      get: () => () => {
        throw new Error("no database");
      },
    });
    const watch = watching(10, down);
    let closed = false;
    const held = watch.hold({ kind: "session", id: "s" }, () => {
      closed = true;
    });
    await Bun.sleep(60);
    expect(closed).toBe(false);
    await expect(held.good()).rejects.toThrow("no database");
    await watch.stop();
  });

  test("where nothing may be lost, a look that fails or says nothing is not a no", async () => {
    const watch = watching(60_000);
    let closed = 0;
    let asked = 0;
    const held = watch.hold(await session(), () => {
      closed += 1;
    });
    watch.alive = async () => {
      asked += 1;
      throw new Error("no database");
    };
    expect(await held.good(200)).toBe(true);
    expect(await held.good(200)).toBe(true);
    expect(asked).toBe(1);
    // An op that can be refused still hears that nobody could say.
    await expect(held.good()).rejects.toThrow("no database");

    let answer: (alive: boolean) => void = () => {};
    watch.alive = () =>
      new Promise((resolve) => {
        asked += 1;
        answer = resolve;
      });
    await Bun.sleep(220);
    const began = Date.now();
    expect(await held.good(200)).toBe(true);
    expect(Date.now() - began).toBeLessThan(1_000);
    // It is waited for once, not by every key.
    const next = Date.now();
    for (let i = 0; i < 20; i += 1) expect(await held.good(200)).toBe(true);
    expect(Date.now() - next).toBeLessThan(150);
    expect(asked).toBe(3);
    expect(closed).toBe(0);
    // The answer, when it does come, is the one that counts.
    answer(false);
    await Bun.sleep(5);
    expect(closed).toBe(1);
    expect(await held.good(200)).toBe(false);
    await watch.stop();
  });

  test("a look that is recent enough will do, where one per message would be too many", async () => {
    let asked = 0;
    const counting = new Proxy(booted.db.db, {
      get(target, name, receiver) {
        if (name === "select") asked += 1;
        return Reflect.get(target, name, receiver);
      },
    });
    const watch = watching(60_000, counting);
    const held = watch.hold(await session(), () => {});
    expect(await Promise.all([held.good(500), held.good(500), held.good(500)])).toEqual([
      true,
      true,
      true,
    ]);
    expect(await held.good(500)).toBe(true);
    expect(asked).toBe(1);
    await held.good();
    expect(asked).toBe(2);
    await watch.stop();
  });
});

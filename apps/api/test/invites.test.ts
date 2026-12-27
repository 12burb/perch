import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createBus } from "@perch/bus";
import { newId, schema } from "@perch/db";
import { createPostgresTestDb } from "@perch/db/testing";
import type { BusEvent } from "@perch/events";
import { and, eq, sql } from "drizzle-orm";
import type { Booted } from "../src/boot.ts";
import { insertBot } from "../src/repos/bots.ts";
import { findMembership, insertMembership } from "../src/repos/workspaces.ts";
import { acceptInvite, cancelInvite, createInvite } from "../src/services/invites.ts";
import { bootTestApp } from "../src/testing.ts";

/**
 * An invite lasts no longer than the reason for it (ADR-0199): joining spends every other invite
 * for that address, leaving ends the ones to and from the person who left, a pending one can be
 * seen and cancelled, and one never grants more than whoever sent it could grant today.
 */

let booted: Booted;
const BASE = "http://localhost:3000";
const events: BusEvent[] = [];

function cookiesFrom(res: Response): string {
  return res.headers
    .getSetCookie()
    .map((c) => c.split(";")[0] ?? "")
    .filter(Boolean)
    .join("; ");
}

type Answer<T> = { status: number; body: T };

async function call<T = unknown>(
  path: string,
  cookie: string,
  init: { method?: string; json?: unknown } = {},
): Promise<Answer<T>> {
  const res = await booted.app.request(`${BASE}${path}`, {
    method: init.method ?? "GET",
    headers: { cookie, "content-type": "application/json", origin: BASE },
    ...(init.json === undefined ? {} : { body: JSON.stringify(init.json) }),
  });
  return { status: res.status, body: (res.status === 204 ? null : await res.json()) as T };
}

type Person = { cookie: string; id: string; email: string };

async function signUp(name: string, email: string): Promise<Person> {
  const res = await booted.app.request(`${BASE}/api/auth/sign-up/email`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: BASE },
    body: JSON.stringify({ name, email, password: "correct horse battery staple" }),
  });
  expect(res.status).toBe(200);
  const cookie = cookiesFrom(res);
  return { cookie, id: (await call<{ id: string }>("/api/me", cookie)).body.id, email };
}

type Role = "owner" | "admin" | "member";
type Failed = { error: { code: string; details?: { reason?: string } } };

async function workspace(owner: Person, name: string): Promise<string> {
  return (
    await call<{ id: string }>("/api/workspaces", owner.cookie, { method: "POST", json: { name } })
  ).body.id;
}

/** Makes an invite and answers with the token in its link. */
async function invite(ws: string, by: Person, email: string, role: Role = "member") {
  const made = await call<{ id: string; accept_url: string }>(
    `/api/workspaces/${ws}/invites`,
    by.cookie,
    { method: "POST", json: { email, role } },
  );
  expect(made.status).toBe(201);
  return { id: made.body.id, token: made.body.accept_url.split("/invite/")[1] ?? "" };
}

const accept = (token: string, person: Person) =>
  call<{ role: Role } & Failed>(`/api/invites/${token}/accept`, person.cookie, { method: "POST" });

const remove = (ws: string, by: Person, person: Person) =>
  call(`/api/workspaces/${ws}/members/${person.id}`, by.cookie, { method: "DELETE" });

type Pending = {
  id: string;
  email: string;
  role: Role;
  expires_at: string;
  created_at: string;
  invited_by: { user_id: string; name: string } | null;
};
const pending = (ws: string, by: Person) =>
  call<{ invites: Pending[] }>(`/api/workspaces/${ws}/invites`, by.cookie);

beforeAll(async () => {
  booted = await bootTestApp();
  booted.bus.subscribe("*", (event) => {
    if (event.type.startsWith("invite.")) events.push(event);
  });
}, 60_000);

afterAll(async () => {
  await booted.close();
});

describe("what an invite is good for (ADR-0199)", () => {
  test("joining spends the other invites for that address, so none is left to come back with", async () => {
    const ada = await signUp("Ada", "ada-invites@example.test");
    const bo = await signUp("Bo", "bo-invites@example.test");
    const ws = await workspace(ada, "Two links");
    const first = await invite(ws, ada, "Bo-Invites@example.test", "admin");
    const second = await invite(ws, ada, bo.email, "member");
    // The same address in another workspace is another matter.
    const elsewhere = await workspace(ada, "Another place");
    const other = await invite(elsewhere, ada, bo.email);

    expect((await accept(second.token, bo)).status).toBe(200);
    expect((await accept(first.token, bo)).status).toBe(404);
    expect((await call(`/api/invites/${first.token}`, bo.cookie)).status).toBe(404);

    expect((await remove(ws, ada, bo)).status).toBe(204);
    expect((await accept(first.token, bo)).status).toBe(404);
    expect((await accept(second.token, bo)).status).toBe(409);
    expect((await call(`/api/workspaces/${ws}`, bo.cookie)).status).toBe(404);
    expect((await accept(other.token, bo)).status).toBe(200);
  });

  test("removing somebody ends the invites to them and the ones they sent", async () => {
    const ada = await signUp("Ada", "ada-ends@example.test");
    const bo = await signUp("Bo", "bo-ends@example.test");
    const spare = await signUp("Bo again", "bo-spare@example.test");
    const cy = await signUp("Cy", "cy-ends@example.test");
    const ws = await workspace(ada, "Ends here");
    expect((await accept((await invite(ws, ada, bo.email, "admin")).token, bo)).status).toBe(200);
    // Bo, still an admin, leaves himself a way back under an address of his own.
    const back = await invite(ws, bo, spare.email, "admin");
    const kept = await invite(ws, ada, cy.email, "member");
    // One to his own address that was written past the check for members (a race, an old row).
    await booted.db.db.insert(schema.invites).values({
      workspaceId: ws,
      email: bo.email,
      role: "admin",
      tokenHash: new Bun.CryptoHasher("sha256").update("inv_left-behind").digest("hex"),
      expiresAt: new Date(Date.now() + 60_000),
    });

    expect((await remove(ws, ada, bo)).status).toBe(204);
    expect((await accept(back.token, spare)).status).toBe(404);
    expect((await accept("inv_left-behind", bo)).status).toBe(404);
    expect((await pending(ws, ada)).body.invites.map((one) => one.email)).toEqual([cy.email]);
    expect((await accept(kept.token, cy)).status).toBe(200);
  });

  test("an invite for somebody who is already a member is a conflict", async () => {
    const ada = await signUp("Ada", "ada-again@example.test");
    const bo = await signUp("Bo", "bo-again@example.test");
    const ws = await workspace(ada, "Already here");
    expect((await accept((await invite(ws, ada, bo.email)).token, bo)).status).toBe(200);
    for (const email of [bo.email, " BO-again@example.test", ada.email]) {
      const again = await call<Failed>(`/api/workspaces/${ws}/invites`, ada.cookie, {
        method: "POST",
        json: { email: email.trim(), role: "admin" },
      });
      expect(again.status).toBe(409);
      expect(again.body.error.details?.reason).toBe("already_member");
    }
  });

  test("an invite accepted by somebody who is a member by then changes nothing, and says so", async () => {
    const ada = await signUp("Ada", "ada-role@example.test");
    const bo = await signUp("Bo", "bo-role@example.test");
    const ws = await workspace(ada, "Roles");
    const { token } = await invite(ws, ada, bo.email, "admin");
    await insertMembership(booted.db.db, { workspaceId: ws, userId: bo.id, role: "member" });
    const accepted = await accept(token, bo);
    expect(accepted.status).toBe(200);
    expect(accepted.body).toMatchObject({ role: "member" });
    const seen = await call<{ role: string }>(`/api/workspaces/${ws}`, bo.cookie);
    expect(seen.body.role).toBe("member");
  });

  test("a bot has the name of somebody who is joining: a newcomer gets the next one, and anybody else is asked", async () => {
    const ada = await signUp("Ada", "ada-names@example.test");
    const ws = await workspace(ada, "Names");
    const bot = (handle: string) =>
      insertBot(booted.db.db, { workspaceId: ws, ownerId: ada.id, handle, name: handle });
    const newcomer = await signUp("Robo", "robo@example.test");
    const known = await signUp("Helper", "helper@example.test");
    await workspace(known, "Elsewhere");
    await bot("robo");
    await bot("helper");
    const handleOf = async (person: Person) =>
      (await call<{ handle: string }>("/api/me", person.cookie)).body.handle;

    expect((await accept((await invite(ws, ada, newcomer.email)).token, newcomer)).status).toBe(
      200,
    );
    expect(await handleOf(newcomer)).toBe("robo-2");
    // Nobody had asked for that one, so the log says when it became theirs.
    const [renamed] = await booted.db.db
      .select()
      .from(schema.auditLog)
      .where(
        and(eq(schema.auditLog.action, "user.updated"), eq(schema.auditLog.targetId, newcomer.id)),
      );
    expect(renamed).toMatchObject({ actorId: newcomer.id, details: { changes: ["handle"] } });

    const { token } = await invite(ws, ada, known.email);
    const refused = await accept(token, known);
    expect(refused.status).toBe(409);
    expect(refused.body).toMatchObject({ error: { details: { reason: "handle" } } });
    // The invite is still good once they have another name.
    const patch = (handle: string) =>
      call<Failed>("/api/me", known.cookie, { method: "PATCH", json: { handle } });
    expect((await patch("handy")).status).toBe(200);
    expect((await accept(token, known)).status).toBe(200);
    // And from the inside, a bot's name is not theirs to take.
    expect((await patch("helper")).status).toBe(409);
    expect((await patch("helper")).body.error.code).toBe("conflict");
  });

  test("a pending invite can be seen and cancelled by who may invite, and its link is never shown again", async () => {
    const ada = await signUp("Ada", "ada-list@example.test");
    const bo = await signUp("Bo", "bo-list@example.test");
    const cy = await signUp("Cy", "cy-list@example.test");
    const ws = await workspace(ada, "Listed");
    expect((await accept((await invite(ws, ada, bo.email)).token, bo)).status).toBe(200);
    const made = await invite(ws, ada, cy.email, "admin");
    const typo = await invite(ws, ada, "wrong@example.test");
    // One that ran out is not pending any more.
    await booted.db.db
      .update(schema.invites)
      .set({ expiresAt: new Date(Date.now() - 1_000) })
      .where(eq(schema.invites.id, typo.id));

    const listed = await pending(ws, ada);
    expect(listed.status).toBe(200);
    expect(listed.body.invites).toHaveLength(1);
    expect(listed.body.invites[0]).toMatchObject({
      id: made.id,
      email: cy.email,
      role: "admin",
      invited_by: { user_id: ada.id, name: "Ada" },
    });
    expect(Object.keys(listed.body.invites[0] ?? {}).sort()).toEqual([
      "created_at",
      "email",
      "expires_at",
      "id",
      "invited_by",
      "role",
    ]);
    expect(JSON.stringify(listed.body)).not.toContain(made.token);

    // A member may neither look nor cancel; a stranger is told there is no such workspace.
    const path = `/api/workspaces/${ws}/invites/${made.id}`;
    expect((await pending(ws, bo)).status).toBe(403);
    expect((await call(path, bo.cookie, { method: "DELETE" })).status).toBe(403);
    expect((await pending(ws, cy)).status).toBe(404);
    expect((await call(path, cy.cookie, { method: "DELETE" })).status).toBe(404);
    // Nor does an invite answer to another workspace's address.
    const elsewhere = await workspace(cy, "Cy's own");
    expect(
      (
        await call(`/api/workspaces/${elsewhere}/invites/${made.id}`, cy.cookie, {
          method: "DELETE",
        })
      ).status,
    ).toBe(404);

    events.length = 0;
    expect((await call(path, ada.cookie, { method: "DELETE" })).status).toBe(204);
    expect((await call(path, ada.cookie, { method: "DELETE" })).status).toBe(404);
    expect((await accept(made.token, cy)).status).toBe(404);
    expect((await pending(ws, ada)).body.invites).toEqual([]);
    // It is on the record, by id: the address is for the people who may see the list.
    expect(events.map((event) => event.type)).toEqual(["invite.cancelled"]);
    expect(events[0]?.payload).toEqual({ workspaceId: ws, inviteId: made.id });
  });

  test("cancelling takes its turn with whoever is accepting: it holds the workspace first", async () => {
    const ada = await signUp("Ada", "ada-turns@example.test");
    const ws = await workspace(ada, "Turns");
    const made = await invite(ws, ada, "cy-turns@example.test", "admin");
    // PGlite has one connection, so nobody waits here. What a transaction locked last is still
    // written on the row. A bus of its own: the audit log's rows point at the workspace too.
    const lockedBy = async () => {
      const [row] = await booted.db.db
        .select({ xmax: sql<string>`${schema.workspaces}.xmax::text` })
        .from(schema.workspaces)
        .where(eq(schema.workspaces.id, ws));
      return row?.xmax;
    };
    const before = await lockedBy();
    const by = { actor: { type: "user" as const, id: ada.id }, meta: {} };
    await cancelInvite(booted.db.db, createBus(), { workspaceId: ws, inviteId: made.id, by });
    expect(await lockedBy()).not.toBe(before);
  });

  test("an invite that goes while it is being accepted lets nobody in", async () => {
    const ada = await signUp("Ada", "ada-gone@example.test");
    const cy = await signUp("Cy", "cy-gone@example.test");
    const ws = await workspace(ada, "Gone");
    const made = await invite(ws, ada, cy.email, "admin");
    // Between the invite being read and being marked as used, however it came to be deleted.
    await booted.db.db.execute(sql`
      create function invite_goes() returns trigger language plpgsql as $$
      begin delete from invites where workspace_id = new.workspace_id; return new; end $$`);
    await booted.db.db.execute(sql`
      create trigger invite_goes after insert on memberships
      for each row execute function invite_goes()`);
    try {
      expect((await accept(made.token, cy)).status).toBe(404);
    } finally {
      await booted.db.db.execute(sql`drop function invite_goes cascade`);
    }
    expect((await call(`/api/workspaces/${ws}`, cy.cookie)).status).toBe(404);
    // Nothing of that attempt was kept: the invite is there, and is as good as it was.
    expect((await accept(made.token, cy)).body.role).toBe("admin");
  });

  test("an invite grants no more than whoever sent it could grant now", async () => {
    const ada = await signUp("Ada", "ada-demote@example.test");
    const bo = await signUp("Bo", "bo-demote@example.test");
    const cy = await signUp("Cy", "cy-demote@example.test");
    const di = await signUp("Di", "di-demote@example.test");
    const ed = await signUp("Ed", "ed-demote@example.test");
    const ws = await workspace(ada, "Demoted");
    expect((await accept((await invite(ws, ada, bo.email, "owner")).token, bo)).status).toBe(200);
    const asOwner = await invite(ws, bo, cy.email, "owner");
    const asAdmin = await invite(ws, bo, di.email, "admin");
    const setRole = (role: Role) =>
      call(`/api/workspaces/${ws}/members/${bo.id}`, ada.cookie, {
        method: "PATCH",
        json: { role },
      });

    // An admin cannot make an owner, so that one goes; the other he could still send.
    expect((await setRole("admin")).status).toBe(200);
    expect((await accept(asOwner.token, cy)).status).toBe(404);
    expect((await pending(ws, ada)).body.invites.map((one) => one.id)).toEqual([asAdmin.id]);
    expect((await accept(asAdmin.token, di)).body.role).toBe("admin");

    // A member cannot invite at all.
    const last = await invite(ws, bo, ed.email, "member");
    expect((await setRole("member")).status).toBe(200);
    expect((await accept(last.token, ed)).status).toBe(404);

    // And if a row is still there whatever happened to its sender, it is looked at on use.
    const [stale] = await booted.db.db
      .insert(schema.invites)
      .values({
        workspaceId: ws,
        email: ed.email,
        role: "admin",
        tokenHash: new Bun.CryptoHasher("sha256").update("inv_stale-sender").digest("hex"),
        expiresAt: new Date(Date.now() + 60_000),
        invitedBy: bo.id,
      })
      .returning();
    expect(stale).toBeDefined();
    const refused = await accept("inv_stale-sender", ed);
    expect(refused.status).toBe(409);
    expect(refused.body.error.details?.reason).toBe("inviter");
    expect((await call(`/api/workspaces/${ws}`, ed.cookie)).status).toBe(404);
  });
});

/** Two people at once takes two connections: Postgres, where PERCH_TEST_DATABASE_URL names one. */
describe("an invite cancelled as it is being accepted", () => {
  test.skipIf(!process.env.PERCH_TEST_DATABASE_URL)(
    "either the link was stopped or the person is in, never both",
    async () => {
      const handle = await createPostgresTestDb();
      if (!handle) throw new Error("no Postgres to test on");
      const { db } = handle;
      const bus = createBus();
      const person = async (name: string) => {
        const email = `${name}@race.test`;
        await db.insert(schema.authUser).values({ id: name, name, email });
        const [user] = await db
          .insert(schema.users)
          .values({ id: newId(), authUserId: name, email, handle: name, name })
          .returning();
        if (!user) throw new Error("no user");
        return { user, by: { actor: { type: "user" as const, id: user.id }, meta: {} } };
      };
      try {
        const ada = await person("ada");
        const workspaceId = newId();
        await db.insert(schema.workspaces).values({ id: workspaceId, name: "Race", slug: "race" });
        await db
          .insert(schema.memberships)
          .values({ workspaceId, userId: ada.user.id, role: "owner" });
        const both: string[] = [];
        for (let i = 0; i < 60; i += 1) {
          const cy = await person(`cy${i}`);
          const { invite, token } = await createInvite(db, bus, {
            workspaceId,
            email: cy.user.email,
            role: "admin",
            inviter: { id: ada.user.id, role: "owner" },
            publicUrl: BASE,
            by: ada.by,
          });
          const [accepted, cancelled] = await Promise.allSettled([
            acceptInvite(db, bus, { token, user: cy.user, by: cy.by }),
            Bun.sleep(i % 6).then(() =>
              cancelInvite(db, bus, { workspaceId, inviteId: invite.id, by: ada.by }),
            ),
          ]);
          const member = await findMembership(db, workspaceId, cy.user.id);
          expect(member !== null).toBe(accepted.status === "fulfilled");
          if (member && cancelled.status === "fulfilled") both.push(cy.user.handle);
        }
        expect(both).toEqual([]);
      } finally {
        await handle.close();
      }
    },
    60_000,
  );
});

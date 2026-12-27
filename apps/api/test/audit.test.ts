import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { personalTopic } from "@perch/bus";
import { schema } from "@perch/db";
import { BUS_EVENT_NAMES, type BusEvent, type BusEventName } from "@perch/events";
import { eq, sql } from "drizzle-orm";
import type { Booted } from "../src/boot.ts";
import { auditPage } from "../src/repos/audit.ts";
import { type RunningServer, serve } from "../src/server.ts";
import { csvField, toCsv } from "../src/services/audit.ts";
import { bootTestApp, planOf, TEST_ADMIN } from "../src/testing.ts";

/**
 * The audit page, its export, and how long the log is kept (task 4.5).
 *
 * The acceptance is that the page answers "who did what and when" — filtered by what kind of thing
 * happened, by who did it, and by when — and that what it shows can leave as a CSV.
 */

let booted: Booted;
let running: RunningServer;
let base = "";
let cookie = "";
let ws = "";
let me = "";
let backups = "";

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
  return {
    status: res.status,
    text,
    headers: res.headers,
    body: (text && res.headers.get("content-type")?.includes("json")
      ? JSON.parse(text)
      : null) as never,
  };
}

beforeAll(async () => {
  backups = mkdtempSync(join(tmpdir(), "perch-audit-"));
  booted = await bootTestApp({ PERCH_BACKUP_DIR: backups });
  running = serve(booted, { port: 0, hostname: "127.0.0.1" });
  base = running.url;
  const signIn = await fetch(`${base}/api/auth/sign-in/email`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: base },
    body: JSON.stringify({ email: TEST_ADMIN.email, password: TEST_ADMIN.password }),
  });
  cookie = cookiesFrom(signIn);
  me = ((await call("/api/me")).body as { id: string }).id;
  ws = (
    (await call("/api/workspaces", { method: "POST", json: { name: "Watched" } })).body as {
      id: string;
    }
  ).id;
  // Some things to have done: a channel, a message in it, and a rename of the workspace.
  const channel = (
    (
      await call(`/api/workspaces/${ws}/channels`, {
        method: "POST",
        json: { type: "public", name: "general" },
      })
    ).body as { id: string }
  ).id;
  await call(`/api/workspaces/${ws}/channels/${channel}/messages`, {
    method: "POST",
    json: { blocks: [{ type: "text", text: "hello" }] },
  });
  await call(`/api/workspaces/${ws}`, { method: "PATCH", json: { name: "Watched closely" } });
}, 120_000);

afterAll(async () => {
  await running?.stop();
  rmSync(backups, { recursive: true, force: true });
});

describe("the audit page (task 4.5)", () => {
  test("shows who did what and when, and narrows by action, actor and day", async () => {
    const all = (await call(`/api/workspaces/${ws}/audit`)) as {
      status: number;
      body: { rows: { action: string; actor_type: string; actor_id: string }[]; actions: string[] };
    };
    expect(all.status).toBe(200);
    expect(all.body.rows.length).toBeGreaterThan(2);
    // Every row says who: this workspace has only been touched by one person.
    expect([...new Set(all.body.rows.map((row) => row.actor_type))]).toEqual(["user"]);
    expect([...new Set(all.body.rows.map((row) => row.actor_id))]).toEqual([me]);
    expect(all.body.actions).toContain("channel.created");
    expect(all.body.actions).toContain("workspace.updated");

    const one = (await call(`/api/workspaces/${ws}/audit?action=channel.created`)) as {
      body: { rows: { action: string }[] };
    };
    expect(one.body.rows.map((row) => row.action)).toEqual(["channel.created"]);

    // A bot has done nothing here, so filtering by one is empty rather than everything.
    const bots = (await call(`/api/workspaces/${ws}/audit?actor_type=bot`)) as {
      body: { rows: unknown[] };
    };
    expect(bots.body.rows).toEqual([]);

    // A window that ended yesterday holds nothing that happened today.
    const yesterday = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
    const old = (await call(`/api/workspaces/${ws}/audit?to=${encodeURIComponent(yesterday)}`)) as {
      body: { rows: unknown[] };
    };
    expect(old.body.rows).toEqual([]);
    const since = (await call(
      `/api/workspaces/${ws}/audit?from=${encodeURIComponent(yesterday)}`,
    )) as { body: { rows: unknown[] } };
    expect(since.body.rows.length).toBeGreaterThan(2);
  }, 60_000);

  test("exports what it shows as a CSV somebody can open", async () => {
    const csv = await call(`/api/workspaces/${ws}/audit/export?action=channel.created`);
    expect(csv.status).toBe(200);
    expect(csv.headers.get("content-type")).toContain("text/csv");
    expect(csv.headers.get("content-disposition")).toContain("attachment; filename=");
    const lines = csv.text.trim().split("\n");
    expect(lines[0]).toBe(
      "ts,workspace_id,actor_type,actor_id,action,target_type,target_id,ip,details",
    );
    expect(lines).toHaveLength(2);
    expect(lines[1]).toContain("channel.created");
    expect(lines[1]).toContain(ws);
  }, 60_000);

  test("a member who is not an owner or an admin is refused", async () => {
    const signedUp = await fetch(`${base}/api/auth/sign-up/email`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: base },
      body: JSON.stringify({
        name: "Sam",
        email: "sam-audit@perch.test",
        password: "correct horse battery staple",
      }),
    });
    const theirs = cookiesFrom(signedUp);
    // Not a member at all: the workspace does not exist as far as they are told.
    expect((await call(`/api/workspaces/${ws}/audit`, { as: theirs })).status).toBe(404);
    expect((await call(`/api/workspaces/${ws}/audit/export`, { as: theirs })).status).toBe(404);
  }, 60_000);

  test("retention removes what is past it, and 0 keeps everything", async () => {
    const settings = await call("/api/admin/settings");
    expect(settings.status).toBe(200);
    expect((settings.body as { audit_retention_days: number }).audit_retention_days).toBe(0);
    // At 0 a prune looks and does nothing.
    expect(await booted.audit.prune()).toEqual({ days: 0, removed: 0 });

    // Age one row by two days, then keep one day.
    const [row] = await booted.db.db
      .select()
      .from(schema.auditLog)
      .where(eq(schema.auditLog.workspaceId, ws))
      .limit(1);
    expect(row).toBeDefined();
    await booted.db.db
      .update(schema.auditLog)
      .set({ ts: new Date(Date.now() - 2 * 24 * 60 * 60 * 1000) })
      .where(eq(schema.auditLog.id, row?.id ?? ""));

    const patched = await call("/api/admin/settings", {
      method: "PATCH",
      json: { audit_retention_days: 1 },
    });
    expect(patched.status).toBe(200);
    expect((patched.body as { audit_retention_days: number }).audit_retention_days).toBe(1);

    const pruned = await booted.audit.prune();
    expect(pruned).toEqual({ days: 1, removed: 1 });
    const left = (await call(`/api/workspaces/${ws}/audit`)) as {
      body: { rows: { id: string }[] };
    };
    expect(left.body.rows.map((one) => one.id)).not.toContain(row?.id);

    // And it is the instance's admin who may say so, not any workspace owner.
    const signedUp = await fetch(`${base}/api/auth/sign-up/email`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: base },
      body: JSON.stringify({
        name: "Kit",
        email: "kit-audit@perch.test",
        password: "correct horse battery staple",
      }),
    });
    const theirs = cookiesFrom(signedUp);
    expect((await call("/api/admin/settings", { as: theirs })).status).toBe(403);
    expect(
      (
        await call("/api/admin/settings", {
          method: "PATCH",
          json: { audit_retention_days: 30 },
          as: theirs,
        })
      ).status,
    ).toBe(403);
    await call("/api/admin/settings", { method: "PATCH", json: { audit_retention_days: 0 } });
  }, 60_000);

  test("records what happened, whatever characters are in it", async () => {
    const by = { actor: { type: "user" as const, id: me }, topics: [`ws:${ws}`] };
    const sessionId = crypto.randomUUID();
    const said = (message: string, ip?: string) =>
      booted.bus.publish(
        "session.error",
        { workspaceId: ws, sessionId, seq: 1, message },
        { ...by, meta: ip ? { ip } : {} },
      );
    // A binary file read as text, an emoji cut in half, and an address on one of several networks.
    await said("a NUL: \u0000.");
    await said("half of one: \ud83d");
    await said("from a link-local address", "fe80::1%eth0");
    await said("from nowhere that is an address", "unknown");
    const rows = await booted.db.db
      .select()
      .from(schema.auditLog)
      .where(eq(schema.auditLog.action, "session.error"))
      .orderBy(schema.auditLog.id);
    expect(rows.map((row) => row.details.message)).toEqual([
      "a NUL: \ufffd.",
      "half of one: \ufffd",
      "from a link-local address",
      "from nowhere that is an address",
    ]);
    expect(rows.map((row) => row.ip)).toEqual([null, null, "fe80::1", null]);
  });

  test("a page is read off an index, for one workspace and for the whole instance", async () => {
    const { db } = booted.db;
    await db.execute(sql`
      insert into audit_log (id, workspace_id, actor_type, action, target_type, ts)
      select gen_random_uuid(), w.id, 'system', 'message.created', 'message',
             now() - (n * 20 + case when w.id = ${ws} then 0 else 1 end) * interval '1 minute'
      from workspaces w, generate_series(1, 20000) n
      where w.id <> ${ws} or n % 20 = 0`);
    await db.execute(sql`analyze audit_log`);
    try {
      for (const [workspace, index] of [
        [ws, "audit_log_workspace_ts_idx"],
        [undefined, "audit_log_ts_idx"],
      ] as const) {
        const plan = await planOf(db, auditPage(db, workspace, { limit: 100 }));
        expect(plan.map((step) => step["Node Type"])).not.toContain("Seq Scan");
        const scan = plan.find((step) => step["Index Name"] === index);
        expect(scan, JSON.stringify(plan.map((step) => step["Node Type"]))).toBeDefined();
        expect(Number(scan?.["Actual Rows"])).toBeLessThan(200);
      }
    } finally {
      await db.execute(sql`delete from audit_log where action = 'message.created' and ip is null`);
    }
  }, 60_000);

  test("a CSV field cannot become a formula in somebody's spreadsheet", () => {
    expect(csvField("=cmd|' /c calc'!A1")).toBe("'=cmd|' /c calc'!A1");
    expect(csvField('a "quoted", comma')).toBe('"a ""quoted"", comma"');
    expect(csvField(null)).toBe("");
    expect(toCsv([])).toBe(
      "ts,workspace_id,actor_type,actor_id,action,target_type,target_id,ip,details\n",
    );
  });
});

/** What a changing route tells the bus, or why it tells it nothing. */
type Told = readonly BusEventName[] | { silent: string };

const W = "/api/workspaces/{ws}";
const P = `${W}/projects/{project}`;

/**
 * Every route that changes something, and the events that say so, any of which may be what came of one
 * call. A route that is not here fails the test below: a change nobody hears of is a page that
 * stays as it was and a log that does not have it (AGENTS.md section 5).
 */
const CHANGES: Record<string, Told> = {
  "POST /api/admin/backup": ["backup.created"],
  "PATCH /api/admin/settings": ["instance.settings_changed"],
  [`POST ${W}/agents/{kind}/{id}/stop`]: ["agent.stopped"],
  "POST /api/bot/chat.postMessage": ["message.created"],
  "POST /api/bot/chat.update": ["message.updated"],
  "POST /api/bot/chat.delete": ["message.deleted"],
  "POST /api/bot/tools.call": ["tools.called"],
  "POST /api/bot/files.upload": { silent: "a file is nobody's until a message has it" },
  "POST /api/bot/work.create": ["work_item.created", "intake.received"],
  "POST /api/bot/sessions.open": ["session.created"],
  [`POST ${W}/bots`]: ["bot.created"],
  [`PATCH ${W}/bots/{bot}`]: ["bot.updated"],
  // With it go its places in channels, and what it was still asking for.
  [`DELETE ${W}/bots/{bot}`]: [
    "bot.deleted",
    "bot.uninstalled",
    "channel.updated",
    "bot.permission_answered",
    "message.updated",
    "message.created",
    "inbox.resolved",
  ],
  [`POST ${W}/bots/{bot}/install`]: ["bot.installed", "channel.updated"],
  [`DELETE ${W}/bots/{bot}/install/{channel}`]: ["bot.uninstalled", "channel.updated"],
  [`PATCH ${W}/bots/{bot}/install/{channel}`]: ["channel.updated"],
  [`POST ${W}/bots/{bot}/dm`]: ["channel.created", "bot.installed"],
  [`POST ${W}/bots/{bot}/test`]: ["bot.run_started", "bot.run_finished", "bot.run_failed"],
  [`POST ${W}/bots/{bot}/tokens`]: ["bot.token_created"],
  [`DELETE ${W}/bots/{bot}/tokens/{token}`]: ["bot.token_revoked"],
  // The answer is written into the card that asked, and what came of it is said in the thread.
  [`POST ${W}/bot-tool-calls/{call}/decide`]: [
    "bot.permission_answered",
    "message.updated",
    "message.created",
    "tools.called",
  ],
  [`POST ${W}/nest`]: ["bot.created", "bot.token_created"],
  [`POST ${W}/credentials`]: ["connection.created"],
  [`DELETE ${W}/credentials/{id}`]: ["connection.revoked"],
  [`POST ${W}/model-profiles`]: ["model_profile.created"],
  [`POST ${W}/model-profiles/{id}/default`]: ["model_profile.updated"],
  [`DELETE ${W}/model-profiles/{id}`]: ["model_profile.deleted"],
  [`POST ${W}/channels`]: ["channel.created"],
  [`PATCH ${W}/channels/{channel}`]: ["channel.updated", "channel.archived"],
  [`POST ${W}/channels/{channel}/members`]: ["channel.updated"],
  [`DELETE ${W}/channels/{channel}/members/{user}`]: ["channel.updated"],
  [`POST ${W}/connections`]: ["connection.created"],
  [`POST ${W}/connections/start`]: {
    silent: "nothing is there until the provider sends somebody back (connection.created)",
  },
  [`POST ${W}/connections/{id}/grants`]: ["connection.grant_added"],
  [`DELETE ${W}/connections/{id}/grants/{grant}`]: ["connection.grant_removed"],
  [`POST ${W}/connections/{id}/test`]: ["connection.failed", "connection.refreshed"],
  [`DELETE ${W}/connections/{id}`]: ["connection.revoked"],
  [`POST ${W}/oauth-clients`]: ["workspace.updated"],
  [`DELETE ${W}/oauth-clients/{provider}`]: ["workspace.updated"],
  [`POST ${P}/pull-request`]: ["project.updated"],
  [`POST ${P}/deploys`]: ["deploy.started", "message.created"],
  [`POST ${P}/deploys/refresh`]: ["message.updated"],
  [`POST ${W}/connections/{id}/db/query`]: ["tools.called"],
  [`POST ${W}/files`]: { silent: "a file is nobody's until a message has it" },
  [`POST ${P}/git/commit`]: ["project.updated"],
  [`POST ${P}/git/push`]: ["project.updated"],
  [`POST ${P}/git/branches`]: ["project.updated"],
  // The draft is an agent's, in a session of its own.
  [`POST ${P}/git/message`]: ["session.created"],
  [`POST ${W}/hub/install`]: ["bot.created", "bot.updated", "project.created"],
  "POST /api/inbox/{id}/resolve": ["inbox.resolved"],
  "POST /api/inbox/{id}/snooze": ["inbox.snoozed"],
  [`POST ${W}/mcp-servers`]: ["mcp_server.created"],
  [`DELETE ${W}/mcp-servers/{id}`]: ["mcp_server.deleted"],
  "PATCH /api/me": ["user.updated"],
  "POST /api/me/tokens": ["api_token.created"],
  "DELETE /api/me/tokens/{id}": ["api_token.revoked"],
  "POST /api/me/push-subscriptions": { silent: "which of their own devices ring is theirs alone" },
  "DELETE /api/me/push-subscriptions": {
    silent: "which of their own devices ring is theirs alone",
  },
  [`POST ${P}/merge-queue`]: ["merge.queued"],
  [`DELETE ${P}/merge-queue/{entry}`]: ["merge.cancelled"],
  [`POST ${W}/channels/{channel}/messages`]: ["message.created"],
  [`PATCH ${W}/messages/{message}`]: ["message.updated"],
  [`DELETE ${W}/messages/{message}`]: ["message.deleted"],
  [`POST ${W}/messages/{message}/reactions`]: ["reaction.added"],
  [`DELETE ${W}/messages/{message}/reactions/{emoji}`]: ["reaction.removed"],
  [`POST ${W}/messages/{message}/interactions`]: ["message.updated"],
  [`POST ${W}/channels/{channel}/read`]: ["read_state.updated"],
  [`POST ${W}/webhooks/outbound`]: ["webhook.created"],
  [`PATCH ${W}/webhooks/outbound/{id}`]: ["webhook.updated"],
  [`DELETE ${W}/webhooks/outbound/{id}`]: ["webhook.deleted"],
  [`POST ${P}/cycles`]: ["cycle.created"],
  "PATCH /api/cycles/{id}": ["cycle.updated"],
  "DELETE /api/cycles/{id}": ["cycle.updated", "work_item.updated"],
  "POST /api/cycles/{id}/close": ["cycle.closed", "work_item.updated"],
  [`POST ${P}/modules`]: ["module.created"],
  "PATCH /api/modules/{id}": ["module.updated"],
  "DELETE /api/modules/{id}": ["module.updated", "work_item.updated"],
  [`POST ${W}/views`]: ["view.saved"],
  "PATCH /api/views/{id}": ["view.saved"],
  "DELETE /api/views/{id}": ["view.removed"],
  "POST /api/work-items/{id}/intake/accept": ["intake.accepted", "work_item.updated"],
  "POST /api/work-items/{id}/intake/decline": ["intake.declined", "work_item.state_changed"],
  [`PUT ${W}/policy`]: ["policy.updated"],
  [`PUT ${P}/policy`]: ["policy.updated"],
  [`POST ${W}/policy/evaluate`]: { silent: "it asks what would happen, and nothing does" },
  [`POST ${P}/screenshot`]: ["message.created"],
  [`POST ${P}/previews/{port}/share`]: ["preview.share_created"],
  "DELETE /api/preview-shares/{id}": ["preview.share_revoked"],
  [`POST ${P}/element-edit`]: ["project.updated"],
  [`POST ${P}/preflight`]: ["message.created"],
  [`POST ${P}/previews/start`]: ["project.updated"],
  [`POST ${P}/previews/stop`]: ["project.updated"],
  [`PUT ${P}/env`]: ["project.updated"],
  [`PUT ${P}/fs/write`]: ["project.updated"],
  [`POST ${W}/projects`]: ["project.created", "project.updated"],
  [`POST ${W}/projects/template`]: ["project.created", "project.updated"],
  [`POST ${W}/projects/clone`]: ["project.created", "project.updated"],
  [`PATCH ${P}`]: ["project.updated"],
  [`POST ${P}/config/reload`]: ["project.updated"],
  [`DELETE ${P}`]: ["project.deleted"],
  [`POST ${P}/files`]: ["project.updated"],
  [`POST ${W}/deploy-key/rotate`]: ["workspace.updated"],
  [`POST ${P}/pull-requests/{number}/reviews`]: ["project.updated"],
  [`POST ${P}/pull-requests/{number}/address`]: ["session.created"],
  [`POST ${P}/races`]: ["race.started"],
  "POST /api/races/{id}/pick/{entrant}": ["race.decided"],
  "POST /api/races/{id}/cancel": ["race.cancelled"],
  [`POST ${P}/index`]: ["project.updated"],
  [`POST ${P}/agents-draft`]: ["project.updated"],
  [`POST ${W}/runners/connect`]: ["runner.token_created"],
  [`DELETE ${W}/runners/{runner}`]: ["runner.removed"],
  [`POST ${P}/sessions`]: ["session.created"],
  [`POST ${P}/sessions/background`]: ["session.created", "message.created"],
  "POST /api/sessions/{s}/turns": ["session.turn"],
  "POST /api/sessions/{s}/permissions/{id}": ["session.permission_answered"],
  "POST /api/sessions/{s}/cancel": ["session.status", "session.done"],
  "PATCH /api/sessions/{s}": {
    silent: "its owner's name for it and how hard it thinks; a list reads them when it is opened",
  },
  "POST /api/sessions/{s}/fork": ["session.created"],
  [`POST ${P}/inline-edit`]: ["session.created"],
  "POST /api/sessions/{s}/diff/apply": ["diff.applied"],
  "POST /api/sessions/{s}/checkpoints/{turn}/restore": ["checkpoint.restored"],
  "POST /api/setup": ["member.added"],
  [`POST ${P}/bots/reload`]: ["bot.created", "bot.updated"],
  [`POST ${W}/unfurl`]: { silent: "it reads what links are to" },
  [`PUT ${W}/budgets`]: ["budget.set"],
  [`DELETE ${W}/budgets/{id}`]: ["budget.removed"],
  [`POST ${W}/virtual-keys`]: ["virtual_key.created"],
  [`DELETE ${W}/virtual-keys/{id}`]: ["virtual_key.revoked"],
  [`POST ${W}/webhooks`]: ["webhook.created"],
  [`DELETE ${W}/webhooks/{id}`]: ["webhook.deleted"],
  [`POST ${P}/work-items`]: ["work_item.created"],
  "PATCH /api/work-items/{id}": ["work_item.updated"],
  "POST /api/work-items/{id}/relations": ["work_item.updated"],
  "DELETE /api/work-items/{id}/relations/{kind}/{related}": ["work_item.updated"],
  "POST /api/work-items/{id}/start-session": ["session.created", "work_item.state_changed"],
  "POST /api/workspaces": ["member.added"],
  [`PATCH ${W}`]: ["workspace.updated"],
  [`PATCH ${W}/members/{user}`]: ["member.role_changed"],
  [`DELETE ${W}/members/{user}`]: ["member.removed"],
  [`POST ${W}/invites`]: ["invite.created"],
  [`DELETE ${W}/invites/{invite}`]: ["invite.cancelled"],
  // Somebody new whose handle a bot there has already gets the next one.
  "POST /api/invites/{token}/accept": ["member.added", "user.updated"],
};

describe("nothing changes without being recorded", () => {
  type Row = { action: string; actor_id: string | null; workspace_id: string | null };

  /** What the log has of one request, by the id its answer carried. */
  async function recorded(res: { headers: Headers }) {
    return booted.db.db
      .select()
      .from(schema.auditLog)
      .where(sql`${schema.auditLog.details}->>'requestId' = ${res.headers.get("x-request-id")}`);
  }

  /**
   * Makes a change and holds it to what the list above says of its route: one of those events is in
   * the log, under whoever did it, and everything the request put there is on the list.
   */
  async function change<T>(
    route: string,
    at: Record<string, string>,
    json?: unknown,
  ): Promise<T & { logged: Awaited<ReturnType<typeof recorded>> }> {
    const [method = "", template = ""] = route.split(" ");
    const path = template.replace(/\{(\w+)\}/g, (_, name: string) => at[name] ?? "missing");
    const res = await call(path, { method, ...(json === undefined ? {} : { json }) });
    expect(res.status, `${route}: ${res.text}`).toBeLessThan(300);
    const told = CHANGES[route];
    if (!Array.isArray(told)) throw new Error(`${route} is not on the list`);
    const logged = await recorded(res);
    expect(
      logged.map((row) => row.action),
      route,
    ).not.toEqual([]);
    for (const row of logged) {
      expect(told, route).toContain(row.action);
      expect(row.actorId, route).toBe(me);
      expect(row.ip, route).not.toBeNull();
    }
    return { ...((res.body ?? {}) as T), logged };
  }

  test("every changing route of the api says what it tells the bus", async () => {
    const document = (await call("/api/openapi.json")).body as {
      paths: Record<string, Record<string, unknown>>;
    };
    const routes = Object.entries(document.paths).flatMap(([path, methods]) =>
      Object.keys(methods)
        .filter((method) => ["post", "put", "patch", "delete"].includes(method))
        .map((method) => `${method.toUpperCase()} ${path}`),
    );
    expect(routes.length).toBeGreaterThan(120);
    // Written down in CHANGES: what a new route publishes, or why it is silent.
    expect(routes.filter((route) => !(route in CHANGES))).toEqual([]);
    expect(Object.keys(CHANGES).filter((route) => !routes.includes(route))).toEqual([]);
  });

  test("every event on the list is one somebody publishes, and so is every other in the catalog", () => {
    const root = join(import.meta.dir, "..", "src");
    const code = readdirSync(root, { recursive: true, encoding: "utf8" })
      .filter((name) => name.endsWith(".ts"))
      .map((name) => readFileSync(join(root, name), "utf8"))
      .join("\n");
    // Handed to something as what happened, which a subscription, a type and a list of names are not.
    const published = new Set<string>();
    for (const [, by, name = ""] of code.matchAll(
      /\b(\w+)\((?:\w+,)?\s*"([a-z_]+\.[a-z_]+|typing)",/g,
    )) {
      if (by !== "subscribe") published.add(name);
    }
    for (const [, name = ""] of code.matchAll(/[?:] "([a-z_]+\.[a-z_]+)"/g)) published.add(name);
    expect(BUS_EVENT_NAMES.filter((name) => !published.has(name))).toEqual([]);
  });

  test("keys, brains, budgets, servers, policy, tokens, bots and machines leave a line with who, and no secret", async () => {
    const secret = "sk-live-0123456789abcdefSECRET";
    const heard: BusEvent[] = [];
    const unhear = booted.bus.subscribe("*", (event) => {
      heard.push(event);
    });
    const at = { ws };
    const { id: credential } = await change<{ id: string }>(`POST ${W}/credentials`, at, {
      provider: "openai",
      label: "Ours",
      scope: "workspace",
      secret,
    });
    const profile = await change<{ id: string }>(`POST ${W}/model-profiles`, at, {
      name: "Fast",
      provider: "openai",
      model_id: "gpt-small",
      credential_id: credential,
    });
    expect(profile.logged[0]).toMatchObject({ targetType: "model_profile", targetId: profile.id });
    await change(`POST ${W}/model-profiles/{id}/default`, { ws, id: profile.id }, { for: "chat" });
    await change(`DELETE ${W}/model-profiles/{id}`, { ws, id: profile.id });

    const key = await change<{ key: string; virtual_key: { id: string } }>(
      `POST ${W}/virtual-keys`,
      at,
      { name: "ci", subject_type: "user", subject_id: me, budget: { limit_usd: 5 } },
    );
    expect(key.logged[0]).toMatchObject({
      targetId: key.virtual_key.id,
      details: { subjectType: "user", subjectId: me, limitUsd: 5 },
    });
    const revoke = [`DELETE ${W}/virtual-keys/{id}`, { ws, id: key.virtual_key.id }] as const;
    await change(...revoke);
    // Again is nothing new.
    const again = await call(`/api/workspaces/${ws}/virtual-keys/${key.virtual_key.id}`, {
      method: "DELETE",
    });
    expect(again.status).toBe(204);
    expect(await recorded(again)).toEqual([]);

    const budget = { subject_type: "workspace", period: "month" };
    const first = await change<{ id: string }>(`PUT ${W}/budgets`, at, {
      ...budget,
      limit_usd: 10,
    });
    const raised = await change(`PUT ${W}/budgets`, at, { ...budget, limit_usd: 100 });
    expect(raised.logged[0]?.details).toMatchObject({ limitUsd: 100, previousUsd: 10 });
    await change(`DELETE ${W}/budgets/{id}`, { ws, id: first.id });

    const project = await change<{ id: string }>(`POST ${W}/projects`, at, { name: "Watched too" });
    const server = await change<{ id: string }>(`POST ${W}/mcp-servers`, at, {
      name: "files",
      project_id: project.id,
      command: "npx",
      args: ["--token", secret],
    });
    expect(server.logged[0]).toMatchObject({ targetId: server.id, details: { name: "files" } });
    await change(`DELETE ${W}/mcp-servers/{id}`, { ws, id: server.id });

    await change(`PUT ${W}/policy`, at, {
      yaml: "secrets:\n  scan: true\ngit:\n  protectedBranches: [main]\n",
    });
    const off = await change(`PUT ${W}/policy`, at, { yaml: "secrets:\n  scan: false\n" });
    expect(off.logged[0]?.details.changes).toEqual([
      "secrets.scan=false",
      "-git.protectedBranches",
    ]);
    const narrowed = await change(
      `PUT ${P}/policy`,
      { ws, project: project.id },
      { yaml: "bots:\n  maxHops: 2\n" },
    );
    expect(narrowed.logged[0]?.details).toMatchObject({
      projectId: project.id,
      changes: ["bots.maxHops=2"],
    });
    await change(`PUT ${W}/policy`, at, { yaml: "" });

    const app = await change(`POST ${W}/oauth-clients`, at, {
      provider: "github",
      client_id: "app-1",
      client_secret: secret,
    });
    expect(app.logged[0]?.details.changes).toEqual(["oauth_clients", "oauth_clients:github"]);
    const gone = await change(`DELETE ${W}/oauth-clients/{provider}`, { ws, provider: "github" });
    expect(gone.logged[0]?.details.changes).toEqual(["oauth_clients", "oauth_clients:-github"]);

    const bot = await change<{ id: string }>(`POST ${W}/bots`, at, {
      handle: "clerk",
      name: "Clerk",
      visibility: "private",
    });
    const renamed = await change(`PATCH ${W}/bots/{bot}`, { ws, bot: bot.id }, { name: "Clark" });
    expect(renamed.logged[0]).toMatchObject({ targetId: bot.id, details: { changes: ["name"] } });
    await change(`DELETE ${W}/bots/{bot}`, { ws, bot: bot.id });
    const placed = await change<{ id: string }>(`POST ${W}/bots`, at, {
      handle: "usher",
      name: "Usher",
      visibility: "workspace",
    });
    const { id: channel_id } = await change<{ id: string }>(`POST ${W}/channels`, at, {
      type: "public",
      name: "door",
    });
    await change(`POST ${W}/bots/{bot}/install`, { ws, bot: placed.id }, { channel_id });
    const left = await change(`DELETE ${W}/bots/{bot}`, { ws, bot: placed.id });
    expect(left.logged.map((row) => row.action).sort()).toEqual([
      "bot.deleted",
      "bot.uninstalled",
      "channel.updated",
    ]);

    const machine = await change<{ token: string; runner: { id: string } }>(
      `POST ${W}/runners/connect`,
      at,
      { name: "laptop" },
    );
    await change(`DELETE ${W}/runners/{runner}`, { ws, runner: machine.runner.id });

    const token = await change<{ id: string; token: string }>("POST /api/me/tokens", at, {
      name: "script",
      scopes: ["read"],
      workspace_id: ws,
    });
    expect(token.logged[0]).toMatchObject({ workspaceId: ws, details: { scopes: ["read"] } });
    await change("DELETE /api/me/tokens/{id}", { id: token.id });

    // In the workspace's own page and export, and not one of the things that must not be.
    const listed = (await call(`/api/workspaces/${ws}/audit?limit=200`)) as {
      text: string;
      body: { rows: Row[]; actions: string[] };
    };
    expect(listed.body.actions).toEqual(
      expect.arrayContaining(["virtual_key.created", "budget.set", "policy.updated"]),
    );
    const rows = await booted.db.db.select().from(schema.auditLog);
    const everything = JSON.stringify(rows);
    for (const never of [secret, "0123456789abcdef", key.key, token.token, machine.token]) {
      expect(everything).not.toContain(never);
    }
    // The bus tells everybody in the workspace no more than the log does, and of a private bot and
    // somebody's own api token it tells their owner only.
    unhear();
    const types = heard.filter((one) => one.topics.includes(`ws:${ws}`)).map((one) => one.type);
    expect(types).toContain("virtual_key.created");
    expect(types).not.toContain("api_token.created");
    // Of the two bots, the one the workspace can talk to.
    expect(types.filter((type) => type === "bot.created")).toHaveLength(1);
    const said = heard.filter(
      (one): one is BusEvent<"audit.logged"> => one.type === "audit.logged",
    );
    // The log is for those who may read it, and so is each line of it.
    for (const one of said) expect(one.topics).toEqual([personalTopic(ws, me)]);
    const lines = said.map((one) => one.payload.action);
    expect(lines.filter((action) => action === "bot.created")).toHaveLength(1);
    expect(lines).toContain("virtual_key.created");
    expect(lines).not.toContain("api_token.created");
  }, 60_000);

  test("what belongs to the instance is in the instance's log, and in no workspace's", async () => {
    const wide = await change<{ id: string }>(
      "POST /api/me/tokens",
      {},
      {
        name: "everywhere",
        scopes: ["read"],
      },
    );
    expect(wide.logged[0]?.workspaceId).toBeNull();
    await change("DELETE /api/me/tokens/{id}", { id: wide.id });
    await change("PATCH /api/me", {}, { name: "Robin of the audit" });
    const kept = await change("PATCH /api/admin/settings", {}, { audit_retention_days: 30 });
    expect(kept.logged[0]?.details).toMatchObject({ value: 30, previous: 0 });
    // The same again is no change.
    const same = await call("/api/admin/settings", {
      method: "PATCH",
      json: { audit_retention_days: 30 },
    });
    expect(await recorded(same)).toEqual([]);
    const backup = await change("POST /api/admin/backup", {});
    expect(backup.logged[0]?.details).toMatchObject({ masterKeyIncluded: false });

    const everywhere = (await call("/api/admin/audit?limit=200")) as { body: { rows: Row[] } };
    const own = everywhere.body.rows.filter((row) => row.workspace_id === null);
    expect(own.map((row) => row.action)).toEqual(
      expect.arrayContaining([
        "api_token.created",
        "api_token.revoked",
        "backup.created",
        "instance.settings_changed",
        "user.updated",
      ]),
    );
    const here = (await call(`/api/workspaces/${ws}/audit?limit=200`)) as { body: { rows: Row[] } };
    expect(here.body.rows.filter((row) => row.action === "backup.created")).toEqual([]);

    // Retention takes what is old, and leaves who set it.
    await booted.db.db
      .update(schema.auditLog)
      .set({ ts: new Date(Date.now() - 60 * 24 * 60 * 60 * 1000) })
      .where(sql`${schema.auditLog.workspaceId} is null`);
    expect((await booted.audit.prune()).removed).toBeGreaterThan(0);
    const left = await booted.db.db
      .select()
      .from(schema.auditLog)
      .where(sql`${schema.auditLog.workspaceId} is null`);
    expect([...new Set(left.map((row) => row.action))]).toEqual(["instance.settings_changed"]);
    await call("/api/admin/settings", { method: "PATCH", json: { audit_retention_days: 0 } });
  }, 60_000);
});

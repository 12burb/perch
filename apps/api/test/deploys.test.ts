import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { projects } from "@perch/db";
import { eq } from "drizzle-orm";
import type { Booted } from "../src/boot.ts";
import { type RunningServer, serve } from "../src/server.ts";
import { readTables } from "../src/services/db-browser.ts";
import { isReadOnlySql, sqlRefusal } from "../src/services/read-only-sql.ts";
import { bootTestApp } from "../src/testing.ts";
import {
  type StandInSupabase,
  type StandInVercel,
  startStandInSupabase,
  startStandInVercel,
} from "./fixtures/paas.ts";

/**
 * Task 2.15 (spec §5.5, §11): the Deploy button and the database panel.
 *
 * The acceptance §11 names is here: a deploy posts its preview URL in a thread. It is posted while
 * the build is still going — which is the point of a card that updates — and the URL arrives when
 * the provider has one, rewritten into the same message rather than said again underneath.
 *
 * The panel half is the other rule the task names: read-only by default. A SELECT reaches the
 * provider through the MCP gateway; anything that writes never leaves Perch.
 */

let booted: Booted;
let running: RunningServer;
let base = "";
let vercel: StandInVercel;
let supabase: StandInSupabase;

beforeAll(async () => {
  vercel = startStandInVercel();
  supabase = startStandInSupabase();
  booted = await bootTestApp({});
  running = serve(booted, { port: 0, hostname: "127.0.0.1" });
  base = running.url;
}, 60_000);

afterAll(async () => {
  await running.stop();
  vercel.stop();
  supabase.stop();
});

function cookiesFrom(res: Response): string {
  return res.headers
    .getSetCookie()
    .map((c) => c.split(";")[0] ?? "")
    .filter(Boolean)
    .join("; ");
}

async function call(path: string, cookie: string, init: { method?: string; json?: unknown } = {}) {
  const res = await fetch(`${base}${path}`, {
    method: init.method ?? "GET",
    headers: { cookie, "content-type": "application/json", origin: base },
    body: init.json === undefined ? undefined : JSON.stringify(init.json),
  });
  const text = await res.text();
  let body: unknown = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = null;
  }
  return { status: res.status, text, body };
}

async function signUp(name: string, email: string) {
  const res = await fetch(`${base}/api/auth/sign-up/email`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: base },
    body: JSON.stringify({ name, email, password: "correct horse battery staple" }),
  });
  expect(res.status).toBe(200);
  return cookiesFrom(res);
}

type Deployment = {
  id: string;
  state: string;
  target: string;
  url: string | null;
  message_id: string;
};
type MessageRow = { id: string; blocks: { type: string; [key: string]: unknown }[] };

describe("deploys and the database panel (task 2.15)", () => {
  let cookie = "";
  let ws = "";
  let projectId = "";
  let channelId = "";
  let vercelId = "";
  let supabaseId = "";

  beforeAll(async () => {
    cookie = await signUp("Ada", `ada-deploy-${Date.now()}@perch.test`);
    const made = (await call("/api/workspaces", cookie, {
      method: "POST",
      json: { name: "Deploy Nest" },
    })) as { body: { id: string } };
    ws = made.body.id;
    const project = (await call(`/api/workspaces/${ws}/projects`, cookie, {
      method: "POST",
      json: { key: "nest", name: "Nest", source: "empty" },
    })) as { status: number; body: { id: string } };
    expect(project.status).toBe(201);
    projectId = project.body.id;
    // A repository is what a clone leaves behind, and the deploy route reads it off the project.
    // Writing the row is how this test gets there without a runner to clone on.
    await booted.db.db
      .update(projects)
      .set({ repoUrl: "https://github.com/perch/nest.git", head: "a".repeat(40) })
      .where(eq(projects.id, projectId));
    const channel = (await call(`/api/workspaces/${ws}/channels`, cookie, {
      method: "POST",
      json: { type: "public", name: "deploys" },
    })) as { body: { id: string } };
    channelId = channel.body.id;

    // Two connections, both on pasted tokens, both pointed at the stand-ins the way a self-hosted
    // install would be pointed at its own host.
    const one = (await call(`/api/workspaces/${ws}/connections`, cookie, {
      method: "POST",
      json: {
        kind: "token",
        provider: "vercel",
        token: vercel.token,
        owner_type: "workspace",
        api_base: vercel.url,
      },
    })) as { status: number; text: string; body: { id: string } };
    expect(one.status).toBe(201);
    vercelId = one.body.id;
    const two = (await call(`/api/workspaces/${ws}/connections`, cookie, {
      method: "POST",
      json: {
        kind: "token",
        provider: "supabase",
        token: supabase.token,
        owner_type: "workspace",
        api_base: supabase.url,
        mcp_url: supabase.mcpUrl,
      },
    })) as { status: number; text: string; body: { id: string } };
    expect(two.status).toBe(201);
    supabaseId = two.body.id;
  }, 60_000);

  test("a deploy posts its preview URL in a thread", async () => {
    const started = (await call(`/api/workspaces/${ws}/projects/${projectId}/deploys`, cookie, {
      method: "POST",
      json: { connection_id: vercelId, channel_id: channelId, target: "preview" },
    })) as { status: number; body: Deployment };
    expect(started.status).toBe(201);
    // The build has not finished, so the card says so rather than inventing a URL.
    expect(started.body.state).toBe("building");
    expect(started.body.url).toBeNull();

    // What the provider was asked for: this project's repository, at its branch, as a preview.
    expect(vercel.created).toHaveLength(1);
    expect(vercel.created[0]).toMatchObject({
      name: "nest",
      target: "preview",
      org: "perch",
      repo: "nest",
      ref: "main",
    });

    // The card is in the channel, and it is the deploy's record.
    const posted = (await call(`/api/workspaces/${ws}/channels/${channelId}/messages`, cookie)) as {
      body: { messages: MessageRow[] };
    };
    const card = posted.body.messages
      .flatMap((row) => row.blocks)
      .find((block) => block.type === "deploy_card");
    expect(card).toMatchObject({
      provider: "vercel",
      deploymentId: started.body.id,
      target: "preview",
      state: "building",
      branch: "main",
    });

    // The build finishes, and asking again rewrites the same message rather than posting another.
    vercel.finish(started.body.id, "nest-abc123.vercel.app");
    const fresh = (await call(
      `/api/workspaces/${ws}/projects/${projectId}/deploys/refresh`,
      cookie,
      {
        method: "POST",
        json: { connection_id: vercelId, message_id: started.body.message_id },
      },
    )) as { status: number; body: Deployment };
    expect(fresh.status).toBe(200);
    expect(fresh.body.state).toBe("ready");
    expect(fresh.body.url).toBe("https://nest-abc123.vercel.app");

    const after = (await call(`/api/workspaces/${ws}/channels/${channelId}/messages`, cookie)) as {
      body: { messages: MessageRow[] };
    };
    const cards = after.body.messages
      .flatMap((row) => row.blocks)
      .filter((block) => block.type === "deploy_card");
    expect(cards).toHaveLength(1);
    expect(cards[0]).toMatchObject({
      state: "ready",
      url: "https://nest-abc123.vercel.app",
    });

    // The connection's token went to the provider and nowhere else.
    expect(vercel.seen.every((one) => one.auth === `Bearer ${vercel.token}`)).toBe(true);
    expect(JSON.stringify(after.body)).not.toContain(vercel.token);
  }, 60_000);

  test("a card goes into a channel the caller can see, and nowhere else", async () => {
    // Bea joins and makes a private room of her own; Ada, who owns the workspace, is not in it.
    const stamp = Date.now();
    const bea = await signUp("Bea", `bea-deploy-${stamp}@perch.test`);
    const invite = (await call(`/api/workspaces/${ws}/invites`, cookie, {
      method: "POST",
      json: { email: `bea-deploy-${stamp}@perch.test`, role: "member" },
    })) as { body: { accept_url: string } };
    const accept = invite.body.accept_url.split("/invite/")[1] ?? "";
    expect((await call(`/api/invites/${accept}/accept`, bea, { method: "POST" })).status).toBe(200);
    const room = (await call(`/api/workspaces/${ws}/channels`, bea, {
      method: "POST",
      json: { type: "private", name: "beas-room" },
    })) as { status: number; body: { id: string } };
    expect(room.status).toBe(201);

    const posted = await call(`/api/workspaces/${ws}/projects/${projectId}/deploys`, cookie, {
      method: "POST",
      json: { connection_id: vercelId, channel_id: room.body.id, target: "preview" },
    });
    expect(posted.status).toBe(404);
    const inside = (await call(`/api/workspaces/${ws}/channels/${room.body.id}/messages`, bea)) as {
      body: { messages: MessageRow[] };
    };
    expect(
      inside.body.messages.flatMap((row) => row.blocks).some((b) => b.type === "deploy_card"),
    ).toBe(false);
  }, 60_000);

  test("a card threads only under a message in its own channel", async () => {
    // Code review (ADR-0176): a thread root from another channel would file the card under a
    // conversation somewhere else, which the bot runtime would then read as this thread.
    const other = (await call(`/api/workspaces/${ws}/channels`, cookie, {
      method: "POST",
      json: { type: "public", name: "elsewhere" },
    })) as { status: number; body: { id: string } };
    expect(other.status).toBe(201);
    const said = (await call(`/api/workspaces/${ws}/channels/${other.body.id}/messages`, cookie, {
      method: "POST",
      json: { text: "a thread over here" },
    })) as { status: number; body: { id: string } };
    expect(said.status).toBe(201);
    const before = vercel.created.length;
    const posted = await call(`/api/workspaces/${ws}/projects/${projectId}/deploys`, cookie, {
      method: "POST",
      json: {
        connection_id: vercelId,
        channel_id: channelId,
        target: "preview",
        thread_root_id: said.body.id,
      },
    });
    expect(posted.status).toBe(404);
    // Refused before anything was asked of the provider.
    expect(vercel.created.length).toBe(before);
  }, 60_000);

  test("the database panel reads, and refuses anything that writes", async () => {
    const tables = (await call(
      `/api/workspaces/${ws}/connections/${supabaseId}/db/tables`,
      cookie,
    )) as { status: number; body: { tables: { name: string; columns: { name: string }[] }[] } };
    expect(tables.status).toBe(200);
    expect(tables.body.tables).toHaveLength(1);
    expect(tables.body.tables[0]).toMatchObject({ schema: "public", name: "birds", rows: 3 });
    expect(tables.body.tables[0]?.columns.map((one) => one.name)).toEqual(["id", "name"]);
    // The manifest's default schema went out, through the gateway, as the tool's own argument.
    expect(supabase.called.at(-1)).toMatchObject({
      tool: "list_tables",
      args: { schemas: ["public"] },
    });

    const read = (await call(`/api/workspaces/${ws}/connections/${supabaseId}/db/query`, cookie, {
      method: "POST",
      json: { sql: "select id, name from birds limit 1" },
    })) as { status: number; body: { columns: string[]; rows: Record<string, unknown>[] } };
    expect(read.status).toBe(200);
    expect(read.body.columns).toEqual(["id", "name"]);
    expect(read.body.rows).toEqual([{ id: "1", name: "swift" }]);

    const asked = supabase.called.length;
    const write = (await call(`/api/workspaces/${ws}/connections/${supabaseId}/db/query`, cookie, {
      method: "POST",
      json: { sql: "delete from birds" },
    })) as { status: number; body: { error?: { code?: string; message?: string } } };
    expect(write.status).toBe(451);
    expect(write.body.error?.message).toContain("permission prompt");
    // Refused before the provider was touched: the count did not move.
    expect(supabase.called.length).toBe(asked);

    // A read by its first word that calls something the panel cannot vouch for: named, not run.
    const call_ = (await call(`/api/workspaces/${ws}/connections/${supabaseId}/db/query`, cookie, {
      method: "POST",
      json: { sql: "select purge_old_birds(30)" },
    })) as {
      status: number;
      body: { error?: { message?: string; details?: { rule?: string; function?: string } } };
    };
    expect(call_.status).toBe(451);
    expect(call_.body.error?.message).toContain("purge_old_birds()");
    expect(call_.body.error?.details).toEqual({
      rule: "db.read_only",
      function: "purge_old_birds",
    });
    expect(supabase.called.length).toBe(asked);

    // What did go out asked the server for its own read-only mode, every time.
    expect(supabase.asked.length).toBeGreaterThan(0);
    expect(new Set(supabase.asked)).toEqual(new Set(["?read_only=true"]));
  }, 60_000);

  test("a statement is a read only when every part of it is", () => {
    expect(isReadOnlySql("select 1")).toBe(true);
    expect(isReadOnlySql("  WITH x AS (select 1) select * from x  ")).toBe(true);
    expect(isReadOnlySql("explain analyse select 1")).toBe(false);
    expect(isReadOnlySql("select 1; delete from birds")).toBe(false);
    // A write inside a comment is not a write — and a write behind one is still a write.
    expect(isReadOnlySql("select 1 -- ; delete from birds")).toBe(true);
    expect(isReadOnlySql("/* select */ delete from birds")).toBe(false);
    expect(
      isReadOnlySql("with x as (insert into birds values (1) returning *) select * from x"),
    ).toBe(false);
    expect(isReadOnlySql("")).toBe(false);
  });

  test("a write cannot hide between comment markers that are not comments", () => {
    for (const sql of [
      "select '/*'; drop table birds; select '*/'",
      "select '--'; drop table birds",
      'select 1 as "/*"; drop table birds; select 1 as "*/"',
      "select 1 -- /*\n; drop table birds; -- */",
      "select 1 -- x\r; drop table birds",
      "select 1 /* /* */ -- */ ; drop table birds",
      "select E'\\' /*'; drop table birds; select '*/'",
      "select $$ /* $$; drop table birds; select $$ */ $$",
      "select * into copied from birds",
    ]) {
      expect(isReadOnlySql(sql), sql).toBe(false);
    }
    for (const sql of [
      "select '--' as dashes, 'it''s' as quoted -- a note",
      "/* today's birds */ select name from birds where name like '%/*%';",
      "select * from birds where id = $1",
    ]) {
      expect(isReadOnlySql(sql), sql).toBe(true);
    }
  });

  test("a statement that calls something the panel cannot vouch for is not a read (ADR-0200)", () => {
    for (const [sql, called] of [
      ["select setval('birds_id_seq', 1)", "setval"],
      ["select nextval('birds_id_seq')", "nextval"],
      ["select set_config('a', 'b', false)", "set_config"],
      ["select lo_unlink(1)", "lo_unlink"],
      ["select purge_old_birds()", "purge_old_birds"],
      ["select net.http_post('https://example.com')", "net.http_post"],
      ["select query_to_xml('delete from birds', true, true, '')", "query_to_xml"],
      ["select log('hello')", "log"],
      // Wherever a call can be: a source, a condition, a CTE, an argument, a plan.
      ["select * from purge_old_birds(30)", "purge_old_birds"],
      ["select * from birds, lateral purge(id) as p(n)", "purge"],
      ["select * from rows from (count_up(1), purge(2)) as t(a, b)", "count_up"],
      ["select 1 from birds where purge(id)", "purge"],
      ["with x as (select purge(1)) select * from x", "purge"],
      ["with x as (select 1), y as (select * from purge(1) as (n int)) select * from y", "purge"],
      ["select * from a(1) as (n int), purge(1) as (n int)", "a"],
      ["select count(purge(id)) from birds", "purge"],
      ["select distinct on (id) purge(id) from birds", "purge"],
      ["select x::numeric(purge(1))", "purge"],
      ["values (purge(1))", "purge"],
      ["explain select purge(1)", "purge"],
      // However it is spelled.
      ["select purge /* not (a call) */ (1)", "purge"],
      ["select purge -- (\n (1)", "purge"],
      ["select PURGE(1)", "purge"],
      ['select "purge"(1)', "purge"],
      ['select "Count"(1)', "Count"],
      ['select "values"(1)', "values"],
      ['select public . "purge" (1)', "public.purge"],
      ["select public.count(1)", "public.count"],
      ["select nest.pg_catalog.count(1)", "nest.pg_catalog.count"],
      ["select ran\u212a(1)", "ran\u212a"],
      ["select 1 operator(public.+) 2", "operator"],
      ["select filter(1), over(2)", "filter"],
      ["select rollup(1)", "rollup"],
      ["select a, by(1) from birds", "by"],
      ["select overlaps(1)", "overlaps"],
      ["select join(1)", "join"],
      ["select a from birds group by join(1)", "join"],
      ["select like(1)", "like"],
      ["select * from birds where not like(1)", "like"],
      ["select distinct on (id) over(id) from birds", "over"],
    ] as const) {
      expect(sqlRefusal(sql)?.function, sql).toBe(called);
      expect(sqlRefusal(sql)?.message, sql).toContain(`${called}()`);
    }
    // Locks are taken from everybody else, and what cannot be read for certain is not run.
    for (const sql of [
      "select * from birds for update",
      "select * from birds for share",
      "select * from birds for no key update",
      "select * from birds for key share",
      "select * into kept from birds",
      "copy birds to '/tmp/birds'",
      "select 'open",
      "select /* open",
      "select $a$ open $b$",
      "select '\\'; delete from birds --'",
      'select U&"p\\0075rge"(1)',
      "select 1 /*! into kept */",
      "select `purge`(1)",
    ]) {
      expect(isReadOnlySql(sql), sql).toBe(false);
    }
  });

  test("and the ordinary questions somebody asks a database are", () => {
    for (const sql of [
      "select count(*), max(created_at) from birds",
      "select pg_catalog.count(*) from birds",
      "SELECT COUNT(DISTINCT name) FILTER (WHERE seen > 3) FROM birds",
      "select date_trunc('day', created_at) as day, count(*) from birds group by 1 order by 1 desc",
      "select name, row_number() over (partition by kind order by seen desc) from birds",
      "select name, sum(seen) over w from birds window w as (partition by kind)",
      "select * from birds where id in (1, 2) and not (seen = 0) or exists (select 1 from nests)",
      "select * from birds where kind = any(array['a', 'b']) and name like ('%x%')",
      "select coalesce(name, 'none'), nullif(a, 0), greatest(a, b), cast(a as numeric(10, 2))",
      "select a::varchar(10), a::character varying(10), a::vector(3), a::extensions.vector(3)",
      "select extract(epoch from now()), substring(name from 1 for 3), position('a' in name)",
      "select created_at at time zone 'UTC', interval '1 day', timestamp(3) '2026-01-01' from birds",
      "with a(x, y) as (values (1, 2)), b(z) as materialized (select x from a) select * from a, b",
      "with recursive n(i) as (select 1 union all (select i + 1 from n where i < 5)) select i from n",
      "select * from birds b join (select id from nests) as n using (id) left join (nests) on (true)",
      "select t.a from (values (1), (2)) as t(a) where t.a between (1) and (2)",
      "select * from birds cross join (select 1) as one where name not like ('%x%')",
      "select k, v from jsonb_each_text('{}') as e(k, v)",
      "select * from unnest(array[1, 2]) with ordinality as t(x, i)",
      "select kind, count(*) from birds group by rollup (kind)",
      "select kind, count(*) from birds group by grouping sets ((kind), ())",
      "select (a, b) overlaps (c, d) from birds",
      "select data -> 'a' ->> 'b', data #>> '{a,b}', data @> '{}' from birds",
      "select percentile_cont(0.5) within group (order by seen) from birds",
      "select string_agg(name, ', ' order by name) from birds",
      "explain (format json) select * from birds",
      "table birds",
      "show server_version",
      // Words that would write are only words in a string, in quotes, or after a dot.
      "select * from log where event = 'delete' and note like '%; drop table%'",
      'select "comment", n.set from notes n',
      "select $$ purge(1); delete $$ as text",
      "select E'it\\'s; delete' as text, 'C:\\dir' as path",
      "select 1;",
    ]) {
      expect(sqlRefusal(sql)?.message ?? null, sql).toBeNull();
    }
  });

  test("a refusal says what to do about an honest statement", () => {
    expect(sqlRefusal("select comment from notes")?.message).toMatch(/"comment".*double quotes/);
    expect(sqlRefusal("select * from (values (1)) v(a)")?.message).toContain('write "as v(…)"');
    expect(sqlRefusal("select purge(1)")?.message).not.toContain('write "as');
    expect(sqlRefusal("select purge(1)")?.message).toMatch(/count, lower.*permission prompt/);
    expect(sqlRefusal("select 1; select 2")?.message).toMatch(/one statement/);
  });

  test("tables come back whichever shape the server listed them in", () => {
    expect(
      readTables({
        tables: [{ table_schema: "auth", table_name: "users", row_count: 2, columns: [] }],
      }),
    ).toEqual([{ schema: "auth", name: "users", rows: 2, columns: [] }]);
    expect(readTables(null)).toEqual([]);
  });
});

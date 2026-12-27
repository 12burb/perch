import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { type BotRun, schema } from "@perch/db";
import { and, desc, eq } from "drizzle-orm";
import type { Booted } from "../src/boot.ts";
import { getBot } from "../src/repos/bots.ts";
import { getChannel } from "../src/repos/channels.ts";
import { type RunningServer, serve } from "../src/server.ts";
import { BudgetsService } from "../src/services/budgets.ts";
import { bootTestApp } from "../src/testing.ts";
import { usageIfAsked } from "./fixtures/usage.ts";

/**
 * Task 4.2 (spec §10's Phase 4 line, §7.1 `usage?from&to&group_by`): budgets and the ledger the
 * dashboard is drawn from.
 *
 * The acceptance is the last test: a bot that runs out of budget stops and says so in the thread,
 * and the usage endpoint shows the spend by model, by bot and by person.
 */

let booted: Booted;
let running: RunningServer;
let base = "";
let cookie = "";
let ws = "";
let me = "";
let channelId = "";
let botId = "";
let provider: ReturnType<typeof Bun.serve> | null = null;
/** What the provider waits for before it answers. */
let hold: () => Promise<void> = async () => {};

function cookiesFrom(res: Response): string {
  return res.headers
    .getSetCookie()
    .map((one) => one.split(";")[0] ?? "")
    .filter(Boolean)
    .join("; ");
}

async function call(path: string, init: { method?: string; json?: unknown } = {}) {
  const res = await fetch(`${base}${path}`, {
    method: init.method ?? "GET",
    headers: { cookie, "content-type": "application/json", origin: base },
    body: init.json === undefined ? undefined : JSON.stringify(init.json),
  });
  const text = await res.text();
  return { status: res.status, text, body: (text ? JSON.parse(text) : null) as never };
}

type MessageRow = { id: string; author_type: string; blocks: { type: string; text?: string }[] };

/** A bot answers in the thread of what it was asked, so both lists are one conversation. */
async function messages(threadRootId?: string): Promise<MessageRow[]> {
  const path = threadRootId
    ? `/api/workspaces/${ws}/messages/${threadRootId}/thread`
    : `/api/workspaces/${ws}/channels/${channelId}/messages`;
  const res = (await call(path)) as { body: { messages: MessageRow[] } };
  return res.body.messages;
}

async function until<T>(get: () => Promise<T | null>, ms = 10_000): Promise<T> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const found = await get();
    if (found) return found;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error("it never happened");
}

beforeAll(async () => {
  // A provider that answers whatever it is asked, with a price the ledger can add up.
  provider = Bun.serve({
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      if (url.pathname.endsWith("/models")) return Response.json({ data: [{ id: "gpt-4o" }] });
      if (!url.pathname.endsWith("/chat/completions")) return new Response("no", { status: 404 });
      const body = await request.json();
      await hold();
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          const send = (payload: unknown) =>
            controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(payload)}\n\n`));
          send({
            id: "1",
            object: "chat.completion.chunk",
            created: 1,
            model: "gpt-4o",
            choices: [{ index: 0, delta: { content: "On it." }, finish_reason: null }],
          });
          if (JSON.stringify(body).includes("fall over")) {
            send({ error: { message: "overloaded, try later", type: "server_error" } });
            controller.close();
            return;
          }
          send({
            id: "1",
            object: "chat.completion.chunk",
            created: 1,
            model: "gpt-4o",
            choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
            ...usageIfAsked(body, 1_000, 1_000),
          });
          controller.enqueue(new TextEncoder().encode("data: [DONE]\n\n"));
          controller.close();
        },
      });
      return new Response(stream, {
        headers: { "content-type": "text/event-stream", "cache-control": "no-cache" },
      });
    },
  });
  const providerUrl = `http://127.0.0.1:${provider.port}/v1`;

  booted = await bootTestApp({});
  running = serve(booted, { port: 0, hostname: "127.0.0.1" });
  base = running.url;
  const signed = await fetch(`${base}/api/auth/sign-up/email`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: base },
    body: JSON.stringify({
      name: "Robin",
      email: "robin-budgets@perch.test",
      password: "correct horse battery staple",
    }),
  });
  expect(signed.status).toBe(200);
  cookie = cookiesFrom(signed);
  me = ((await call("/api/me")).body as { id: string }).id;
  ws = (
    (await call("/api/workspaces", { method: "POST", json: { name: "Budget Nest" } })).body as {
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

  const credential = (await call(`/api/workspaces/${ws}/credentials`, {
    method: "POST",
    json: {
      provider: "custom",
      kind: "endpoint",
      scope: "workspace",
      label: "Stub",
      base_url: providerUrl,
    },
  })) as { body: { id: string } };
  await call(`/api/workspaces/${ws}/model-profiles`, {
    method: "POST",
    json: {
      name: "chat",
      provider: "custom",
      // A model with a price, so what the bot spends is not zero.
      model_id: "gpt-4o",
      credential_id: credential.body.id,
      default_for: "chat",
    },
  });
  const bot = (await call(`/api/workspaces/${ws}/bots`, {
    method: "POST",
    json: {
      handle: "ada",
      name: "Ada",
      visibility: "workspace",
      spec: {
        persona: "Answer briefly.",
        brain: { profile: "chat" },
        triggers: [{ on: "mention" }],
        tools: [],
      },
    },
  })) as { status: number; body: { id: string } };
  expect(bot.status).toBe(201);
  botId = bot.body.id;
  await call(`/api/workspaces/${ws}/bots/${botId}/install`, {
    method: "POST",
    json: { channel_id: channelId },
  });
}, 60_000);

afterAll(async () => {
  await running?.stop();
  provider?.stop(true);
});

describe("budgets and the ledger (task 4.2)", () => {
  test("a budget is set for the workspace, a person or a bot, and says where it stands", async () => {
    const set = await call(`/api/workspaces/${ws}/budgets`, {
      method: "PUT",
      json: { subject_type: "workspace", limit_usd: 100, period: "month", warn_at: 0.5 },
    });
    expect(set.status).toBe(200);
    expect((set.body as { limit_usd: number; spent_usd: number }).limit_usd).toBe(100);
    expect((set.body as { remaining_usd: number }).remaining_usd).toBe(100);

    // Setting the same subject again moves the ceiling rather than making a second one.
    await call(`/api/workspaces/${ws}/budgets`, {
      method: "PUT",
      json: { subject_type: "workspace", limit_usd: 50, period: "month" },
    });
    const listed = (await call(`/api/workspaces/${ws}/budgets`)) as {
      body: { budgets: { id: string; limit_usd: number; subject_type: string }[] };
    };
    expect(listed.body.budgets).toHaveLength(1);
    expect(listed.body.budgets[0]?.limit_usd).toBe(50);

    // A person's or a bot's budget needs to say whose.
    const missing = await call(`/api/workspaces/${ws}/budgets`, {
      method: "PUT",
      json: { subject_type: "bot", limit_usd: 1 },
    });
    expect(missing.status).toBe(422);

    // And it can be taken away; the ledger keeps what was spent.
    const id = listed.body.budgets[0]?.id ?? "";
    expect((await call(`/api/workspaces/${ws}/budgets/${id}`, { method: "DELETE" })).status).toBe(
      204,
    );
    expect(
      ((await call(`/api/workspaces/${ws}/budgets`)).body as { budgets: unknown[] }).budgets,
    ).toHaveLength(0);
  }, 60_000);

  test("a bot that runs out of budget stops and says so, and the ledger shows what went where", async () => {
    // One answer first, so there is something in the ledger.
    const first = (await call(`/api/workspaces/${ws}/channels/${channelId}/messages`, {
      method: "POST",
      json: { blocks: [{ type: "text", text: "@ada what is the plan?" }] },
    })) as { status: number; body: { id: string } };
    expect(first.status).toBe(201);
    await until(async () => {
      const said = (await messages(first.body.id)).find((one) => one.author_type === "bot");
      return said?.blocks[0]?.text?.includes("On it.") ? said : null;
    });

    // The ledger has it, by model, by actor and by day.
    const byModel = (await call(`/api/workspaces/${ws}/usage?group_by=model`)) as {
      status: number;
      body: { total_usd: number; slices: { key: string; cost_usd: number; calls: number }[] };
    };
    expect(byModel.status).toBe(200);
    expect(byModel.body.slices.map((one) => one.key)).toEqual(["gpt-4o"]);
    // 1000 in and 1000 out of gpt-4o is $0.0025 + $0.01 by the price table.
    expect(byModel.body.total_usd).toBeCloseTo(0.0125, 6);
    const byActor = (await call(`/api/workspaces/${ws}/usage?group_by=actor`)) as {
      body: { slices: { key: string; calls: number }[] };
    };
    expect(byActor.body.slices.map((one) => one.key)).toEqual([botId]);
    const byDay = (await call(`/api/workspaces/${ws}/usage?group_by=day`)) as {
      body: { slices: { key: string }[] };
    };
    expect(byDay.body.slices[0]?.key).toBe(new Date().toISOString().slice(0, 10));

    // Now a ceiling below what it has already spent: the next answer is a refusal, in the channel.
    const set = await call(`/api/workspaces/${ws}/budgets`, {
      method: "PUT",
      json: { subject_type: "bot", subject_id: botId, limit_usd: 0.001, period: "month" },
    });
    expect(set.status).toBe(200);
    expect((set.body as { remaining_usd: number }).remaining_usd).toBeLessThan(0);

    const asked = (await call(`/api/workspaces/${ws}/channels/${channelId}/messages`, {
      method: "POST",
      json: { blocks: [{ type: "text", text: "@ada and now?" }] },
    })) as { body: { id: string } };
    const refusal = await until(async () => {
      const said = (await messages(asked.body.id)).find(
        (one) => one.author_type === "bot" && one.blocks[0]?.text?.includes("budget"),
      );
      return said ?? null;
    });
    expect(refusal.blocks[0]?.text).toContain("has spent its budget");

    // And nothing new went through the provider: the refusal happens before the model is called.
    const after = (await call(`/api/workspaces/${ws}/usage?group_by=model`)) as {
      body: { slices: { calls: number }[] };
    };
    expect(after.body.slices[0]?.calls).toBe(1);

    // A workspace ceiling that is fine leaves the bot alone again.
    const budgets = (await call(`/api/workspaces/${ws}/budgets`)) as {
      body: { budgets: { id: string; subject_type: string }[] };
    };
    const botBudget = budgets.body.budgets.find((one) => one.subject_type === "bot");
    await call(`/api/workspaces/${ws}/budgets/${botBudget?.id}`, { method: "DELETE" });
    await call(`/api/workspaces/${ws}/budgets`, {
      method: "PUT",
      json: { subject_type: "user", subject_id: me, limit_usd: 1_000, period: "day" },
    });
    await call(`/api/workspaces/${ws}/channels/${channelId}/messages`, {
      method: "POST",
      json: { blocks: [{ type: "text", text: "@ada once more?" }] },
    });
    await until(async () => {
      const calls = (
        (await call(`/api/workspaces/${ws}/usage?group_by=model`)).body as {
          slices: { calls: number }[];
        }
      ).slices[0]?.calls;
      return calls === 2 ? calls : null;
    });
  }, 120_000);

  /** Asks the bot something, and waits for what became of it. */
  async function ask(text: string): Promise<{ run: BotRun; said: string }> {
    const asked = (await call(`/api/workspaces/${ws}/channels/${channelId}/messages`, {
      method: "POST",
      json: { blocks: [{ type: "text", text: `@ada ${text}` }] },
    })) as { status: number; body: { id: string } };
    expect(asked.status).toBe(201);
    const run = await until(async () => {
      const [row] = await booted.db.db
        .select()
        .from(schema.botRuns)
        .where(eq(schema.botRuns.triggerRef, asked.body.id));
      return row && row.status !== "running" ? row : null;
    });
    const said = (await messages(asked.body.id)).find((one) => one.author_type === "bot");
    return { run, said: said?.blocks[0]?.text ?? "" };
  }

  async function setBudget(json: Record<string, unknown>) {
    const set = await call(`/api/workspaces/${ws}/budgets`, { method: "PUT", json });
    expect(set.status, set.text).toBe(200);
    return set.body as { id: string; spent_usd: number; remaining_usd: number };
  }

  async function dropBudgets(): Promise<void> {
    const { budgets } = (await call(`/api/workspaces/${ws}/budgets`)).body as {
      budgets: { id: string }[];
    };
    for (const { id } of budgets) {
      await call(`/api/workspaces/${ws}/budgets/${id}`, { method: "DELETE" });
    }
  }

  test("a run whose provider fails half-way says so, and is paid for", async () => {
    await dropBudgets();
    const { run, said } = await ask("fall over, please");
    expect(run.status).toBe("error");
    // What it had written is still there, and says that it is not the whole of it.
    expect(said).toBe("On it.\n\n_this answer was cut off._");
    expect(run.error).toBe("this bot could not answer");
    expect(run.outputTokens).toBe(2);
    expect(Number(run.costUsd)).toBeGreaterThan(0);
    const rows = await booted.db.db
      .select()
      .from(schema.usageEvents)
      .where(eq(schema.usageEvents.botRunId, run.id));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      actorId: botId,
      inputTokens: run.inputTokens,
      outputTokens: 2,
      costUsd: run.costUsd,
    });
  }, 60_000);

  test("what a person's bots spend is on that person's budget", async () => {
    await dropBudgets();
    const set = await setBudget({
      subject_type: "user",
      subject_id: me,
      limit_usd: 0.01,
      period: "day",
    });
    // The person has called nothing themselves: all of this is Ada's.
    expect(set.spent_usd).toBeGreaterThan(0.02);
    expect(set.remaining_usd).toBeLessThan(0);
    const { run, said } = await ask("are you there?");
    expect(run.status).toBe("refused");
    expect(said).toContain("this user has spent its budget");
  }, 60_000);

  test("a warning and a stop are said once each, until the budget or its window moves on", async () => {
    await dropBudgets();
    const heard: string[] = [];
    const stops = (["budget.warning", "budget.exceeded"] as const).map((name) =>
      booted.bus.subscribe(name, (event) => {
        heard.push(`${event.type} ${event.payload.limitUsd}`);
      }),
    );
    const said = async () => {
      // The audit log is a subscriber like any other, so what it has is what was published.
      const rows = await booted.db.db
        .select()
        .from(schema.auditLog)
        .where(
          and(eq(schema.auditLog.workspaceId, ws), eq(schema.auditLog.action, "budget.warning")),
        );
      return rows.length;
    };
    const workspace = [{ type: "workspace" as const }];
    const by = { actor: { type: "system" as const }, meta: {} };
    const check = (budgets = booted.budgets, now?: Date) => budgets.check(ws, workspace, by, now);
    try {
      const before = await said();
      await setBudget({ subject_type: "workspace", limit_usd: 0.05, period: "day", warn_at: 0.1 });
      const verdicts = await Promise.all(Array.from({ length: 5 }, () => check()));
      expect(verdicts.every((one) => one.ok)).toBe(true);
      expect(heard).toEqual(["budget.warning 0.05"]);
      await until(async () => ((await said()) === before + 1 ? true : null));
      // A restart does not repeat what was already said.
      const { db, bus, log } = booted;
      await check(new BudgetsService({ db, bus, log }));
      expect(heard).toHaveLength(1);

      // Nor does it put off the next one: a day after it was said, it is said again.
      const again = new BudgetsService({ db, bus, log });
      const [last] = await db.db
        .select()
        .from(schema.auditLog)
        .where(eq(schema.auditLog.action, "budget.warning"))
        .orderBy(desc(schema.auditLog.ts))
        .limit(1);
      const day = 86_400_000;
      const after = (ms: number) => new Date((last?.ts.getTime() ?? 0) + ms);
      const spent = eq(schema.usageEvents.workspaceId, ws);
      await db.db
        .update(schema.usageEvents)
        .set({ ts: after(2_000) })
        .where(spent);
      await check(again, after(day - 1_000));
      expect(heard).toHaveLength(1);
      await check(again, after(day + 1_000));
      expect(heard.splice(1)).toEqual(["budget.warning 0.05"]);

      // A new limit is a new budget to be warned about, and then to be stopped by.
      await setBudget({ subject_type: "workspace", limit_usd: 0.04, period: "day", warn_at: 0.1 });
      await check();
      await check();
      expect(heard).toEqual(["budget.warning 0.05", "budget.warning 0.04"]);
      await setBudget({ subject_type: "workspace", limit_usd: 0.001, period: "total" });
      for (const verdict of [await check(), await check(), await check()]) {
        expect(verdict.ok).toBe(false);
      }
      expect(heard.slice(2)).toEqual(["budget.exceeded 0.001"]);

      // And a day later the same line is news again.
      await setBudget({
        subject_type: "workspace",
        limit_usd: 0.05,
        period: "month",
        warn_at: 0.1,
      });
      await check();
      const later = new Date(Date.now() + 31 * 86_400_000);
      await booted.db.db
        .update(schema.usageEvents)
        .set({ ts: later })
        .where(eq(schema.usageEvents.workspaceId, ws));
      await check(booted.budgets, later);
      await check(booted.budgets, later);
      expect(heard.slice(3)).toEqual(["budget.warning 0.05", "budget.warning 0.05"]);
    } finally {
      for (const stop of stops) stop();
      await dropBudgets();
    }
  }, 60_000);

  test("a bot at the cap in its own spec says so in the room every time, and on the bus once", async () => {
    const heard: number[] = [];
    const stop = booted.bus.subscribe("budget.exceeded", (event) => {
      if (event.payload.subjectId === botId) heard.push(event.payload.limitUsd);
    });
    const cap = (dailyUsd: number) =>
      call(`/api/workspaces/${ws}/bots/${botId}`, {
        method: "PATCH",
        json: { budget: { dailyUsd } },
      });
    try {
      expect((await cap(0.002)).status).toBe(200);
      for (const text of ["one", "two", "three"]) {
        const { run, said } = await ask(text);
        expect(run.status).toBe("refused");
        expect(said).toBe("this bot has spent its budget for today");
      }
      expect(heard).toEqual([0.002]);
      // Another cap is another line to have reached.
      await cap(0.003);
      await ask("four");
      expect(heard).toEqual([0.002, 0.003]);
    } finally {
      stop();
      await call(`/api/workspaces/${ws}/bots/${botId}`, { method: "PATCH", json: { budget: {} } });
    }
  }, 60_000);

  test("what a bot spent stays on its owner's budget when the bot is deleted", async () => {
    await dropBudgets();
    const mine = { subject_type: "user", subject_id: me, limit_usd: 1, period: "total" };
    const { spent_usd: before } = await setBudget(mine);
    expect(before).toBeGreaterThan(0);
    const total = async () =>
      (await call(`/api/workspaces/${ws}/usage?group_by=actor`)).body as {
        total_usd: number;
        slices: { key: string }[];
      };
    const { total_usd } = await total();
    expect((await call(`/api/workspaces/${ws}/bots/${botId}`, { method: "DELETE" })).status).toBe(
      204,
    );
    expect((await setBudget(mine)).spent_usd).toBe(before);
    const after = await total();
    expect(after.total_usd).toBe(total_usd);
    // Nobody is called by an id that means nothing any more.
    expect(after.slices.map((one) => one.key)).toEqual([me]);
    await dropBudgets();
  }, 60_000);

  test("so does what its last run was still spending when it was deleted", async () => {
    const mine = { subject_type: "user", subject_id: me, limit_usd: 1, period: "total" };
    const { spent_usd: before } = await setBudget(mine);
    const made = (await call(`/api/workspaces/${ws}/bots`, {
      method: "POST",
      json: { handle: "leaving", name: "Leaving", spec: { brain: { profile: "chat" } } },
    })) as { status: number; text: string; body: { id: string } };
    expect(made.status, made.text).toBe(201);
    await call(`/api/workspaces/${ws}/bots/${made.body.id}/install`, {
      method: "POST",
      json: { channel_id: channelId },
    });
    const bot = await getBot(booted.db.db, made.body.id);
    const channel = await getChannel(booted.db.db, channelId);
    if (!bot || !channel) throw new Error("no bot");
    let reached = () => {};
    const asked = new Promise<void>((resolve) => {
      reached = resolve;
    });
    let answer = () => {};
    hold = () => {
      reached();
      return new Promise<void>((resolve) => {
        answer = resolve;
      });
    };
    const by = { actor: { type: "user" as const, id: me }, meta: {} };
    const run = booted.bots.test(bot, channel, "think about it", by);
    await asked;
    expect((await call(`/api/workspaces/${ws}/bots/${bot.id}`, { method: "DELETE" })).status).toBe(
      204,
    );
    hold = async () => {};
    answer();
    await run;
    expect((await setBudget(mine)).spent_usd).toBeGreaterThan(before);
    const { slices } = (await call(`/api/workspaces/${ws}/usage?group_by=actor`)).body as {
      slices: { key: string }[];
    };
    expect(slices.map((one) => one.key)).toEqual([me]);
    await dropBudgets();
  }, 60_000);

  test("what Perch had to count itself says that it is an estimate", async () => {
    const slices = async () =>
      (
        (await call(`/api/workspaces/${ws}/usage?group_by=model`)).body as {
          slices: { key: string; calls: number; estimated_calls: number }[];
        }
      ).slices;
    const row = {
      workspaceId: ws,
      actorType: "user" as const,
      actorId: me,
      provider: "custom",
      modelId: "says-nothing",
      inputTokens: 10,
      outputTokens: 10,
      costUsd: 0,
      by: { actor: { type: "system" as const }, meta: {} },
    };
    await booted.modelGateway.record({ ...row, estimated: true });
    await booted.modelGateway.record(row);
    const found = await slices();
    expect(found.find((one) => one.key === "says-nothing")).toMatchObject({
      calls: 2,
      estimated_calls: 1,
    });
  }, 60_000);

  test("the total is the whole of it, however many slices there are", async () => {
    await booted.db.db.insert(schema.usageEvents).values(
      Array.from({ length: 250 }, () => ({
        workspaceId: ws,
        actorType: "user" as const,
        actorId: crypto.randomUUID(),
        provider: "custom",
        modelId: "gpt-4o",
        inputTokens: 1_000,
        outputTokens: 0,
        costUsd: "0.100000",
      })),
    );
    const by = async (group: string) =>
      (await call(`/api/workspaces/${ws}/usage?group_by=${group}`)).body as {
        total_usd: number;
        slices: unknown[];
        truncated: boolean;
      };
    const model = await by("model");
    const actor = await by("actor");
    expect(actor.slices).toHaveLength(200);
    expect(actor.truncated).toBe(true);
    expect(model.truncated).toBe(false);
    expect(model.total_usd).toBeGreaterThan(25);
    expect(actor.total_usd).toBe(model.total_usd);
  }, 60_000);
});

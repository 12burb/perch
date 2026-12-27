import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { schema } from "@perch/db";
import { eq } from "drizzle-orm";
import type { Booted } from "../src/boot.ts";
import { type RunningServer, serve } from "../src/server.ts";
import { bootTestApp } from "../src/testing.ts";
import { usageIfAsked } from "./fixtures/usage.ts";

/**
 * Task 3.10 (spec §5.4 "orchestrator tags specialists … fan-out (parallel; wait for all/first/
 * quorum) … orchestrator collects and posts the outcome"; §5.3 "orchestrator flag").
 *
 * The acceptance is the first test: an orchestrator splits a task across three specialists and
 * posts one answer. What is new here over task 2.7's fan-out is the three things the task line
 * names — the plan card in the thread, a share of the budget for each specialist, and one folded
 * answer at the end — plus the flag itself meaning something: a bot that is not an orchestrator is
 * refused.
 *
 * The model is a stub OpenAI-compatible endpoint that answers per bot, so what a bot "decides" is
 * fixed and the orchestration is what is under test. The orchestrator's first turn calls `fan_out`
 * for real; everything after that is Perch's.
 */

let booted: Booted;
let running: RunningServer;
let base = "";
let model: ReturnType<typeof Bun.serve> | null = null;
let modelUrl = "";
let ws = "";
let channel = "";
let robin = { cookie: "", id: "" };

/** What each bot does when it is asked: text, or a call to a tool. */
type Move = { after?: number } & (
  | { text: string; rest?: string }
  | { tool: string; args: unknown }
);
/** Per handle, the moves in order; the last one repeats once the list runs out. */
const MOVES = new Map<string, Move[]>();
/** Every request the model was sent, which is what a bot was told. */
const asked: string[] = [];

function completion(step: Move, body: unknown): Response {
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const send = (payload: unknown) =>
        controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(payload)}\n\n`));
      const head = { id: "1", object: "chat.completion.chunk", created: 1, model: "stub-1" };
      if ("text" in step) {
        send({
          ...head,
          choices: [{ index: 0, delta: { content: step.text }, finish_reason: null }],
        });
        if (step.rest) {
          await Bun.sleep(1_500);
          send({
            ...head,
            choices: [{ index: 0, delta: { content: step.rest }, finish_reason: null }],
          });
        }
      } else {
        send({
          ...head,
          choices: [
            {
              index: 0,
              delta: {
                tool_calls: [
                  {
                    index: 0,
                    id: "call_1",
                    type: "function",
                    function: { name: step.tool, arguments: JSON.stringify(step.args) },
                  },
                ],
              },
              finish_reason: null,
            },
          ],
        });
      }
      send({
        ...head,
        choices: [{ index: 0, delta: {}, finish_reason: "text" in step ? "stop" : "tool_calls" }],
        ...usageIfAsked(body, 100, 10),
      });
      controller.enqueue(new TextEncoder().encode("data: [DONE]\n\n"));
      controller.close();
    },
  });
  return new Response(stream, { headers: { "content-type": "text/event-stream" } });
}

beforeAll(async () => {
  model = Bun.serve({
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      if (url.pathname.endsWith("/models")) return Response.json({ data: [{ id: "stub-1" }] });
      if (!url.pathname.endsWith("/chat/completions")) return new Response("no", { status: 404 });
      const body = (await request.json()) as { messages: { role: string; content: unknown }[] };
      asked.push(JSON.stringify(body.messages));
      const system = body.messages.find((one) => one.role === "system");
      const handle = /writing @([a-z0-9_-]+)/.exec(String(system?.content ?? ""))?.[1] ?? "";
      const moves = MOVES.get(handle) ?? [{ text: "Nothing to add." }];
      const step = moves.length > 1 ? (moves.shift() ?? moves[0]) : moves[0];
      if (step?.after) await Bun.sleep(step.after);
      return completion(step ?? { text: "Nothing to add." }, body);
    },
  });
  modelUrl = `http://127.0.0.1:${model.port}/v1`;
  booted = await bootTestApp({});
  running = serve(booted, { port: 0, hostname: "127.0.0.1" });
  base = running.url;
}, 60_000);

afterAll(async () => {
  await running.stop();
  model?.stop(true);
});

function cookiesFrom(res: Response): string {
  return res.headers
    .getSetCookie()
    .map((one) => one.split(";")[0] ?? "")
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
  return { status: res.status, text, body: (text ? JSON.parse(text) : null) as unknown };
}

async function signUp(name: string, email: string) {
  const res = await fetch(`${base}/api/auth/sign-up/email`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: base },
    body: JSON.stringify({ name, email, password: "correct horse battery staple" }),
  });
  expect(res.status).toBe(200);
  const cookie = cookiesFrom(res);
  const me = (await call("/api/me", cookie)) as { body: { id: string } };
  return { cookie, id: me.body.id };
}

type Step = { handle: string; text: string; status: string; note?: string; budgetUsd?: number };
type Block = { type: string; text?: string; steps?: Step[] };
type MessageBody = {
  id: string;
  author_type: string;
  author_name: string | null;
  blocks: Block[];
};

const say = (text: string) =>
  call(`/api/workspaces/${ws}/channels/${channel}/messages`, robin.cookie, {
    method: "POST",
    json: { text },
  }) as Promise<{ status: number; body: MessageBody }>;

const thread = async (rootId: string) => {
  const res = (await call(`/api/workspaces/${ws}/messages/${rootId}/thread`, robin.cookie)) as {
    body: { messages: MessageBody[] };
  };
  return res.body.messages;
};

async function makeBot(
  handle: string,
  name: string,
  extra: { orchestrator?: boolean; tools?: string[]; budget?: Record<string, number> } = {},
) {
  const made = (await call(`/api/workspaces/${ws}/bots`, robin.cookie, {
    method: "POST",
    json: {
      handle,
      name,
      visibility: "workspace",
      ...(extra.orchestrator ? { orchestrator: true } : {}),
      budget: { dailyUsd: 5, perThreadUsd: 3, ...extra.budget },
      spec: {
        persona: `You are ${name}.`,
        brain: { profile: "Stub brain" },
        triggers: [{ on: "mention" }],
        tools: extra.tools ?? [],
      },
    },
  })) as { status: number; text: string; body: { id: string } };
  expect(made.status, made.text).toBe(201);
  expect(
    (
      await call(`/api/workspaces/${ws}/bots/${made.body.id}/install`, robin.cookie, {
        method: "POST",
        json: { channel_id: channel },
      })
    ).status,
  ).toBe(200);
  return made.body.id;
}

describe("orchestrators (task 3.10)", () => {
  test("a workspace with a brain, an orchestrator and three specialists", async () => {
    const stamp = Date.now();
    robin = await signUp("Robin", `robin-orch-${stamp}@perch.test`);
    const made = (await call("/api/workspaces", robin.cookie, {
      method: "POST",
      json: { name: "Orchestra" },
    })) as { body: { id: string } };
    ws = made.body.id;
    const room = (await call(`/api/workspaces/${ws}/channels`, robin.cookie, {
      method: "POST",
      json: { type: "public", name: "newsroom" },
    })) as { body: { id: string } };
    channel = room.body.id;

    const credential = (await call(`/api/workspaces/${ws}/credentials`, robin.cookie, {
      method: "POST",
      json: {
        provider: "custom",
        kind: "endpoint",
        scope: "workspace",
        label: "Stub",
        base_url: modelUrl,
      },
    })) as { body: { id: string } };
    expect(
      (
        await call(`/api/workspaces/${ws}/model-profiles`, robin.cookie, {
          method: "POST",
          json: {
            name: "Stub brain",
            provider: "custom",
            model_id: "gpt-4o-mini",
            credential_id: credential.body.id,
            default_for: "chat",
          },
        })
      ).status,
    ).toBe(201);

    await makeBot("birbus", "Birbus", { orchestrator: true, tools: ["fan_out"] });
    await makeBot("julius", "Julius");
    await makeBot("paige", "Paige");
    await makeBot("kimi", "Kimi");
    // Not an orchestrator, but asks to fan out anyway.
    await makeBot("hopeful", "Hopeful", { tools: ["fan_out"] });
  }, 60_000);

  test("the acceptance: an orchestrator splits a task across three specialists and posts one answer", async () => {
    MOVES.set("birbus", [
      {
        tool: "fan_out",
        args: {
          tasks: [
            { handle: "julius", text: "find what happened this week" },
            { handle: "paige", text: "draft the intro" },
            { handle: "kimi", text: "how many signups" },
          ],
          wait: "all",
        },
      },
      { text: "Here is the issue: Julius found the story, Paige wrote the intro, Kimi has 412." },
    ]);
    MOVES.set("julius", [{ text: "Julius: two launches and a merger." }]);
    MOVES.set("paige", [{ text: "Paige: a week that moved faster than it looked." }]);
    MOVES.set("kimi", [{ text: "Kimi: 412 signups, up 9%." }]);

    const asked = await say("<@birbus> put this week's issue together");
    expect(asked.status).toBe(201);
    await booted.bots.settled();
    const said = await thread(asked.body.id);

    // The plan card: one row per specialist, each with what it was asked and what it may spend.
    const plan = said.flatMap((row) => row.blocks).find((block) => block.type === "plan_card");
    expect(plan).toBeDefined();
    const steps = plan?.steps ?? [];
    expect(steps.map((step) => step.handle).sort()).toEqual(["julius", "kimi", "paige"]);
    expect(steps.every((step) => step.status === "done")).toBe(true);
    expect(steps.find((step) => step.handle === "kimi")?.note).toContain("412 signups");
    // The root's budget, split three ways: a third each, not first-come-first-served.
    for (const step of steps) expect(step.budgetUsd).toBeCloseTo(1, 1);

    // All three did the work, in the same thread, attributed.
    const names = said
      .filter((row) => row.author_type === "bot")
      .map((row) => row.author_name ?? "");
    expect(new Set(names)).toEqual(new Set(["Birbus", "Julius", "Paige", "Kimi"]));

    // And one answer, folded back by the orchestrator from what came back. It lands in the
    // placeholder the run opened with — above the plan and the tags, which are the working-out —
    // because that is where every bot's reply goes (spec §5.4 "edit a placeholder into the final
    // reply").
    const mine = said.filter((row) => row.author_name === "Birbus");
    const folded = mine.find((row) => (row.blocks[0]?.text ?? "").includes("Here is the issue"));
    expect(folded).toBeDefined();
    expect(folded?.blocks[0]?.text).toContain("412");
    // One answer, not three: the specialists' words are theirs, and Birbus wrote its own line.
    expect(
      mine.filter((row) => (row.blocks[0]?.text ?? "").includes("Here is the issue")),
    ).toHaveLength(1);
  }, 180_000);

  test("an answer that began before the wait is heard, and heard to its end", async () => {
    await makeBot("wren", "Wren", { tools: ["mention", "wait_for_replies"] });
    MOVES.set("wren", [
      { tool: "mention", args: { handle: "julius", text: "what happened this week?" } },
      // The model takes a moment to decide to wait, and by then Julius is already talking.
      { tool: "wait_for_replies", args: { handles: ["julius"] }, after: 700 },
      { text: "Passed on." },
    ]);
    MOVES.set("julius", [{ text: "Two launches", rest: " and a merger." }]);
    asked.length = 0;
    const started = performance.now();
    expect((await say("<@wren> ask Julius about the week")).status).toBe(201);
    await booted.bots.settled();
    const told = asked.at(-1) ?? "";
    expect(told).not.toContain("nobody answered in time");
    expect(told).toContain("@julius: Two launches and a merger.");
    expect(performance.now() - started).toBeLessThan(20_000);
  }, 120_000);

  test("a bot named beside another can wait for what that one answers", async () => {
    MOVES.set("wren", [
      { tool: "wait_for_replies", args: { handles: ["julius"] }, after: 400 },
      { text: "Heard." },
    ]);
    // It answers the same message, so it has begun before the wait does.
    MOVES.set("julius", [{ text: "Two launches", rest: " and a merger." }]);
    asked.length = 0;
    const started = performance.now();
    await say("<@wren> <@julius> what happened this week?");
    await booted.bots.settled();
    expect(asked.at(-1)).toContain("@julius: Two launches and a merger.");
    expect(performance.now() - started).toBeLessThan(20_000);
  }, 120_000);

  test("only an orchestrator may split a job; anybody else is told so", async () => {
    MOVES.set("hopeful", [
      {
        tool: "fan_out",
        args: { tasks: [{ handle: "julius", text: "do my job for me" }], wait: "all" },
      },
      { text: "I could not split that." },
    ]);
    MOVES.set("julius", [{ text: "Julius: this should not happen." }]);

    const asked = await say("<@hopeful> split this up");
    await booted.bots.settled();
    const said = await thread(asked.body.id);
    // No plan, and Julius was never asked: the flag is what decides, not the tool being present.
    expect(said.flatMap((row) => row.blocks).some((block) => block.type === "plan_card")).toBe(
      false,
    );
    expect(said.some((row) => row.author_name === "Julius")).toBe(false);
    expect(said.some((row) => row.author_name === "Hopeful")).toBe(true);
  }, 120_000);

  type ChainBody = {
    hops: { from_type: string; to_name: string; status: string }[];
    stopped: boolean;
  };
  const chain = async (rootId: string) =>
    (
      (await call(`/api/workspaces/${ws}/messages/${rootId}/chain`, robin.cookie)) as {
        body: ChainBody;
      }
    ).body;
  const spec = async (id: string, json: Record<string, unknown>) =>
    expect(
      (await call(`/api/workspaces/${ws}/bots/${id}`, robin.cookie, { method: "PATCH", json }))
        .status,
    ).toBe(200);
  /** What a bot's schedule, or its own words, put in the room rather than in a thread. */
  const inTheRoom = async (name: string) => {
    const page = (await call(
      `/api/workspaces/${ws}/channels/${channel}/messages`,
      robin.cookie,
    )) as { body: { messages: MessageBody[] } };
    return page.body.messages.filter((row) => row.author_name === name);
  };

  test("a job of nobody's is not split into tags that reach nobody", async () => {
    await makeBot("asleep", "Asleep");
    const silent = await makeBot("silent", "Silent");
    await spec(silent, { spec: { triggers: [{ on: "dm" }] } });
    const away = await makeBot("away", "Away");
    await call(`/api/workspaces/${ws}/bots/${away}/install/${channel}`, robin.cookie, {
      method: "DELETE",
    });
    const [asleep] = await booted.db.db
      .update(schema.bots)
      .set({ status: "paused" })
      .where(eq(schema.bots.handle, "asleep"))
      .returning();
    expect(asleep).toBeDefined();
    const handles = ["away", "silent", "asleep"];
    MOVES.set("birbus", [
      { tool: "fan_out", args: { tasks: handles.map((handle) => ({ handle, text: "go" })) } },
      { text: "Nobody is here." },
    ]);
    asked.length = 0;
    const at = performance.now();
    const root = (await say("<@birbus> split this")).body.id;
    await booted.bots.settled();
    expect(performance.now() - at).toBeLessThan(5_000);
    const told = asked.at(-1) ?? "";
    expect(told).toContain("@away did not: @away is not in this channel");
    expect(told).toContain("@silent did not: @silent does not answer when it is tagged");
    expect(told).toContain("@asleep did not: @asleep is switched off");
    expect((await thread(root)).map((row) => row.blocks[0]?.text)).toEqual([
      "<@birbus> split this",
      "Nobody is here.",
    ]);

    // The same for one at a time, and for waiting on somebody who is not here.
    MOVES.set("wren", [
      { tool: "mention", args: { handle: "away", text: "are you there?" } },
      { tool: "wait_for_replies", args: { handles: ["away"] } },
      { text: "Nobody." },
    ]);
    const again = performance.now();
    await say("<@wren> find out");
    await booted.bots.settled();
    expect(performance.now() - again).toBeLessThan(5_000);
    expect(asked.at(-1)).toContain("not tagged: @away is not in this channel");
  }, 120_000);

  test("a job in more pieces than the chain has hops is refused the rest, and nothing is paused", async () => {
    const handles = ["one", "two", "three", "four", "five", "six", "seven", "eight"];
    for (const handle of handles) {
      await makeBot(handle, handle);
      MOVES.set(handle, [{ text: `${handle} did it.` }]);
    }
    MOVES.set("birbus", [
      { tool: "fan_out", args: { tasks: handles.map((handle) => ({ handle, text: "go" })) } },
      { text: "Six of eight." },
    ]);
    asked.length = 0;
    const root = (await say("<@birbus> split this in eight")).body.id;
    await booted.bots.settled();
    const told = asked.find((one) => one.includes("@seven did not")) ?? "";
    for (const handle of handles.slice(0, 6))
      expect(told).toContain(`@${handle}: ${handle} did it.`);
    expect(told).toContain("@seven did not: this chain has taken its 6 hops");
    expect(told).toContain("@eight did not: this chain has taken its 6 hops");
    const { hops, stopped } = await chain(root);
    expect(stopped).toBe(false);
    expect(hops.map((hop) => hop.status)).toEqual(Array.from({ length: 7 }, () => "done"));
    const steps = (await thread(root))
      .flatMap((row) => row.blocks)
      .flatMap((one) => one.steps ?? []);
    expect(steps.map((step) => step.status)).toEqual(Array.from({ length: 6 }, () => "done"));
  }, 120_000);

  test("what one tag took is not there for another made at the same moment", async () => {
    const pair = await makeBot("pair", "Pair", { tools: ["mention"], budget: { maxHops: 1 } });
    const code = `export default bot({
      async onMessage(event, perch) {
        const said = await Promise.all(
          ["one", "two"].map((handle) => perch.mention({ handle, text: "go" })),
        );
        // Without the at signs: naming somebody in an answer is a tag of its own.
        return said.join("; ").replaceAll("@", "");
      },
    });`;
    await booted.db.db.update(schema.bots).set({ code }).where(eq(schema.bots.id, pair));
    const root = (await say("<@pair> ask them both")).body.id;
    await booted.bots.settled();
    const said = (await thread(root)).map((row) => row.blocks[0]?.text ?? "");
    expect(said).toContain("tagged one (hop 2); not tagged: this chain has taken its 1 hops");
    // Whoever is told that it tagged somebody did.
    expect(said).toContain("one did it.");
    expect((await chain(root)).stopped).toBe(false);
  }, 60_000);

  test("a bot woken by its schedule can split the job, on its own budget", async () => {
    const morning = [{ on: "schedule", cron: "0 9 * * *", prompt: "The morning report." }];
    const herald = await makeBot("herald", "Herald", {
      orchestrator: true,
      budget: { perThreadUsd: 0.9 },
    });
    await spec(herald, {
      spec: { brain: { profile: "Stub brain" }, triggers: morning, tools: ["fan_out"] },
    });
    const pieces = ["julius", "paige"].map((handle) => ({ handle, text: "your piece" }));
    MOVES.set("herald", [
      { tool: "fan_out", args: { tasks: pieces } },
      { text: "The morning report: both pieces are in." },
    ]);
    MOVES.set("julius", [{ text: "Julius: two launches." }]);
    MOVES.set("paige", [{ text: "Paige: an intro." }]);
    await booted.bots.runScheduled({ botId: herald, index: 0 });
    await booted.bots.settled();
    const [root, ...others] = await inTheRoom("Herald");
    expect(others).toEqual([]);
    expect(root?.blocks[0]?.text).toBe("The morning report: both pieces are in.");
    const under = await thread(root?.id ?? "");
    const steps = under.flatMap((row) => row.blocks).flatMap((one) => one.steps ?? []);
    expect(steps.map((step) => step.status)).toEqual(["done", "done"]);
    // Half each of what is left of the Herald's own 0.90, whatever the other two may spend.
    for (const step of steps) expect(step.budgetUsd).toBeCloseTo(0.4, 1);
    expect(under.some((row) => row.blocks[0]?.text === "Julius: two launches.")).toBe(true);
    const { hops } = await chain(root?.id ?? "");
    expect(hops.map((hop) => [hop.from_type, hop.to_name])).toEqual([
      ["system", "Herald"],
      ["bot", "Julius"],
      ["bot", "Paige"],
    ]);

    // One that is code has said nothing yet when it tags somebody: the tag is where its thread begins.
    const clock = await makeBot("clock", "Clock", { tools: ["mention"] });
    await spec(clock, { spec: { triggers: morning, tools: ["mention"] } });
    const code = `export default bot({
      async onSchedule(event, perch) {
        await perch.mention({ handle: "julius", text: "good morning" });
      },
    });`;
    await booted.db.db.update(schema.bots).set({ code }).where(eq(schema.bots.id, clock));
    await booted.bots.runScheduled({ botId: clock, index: 0 });
    await booted.bots.settled();
    const [tag] = await inTheRoom("Clock");
    expect(tag?.blocks[0]?.text).toBe("<@julius> good morning");
    expect((await thread(tag?.id ?? "")).at(-1)?.blocks[0]?.text).toBe("Julius: two launches.");
    expect((await chain(tag?.id ?? "")).hops.map((hop) => hop.to_name)).toEqual([
      "Clock",
      "Julius",
    ]);
  }, 120_000);

  test("a thread a schedule began, once paused, is its bot's owner's to look at", async () => {
    const lone = await makeBot("lone", "Lone", { budget: { perThreadUsd: 0.000001 } });
    const triggers = [{ on: "schedule", cron: "0 9 * * *", prompt: "Good morning." }];
    await spec(lone, { spec: { brain: { profile: "Stub brain" }, triggers, tools: [] } });
    MOVES.set("lone", [{ text: "<@julius> have a look" }]);
    await booted.bots.runScheduled({ botId: lone, index: 0 });
    await booted.bots.settled();
    const [root] = await inTheRoom("Lone");
    expect((await chain(root?.id ?? "")).stopped).toBe(true);
    const items = await booted.db.db
      .select()
      .from(schema.inboxItems)
      .where(eq(schema.inboxItems.refId, root?.id ?? ""));
    expect(items.map((item) => [item.kind, item.userId])).toEqual([["chain", robin.id]]);
  }, 60_000);

  test("what a bot has set aside for itself leaves something for those it asks", async () => {
    // One answer of its own may cost all that the thread may.
    const all = { perRunUsd: 0.4, perThreadUsd: 0.4 };
    await makeBot("head", "Head", { orchestrator: true, tools: ["fan_out"], budget: all });
    await makeBot("middle", "Middle", { tools: ["mention", "wait_for_replies"], budget: all });
    MOVES.set("head", [
      { tool: "fan_out", args: { tasks: [{ handle: "middle", text: "your piece" }] } },
      { text: "It is all here." },
    ]);
    MOVES.set("middle", [
      { tool: "mention", args: { handle: "julius", text: "a fact, please" } },
      { tool: "wait_for_replies", args: { handles: ["julius"] } },
      { text: "Middle: with a fact." },
    ]);
    MOVES.set("julius", [{ text: "Julius: a fact." }]);
    const root = (await say("<@head> get it done")).body.id;
    await booted.bots.settled();
    const said = (await thread(root)).map((row) => row.blocks[0]?.text ?? "");
    expect(said).toContain("Julius: a fact.");
    expect(said).toContain("Middle: with a fact.");
    expect((await chain(root)).hops.map((hop) => hop.to_name)).toEqual([
      "Head",
      "Middle",
      "Julius",
    ]);
  }, 90_000);

  test("a bot that answers to a word is tagged with a text that has it", async () => {
    const id = await makeBot("shipper", "Shipper");
    await spec(id, {
      spec: { brain: { profile: "Stub brain" }, triggers: [{ on: "keyword", match: "release" }] },
    });
    MOVES.set("shipper", [{ text: "Shipped." }]);
    const code = (text: string) => `export default bot({
      async onMessage(event, perch) {
        return (await perch.mention({ handle: "shipper", text: "${text}" })).replaceAll("@", "");
      },
    });`;
    const asker = await makeBot("asker", "Asker", { tools: ["mention"] });
    for (const [text, answer] of [
      ["the release is ready", "tagged shipper (hop 2)"],
      ["good morning", "not tagged: shipper does not answer when it is tagged"],
    ] as const) {
      await booted.db.db
        .update(schema.bots)
        .set({ code: code(text) })
        .where(eq(schema.bots.id, asker));
      const root = (await say("<@asker> go")).body.id;
      await booted.bots.settled();
      expect((await thread(root)).map((row) => row.blocks[0]?.text ?? "")).toContain(answer);
    }
  }, 60_000);

  test("a code bot's scheduled answer begins its thread on its own budget", async () => {
    const crier = await makeBot("crier", "Crier", { budget: { maxHops: 1 } });
    const triggers = [{ on: "schedule", cron: "0 9 * * *", prompt: "Good morning." }];
    await spec(crier, { spec: { triggers } });
    const code = `export default bot({ onSchedule() { return "<@julius> and <@paige>"; } });`;
    await booted.db.db.update(schema.bots).set({ code }).where(eq(schema.bots.id, crier));
    await booted.bots.runScheduled({ botId: crier, index: 0 });
    await booted.bots.settled();
    const [root] = await inTheRoom("Crier");
    const { hops, stopped } = await chain(root?.id ?? "");
    expect(hops.map((hop) => [hop.from_type, hop.to_name])).toEqual([
      ["system", "Crier"],
      ["bot", expect.stringMatching(/Julius|Paige/)],
    ]);
    // Its one hop, and not the six of the bot it named.
    expect(stopped).toBe(true);
  }, 60_000);
});

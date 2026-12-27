import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { schema } from "@perch/db";
import { catalog, hubCounts } from "@perch/hub";
import { eq } from "drizzle-orm";
import type { Booted } from "../src/boot.ts";
import { type RunningServer, serve } from "../src/server.ts";
import { bootTestApp } from "../src/testing.ts";
import { usageIfAsked } from "./fixtures/usage.ts";

/**
 * The Hub (task 4.12).
 *
 * The acceptance is the last test here: a bot installed from the Hub — not made in the Forge, not
 * seeded by the demo — answers when it is spoken to. Everything above it is the index itself and
 * the three other kinds, because an index that lists something it cannot install is worse than no
 * index at all.
 *
 * The model is the same stub OpenAI-compatible endpoint the bot tests use, so what is covered is
 * the whole lane: the Hub's install, the vault, the gateway, and the reply in the thread.
 */

let booted: Booted;
let running: RunningServer;
let base = "";
let model: ReturnType<typeof Bun.serve> | null = null;
let modelUrl = "";
let ws = "";
let channel = "";
const robin = { cookie: "", id: "" };
const reply = "Here is what happened today, briefly.";

beforeAll(async () => {
  model = Bun.serve({
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      if (url.pathname.endsWith("/models")) return Response.json({ data: [{ id: "stub-1" }] });
      if (!url.pathname.endsWith("/chat/completions")) return new Response("no", { status: 404 });
      const body = await request.json();
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          const send = (payload: unknown) =>
            controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(payload)}\n\n`));
          send({
            id: "1",
            object: "chat.completion.chunk",
            created: 1,
            model: "stub-1",
            choices: [{ index: 0, delta: { content: reply }, finish_reason: null }],
          });
          send({
            id: "1",
            object: "chat.completion.chunk",
            created: 1,
            model: "stub-1",
            choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
            ...usageIfAsked(body, 80, 12),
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
  return { status: res.status, body: (text ? JSON.parse(text) : null) as never };
}

type HubItemBody = { kind: string; id: string; name: string; installs: string; tags: string[] };
type HubListBody = { items: HubItemBody[]; counts: Record<string, number> };
type InstallBody = {
  item: HubItemBody;
  installed: boolean;
  detail: string;
  href?: string;
  bot_id?: string;
  project_id?: string;
};
type MessageBody = {
  id: string;
  author_type: string;
  author_id: string;
  blocks: { type: string; text?: string }[];
};

const install = (json: Record<string, unknown>) =>
  call(`/api/workspaces/${ws}/hub/install`, robin.cookie, { method: "POST", json }) as Promise<{
    status: number;
    body: InstallBody;
  }>;

describe("the Hub (task 4.12)", () => {
  test("a workspace, a channel and a brain to answer with", async () => {
    const stamp = Date.now();
    const signUp = await fetch(`${base}/api/auth/sign-up/email`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: base },
      body: JSON.stringify({
        name: "Robin",
        email: `robin-hub-${stamp}@perch.test`,
        password: "correct horse battery staple",
      }),
    });
    expect(signUp.status).toBe(200);
    robin.cookie = cookiesFrom(signUp);
    const made = await call("/api/workspaces", robin.cookie, {
      method: "POST",
      json: { name: "Hub Nest" },
    });
    ws = (made.body as { id: string }).id;
    const created = await call(`/api/workspaces/${ws}/channels`, robin.cookie, {
      method: "POST",
      json: { type: "public", name: "newsroom" },
    });
    channel = (created.body as { id: string }).id;

    const credential = await call(`/api/workspaces/${ws}/credentials`, robin.cookie, {
      method: "POST",
      json: {
        provider: "custom",
        kind: "endpoint",
        scope: "workspace",
        label: "Stub",
        base_url: modelUrl,
      },
    });
    expect(credential.status).toBe(201);
    const profile = await call(`/api/workspaces/${ws}/model-profiles`, robin.cookie, {
      method: "POST",
      json: {
        name: "Stub brain",
        provider: "custom",
        model_id: "stub-1",
        credential_id: (credential.body as { id: string }).id,
        default_for: "chat",
      },
    });
    expect(profile.status).toBe(201);
  }, 60_000);

  test("the index is the whole index, and it filters", async () => {
    const all = (await call("/api/hub", robin.cookie)) as { status: number; body: HubListBody };
    expect(all.status).toBe(200);
    expect(all.body.items.length).toBe(catalog().length);
    expect(all.body.counts).toEqual(hubCounts());

    const bots = (await call("/api/hub?kind=bot", robin.cookie)) as { body: HubListBody };
    expect(bots.body.items.every((one) => one.kind === "bot")).toBe(true);
    // The counts are the index's, not the page's: a filter does not change what there is.
    expect(bots.body.counts).toEqual(hubCounts());

    const found = (await call("/api/hub?q=github", robin.cookie)) as { body: HubListBody };
    expect(found.body.items.some((one) => one.id === "github")).toBe(true);
  });

  test("a stranger does not get the index", async () => {
    const res = await fetch(`${base}/api/hub`);
    expect(res.status).toBe(403);
  });

  test("a connector says where to go rather than pretending to connect", async () => {
    const res = await install({ kind: "connector", id: "github" });
    expect(res.status).toBe(200);
    expect(res.body.installed).toBe(false);
    expect(res.body.href).toContain("connect=github");
    expect(res.body.detail).toContain("token");
  });

  test("a template becomes a project", async () => {
    const res = await install({ kind: "template", id: "bun-api", name: "Hub Stack" });
    expect(res.status).toBe(200);
    expect(res.body.installed).toBe(true);
    expect(res.body.project_id).toBeTruthy();
    const project = await call(
      `/api/workspaces/${ws}/projects/${res.body.project_id}`,
      robin.cookie,
    );
    expect(project.status).toBe(200);
    expect((project.body as { name: string }).name).toBe("Hub Stack");
  }, 120_000);

  test("something the index does not have is a 404, not an empty install", async () => {
    expect((await install({ kind: "bot", id: "not-a-template" })).status).toBe(404);
  });

  test("a skill needs a bot to go on", async () => {
    const res = await install({ kind: "skill", id: "headline-brief" });
    expect(res.status).toBe(422);
  });

  test("a bot installs from the Hub into the workspace, and answers", async () => {
    const res = await install({ kind: "bot", id: "grok-newsroom", channel });
    expect(res.status).toBe(200);
    expect(res.body.installed).toBe(true);
    expect(res.body.item.name).toBe("Grok Newsroom");
    expect(res.body.bot_id).toBeTruthy();
    expect(res.body.detail).toContain("#newsroom");

    // It is in the channel, so a mention reaches it without a second trip through the Forge.
    const question = (await call(
      `/api/workspaces/${ws}/channels/${channel}/messages`,
      robin.cookie,
      {
        method: "POST",
        json: { text: "<@grok> what happened today?" },
      },
    )) as { status: number; body: MessageBody };
    expect(question.status).toBe(201);
    await booted.bots.settled();

    const thread = (await call(
      `/api/workspaces/${ws}/messages/${question.body.id}/thread`,
      robin.cookie,
    )) as { body: { messages: MessageBody[] } };
    const answer = thread.body.messages.find((one) => one.author_type === "bot");
    expect(answer?.author_id).toBe(res.body.bot_id);
    expect(answer?.blocks[0]?.text).toBe(reply);
  }, 120_000);

  test("installing the same bot twice is not a second bot", async () => {
    const again = await install({ kind: "bot", id: "grok-newsroom" });
    expect(again.status).toBe(200);
    expect(again.body.installed).toBe(false);
    expect(again.body.detail).toContain("already");
    const bots = (await call(`/api/workspaces/${ws}/bots`, robin.cookie)) as {
      body: { bots: { handle: string }[] };
    };
    expect(bots.body.bots.filter((one) => one.handle === "grok").length).toBe(1);
  });

  type BotBody = {
    id: string;
    handle: string;
    channels: string[];
    spec: { brain?: { profile?: string } };
  };
  const botCalled = async (handle: string): Promise<BotBody | undefined> =>
    (
      (await call(`/api/workspaces/${ws}/bots`, robin.cookie)) as { body: { bots: BotBody[] } }
    ).body.bots.find((one) => one.handle === handle);

  test("an install that cannot be finished leaves nothing, and one that is asked again goes on", async () => {
    const missing = await install({ kind: "bot", id: "12birb-editor", channel: ws });
    expect(missing.status).toBe(404);
    expect(await botCalled("editor")).toBeUndefined();
    const room = (
      (await call(`/api/workspaces/${ws}/channels`, robin.cookie, {
        method: "POST",
        json: { type: "public", name: "closed" },
      })) as { body: { id: string } }
    ).body.id;
    await booted.db.db
      .update(schema.channels)
      .set({ archivedAt: new Date() })
      .where(eq(schema.channels.id, room));
    expect((await install({ kind: "bot", id: "12birb-editor", channel: room })).status).toBe(409);
    expect(await botCalled("editor")).toBeUndefined();

    // Here already, in no channel: the one that is named now is what there is to do.
    expect((await install({ kind: "bot", id: "12birb-editor" })).body.installed).toBe(true);
    expect((await botCalled("editor"))?.channels).toEqual([]);
    const joined = await install({ kind: "bot", id: "12birb-editor", channel });
    expect(joined.body.installed).toBe(true);
    expect(joined.body.detail).toContain("#newsroom");
    expect((await botCalled("editor"))?.channels).toEqual([channel]);
    const again = await install({ kind: "bot", id: "12birb-editor", channel });
    expect(again.body).toMatchObject({ installed: false });
  });

  test("a bot is on the provider its template names, or says which brain it is on", async () => {
    // Helpdesk is written for OpenAI and does as well on another: it says what it got.
    const helpdesk = await install({ kind: "bot", id: "gpt-helpdesk" });
    expect(helpdesk.body.detail).toContain("Stub brain (custom)");
    expect((await botCalled("helpdesk"))?.spec.brain).toBeUndefined();

    // Nor does an installer's own key pay for a bot that everybody talks to, unless they say so.
    const own = (await call(`/api/workspaces/${ws}/credentials`, robin.cookie, {
      method: "POST",
      json: {
        provider: "anthropic",
        kind: "api_key",
        scope: "user",
        label: "Mine",
        secret: "sk-x",
      },
    })) as { status: number; body: { id: string } };
    expect(own.status).toBe(201);
    const mine = await call(`/api/workspaces/${ws}/model-profiles`, robin.cookie, {
      method: "POST",
      json: {
        name: "My Claude",
        provider: "anthropic",
        model_id: "claude-test",
        credential_id: own.body.id,
      },
    });
    expect(mine.status).toBe(201);
    const reviewer = await install({ kind: "bot", id: "claude-reviewer" });
    expect(reviewer.body.detail).toContain("Stub brain (custom)");

    // What Local Llama says of itself is only true on a local model.
    const refused = await install({ kind: "bot", id: "local-llama" });
    expect(refused.status).toBe(409);
    expect(JSON.stringify(refused.body)).toContain("ollama");
    expect(await botCalled("llama")).toBeUndefined();
    const brain = (json: object) =>
      call(`/api/workspaces/${ws}/model-profiles`, robin.cookie, {
        method: "POST",
        json: { provider: "ollama", ...json },
      });
    // One that embeds does not chat.
    await brain({ name: "Embedder", model_id: "embed-test", default_for: "embedding" });
    expect((await install({ kind: "bot", id: "local-llama" })).status).toBe(409);
    expect((await brain({ name: "Own machine", model_id: "llama-test" })).status).toBe(201);
    const made = await install({ kind: "bot", id: "local-llama" });
    expect(made.status).toBe(200);
    expect(made.body.detail).toContain("Own machine (ollama)");
    const llama = await botCalled("llama");
    expect(llama?.spec.brain).toEqual({ profile: "Own machine" });

    // Nor does the Hub put one in a channel that has come to run on another brain.
    const { brain: _own, ...rest } = llama?.spec ?? {};
    const patched = (spec: object) =>
      call(`/api/workspaces/${ws}/bots/${llama?.id}`, robin.cookie, {
        method: "PATCH",
        json: { spec },
      });
    expect((await patched(rest)).status).toBe(200);
    const elsewhere = await install({ kind: "bot", id: "local-llama", channel });
    expect(elsewhere.status).toBe(409);
    expect(JSON.stringify(elsewhere.body)).toContain("Stub brain (custom)");
    expect((await botCalled("llama"))?.channels).toEqual([]);
    expect((await patched(llama?.spec ?? {})).status).toBe(200);
    expect((await install({ kind: "bot", id: "local-llama", channel })).body.installed).toBe(true);
  });

  test("a skill goes onto a bot that already exists, and it keeps what it had", async () => {
    const before = (await call(`/api/workspaces/${ws}/bots`, robin.cookie)) as {
      body: { bots: { id: string; handle: string }[] };
    };
    const grok = before.body.bots.find((one) => one.handle === "grok");
    expect(grok).toBeDefined();
    // Grok already carries its own skill, so this one is the interesting case: the same skill
    // arriving twice must not double up.
    const twice = await install({ kind: "skill", id: "headline-brief", bot: "grok" });
    expect(twice.status).toBe(200);
    expect(twice.body.installed).toBe(false);
    const bot = (await call(`/api/workspaces/${ws}/bots/${grok?.id}`, robin.cookie)) as {
      body: { spec: { persona: string; skills?: { name: string }[] } };
    };
    expect(bot.body.spec.skills?.map((one) => one.name)).toEqual(["headline-brief"]);
    expect(bot.body.spec.persona.length).toBeGreaterThan(10);
  });

  test("a skill onto a bot that is not here is a 404", async () => {
    expect((await install({ kind: "skill", id: "headline-brief", bot: "nobody" })).status).toBe(
      404,
    );
  });
});

/**
 * Code review (ADR-0176): the Hub is a front door to the same rules the Forge keeps — a bot the
 * whole workspace can talk to is an admin's to make, it goes only into a channel its installer is
 * in, and a skill changes only a bot its installer may change.
 */
describe("the Hub keeps the Forge's rules", () => {
  const wren = { cookie: "", id: "" };
  let secret = "";
  let wrensBot = "";

  const installAs = (cookie: string, json: Record<string, unknown>) =>
    call(`/api/workspaces/${ws}/hub/install`, cookie, { method: "POST", json }) as Promise<{
      status: number;
      body: InstallBody;
    }>;

  test("a member, a private channel of theirs, and a private bot of theirs", async () => {
    const stamp = Date.now();
    const signUp = await fetch(`${base}/api/auth/sign-up/email`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: base },
      body: JSON.stringify({
        name: "Wren",
        email: `wren-hub-${stamp}@perch.test`,
        password: "correct horse battery staple",
      }),
    });
    expect(signUp.status).toBe(200);
    wren.cookie = cookiesFrom(signUp);
    const invite = (await call(`/api/workspaces/${ws}/invites`, robin.cookie, {
      method: "POST",
      json: { email: `wren-hub-${stamp}@perch.test`, role: "member" },
    })) as { body: { accept_url: string } };
    const token = invite.body.accept_url.split("/invite/")[1] ?? "";
    expect(
      (await call(`/api/invites/${token}/accept`, wren.cookie, { method: "POST" })).status,
    ).toBe(200);
    const made = (await call(`/api/workspaces/${ws}/channels`, wren.cookie, {
      method: "POST",
      json: { type: "private", name: "wren-only" },
    })) as { status: number; body: { id: string } };
    expect(made.status).toBe(201);
    secret = made.body.id;
    const bot = (await call(`/api/workspaces/${ws}/bots`, wren.cookie, {
      method: "POST",
      json: { handle: "wrens-own", name: "Wren's own" },
    })) as { status: number; body: { id: string } };
    expect(bot.status).toBe(201);
    wrensBot = bot.body.id;
  });

  test("a member cannot make a bot the whole workspace talks to", async () => {
    const res = await installAs(wren.cookie, { kind: "bot", id: "grok-newsroom" });
    expect(res.status).toBe(403);
  });

  test("a bot goes only into a channel its installer can see", async () => {
    const res = await installAs(robin.cookie, {
      kind: "bot",
      id: "claude-reviewer",
      channel: secret,
    });
    expect(res.status).toBe(404);
  });

  test("a skill changes only a bot its installer may change", async () => {
    // Robin's shared bot: Wren may talk to it, not rewrite it.
    const shared = await installAs(wren.cookie, {
      kind: "skill",
      id: "headline-brief",
      bot: "grok",
    });
    expect(shared.status).toBe(403);
    // Wren's private bot does not exist as far as Robin is concerned, owner or not.
    const hidden = await installAs(robin.cookie, {
      kind: "skill",
      id: "headline-brief",
      bot: "wrens-own",
    });
    expect(hidden.status).toBe(404);
    const unchanged = (await call(`/api/workspaces/${ws}/bots/${wrensBot}`, wren.cookie)) as {
      body: { spec: { skills?: unknown[] } };
    };
    expect(unchanged.body.spec.skills ?? []).toEqual([]);
    // Her own bot is hers to teach.
    const own = await installAs(wren.cookie, {
      kind: "skill",
      id: "headline-brief",
      bot: "wrens-own",
    });
    expect(own.status).toBe(200);
    expect(own.body.installed).toBe(true);
  });
});

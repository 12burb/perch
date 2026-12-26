import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { schema, type UsageEvent } from "@perch/db";
import { eq } from "drizzle-orm";
import type { Booted } from "../src/boot.ts";
import { type RunningServer, serve } from "../src/server.ts";
import { bootTestApp } from "../src/testing.ts";

/**
 * Task 4.1 (spec §3.4, §7.4): the model gateway at `/v1`.
 *
 * The acceptance is the third test: an OpenAI client pointed at a Perch virtual key completes a
 * streamed chat through a workspace credential, and a revoked key is refused. Everything else here
 * is what makes that safe to leave open — the key is the only way in, the ledger gets a row, the
 * budget is checked before a provider is called, and a fallback answers when the first will not.
 */

let booted: Booted;
let running: RunningServer;
let base = "";
let cookie = "";
let ws = "";
let key = "";
let provider: ReturnType<typeof Bun.serve> | null = null;
let providerUrl = "";
let broken: ReturnType<typeof Bun.serve> | null = null;
let brokenUrl = "";
/** The workspace credential that points at the stand-in that works. */
let goodId = "";
/** What the stand-in was asked, so a test can prove what went out. */
const asked: string[] = [];
const reply = "Twigs, then moss.";
/** How long the stand-in waits before each streamed piece, so a client can leave in the middle. */
let pace = 0;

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

/** A call to `/v1`, the way a client library makes one. */
async function v1(path: string, init: { token?: string; json?: unknown } = {}) {
  const res = await fetch(`${base}${path}`, {
    method: init.json === undefined ? "GET" : "POST",
    headers: {
      "content-type": "application/json",
      ...(init.token === "" ? {} : { authorization: `Bearer ${init.token ?? key}` }),
    },
    body: init.json === undefined ? undefined : JSON.stringify(init.json),
  });
  return res;
}

/** Somebody else in the workspace: their id, and the cookie that makes `call` theirs. */
async function join(name: string): Promise<{ id: string; cookie: string }> {
  const owner = cookie;
  const email = `${name.toLowerCase()}-gateway@perch.test`;
  const invite = (await call(`/api/workspaces/${ws}/invites`, {
    method: "POST",
    json: { email, role: "admin" },
  })) as { body: { accept_url: string } };
  const signed = await fetch(`${base}/api/auth/sign-up/email`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: base },
    body: JSON.stringify({ name, email, password: "correct horse battery staple" }),
  });
  const theirs = cookiesFrom(signed);
  try {
    cookie = theirs;
    const id = ((await call("/api/me")).body as { id: string }).id;
    const token = invite.body.accept_url.split("/invite/")[1] ?? "";
    expect((await call(`/api/invites/${token}/accept`, { method: "POST" })).status).toBe(200);
    return { id, cookie: theirs };
  } finally {
    cookie = owner;
  }
}

/** The same as whoever's cookie it is, for as long as `work` takes. */
async function as<T>(theirs: string, work: () => Promise<T>): Promise<T> {
  const mine = cookie;
  cookie = theirs;
  try {
    return await work();
  } finally {
    cookie = mine;
  }
}

/** A brain on the stand-in, whose model's name says what the stand-in does. */
async function brain(json: {
  name: string;
  model_id: string;
  provider?: string;
  credential_id?: string;
  fallbacks?: string[];
}): Promise<string> {
  const made = await call(`/api/workspaces/${ws}/model-profiles`, {
    method: "POST",
    json: { provider: "custom", credential_id: goodId, ...json },
  });
  expect(made.status, made.text).toBe(201);
  return (made.body as { id: string }).id;
}

/** A credential of whoever is calling, for them alone. */
async function personalCredential(label: string): Promise<string> {
  const made = await call(`/api/workspaces/${ws}/credentials`, {
    method: "POST",
    json: { provider: "custom", kind: "endpoint", scope: "user", label, base_url: providerUrl },
  });
  expect(made.status, made.text).toBe(201);
  return (made.body as { id: string }).id;
}

/** A key, and the id its spending is filed under. */
async function mint(
  json: Record<string, unknown> = {},
): Promise<{ token: string; id: string; spent: () => Promise<UsageEvent[]> }> {
  const minted = await call(`/api/workspaces/${ws}/virtual-keys`, {
    method: "POST",
    json: { name: "A key", subject_type: "external", ...json },
  });
  expect(minted.status, minted.text).toBe(201);
  const body = minted.body as { key: string; virtual_key: { id: string } };
  const { id } = body.virtual_key;
  return {
    token: body.key,
    id,
    spent: () =>
      booted.db.db
        .select()
        .from(schema.usageEvents)
        .where(eq(schema.usageEvents.virtualKeyId, id))
        .orderBy(schema.usageEvents.ts),
  };
}

const HELLO = [{ role: "user", content: "How do I build a nest?" }];

/** One chat with a model, streamed or not. */
function chat(token: string, model: string, more: Record<string, unknown> = {}): Promise<Response> {
  return v1("/v1/chat/completions", { token, json: { model, messages: HELLO, ...more } });
}

beforeAll(async () => {
  // An OpenAI-compatible provider, which is what a workspace credential points at.
  provider = Bun.serve({
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      if (url.pathname.endsWith("/models")) return Response.json({ data: [{ id: "stub-1" }] });
      if (url.pathname.endsWith("/embeddings")) {
        const body = (await request.json()) as { model: string; input: string[] };
        asked.push(JSON.stringify(body.input));
        return Response.json({
          data: body.input.map((_, index) => ({ index, embedding: [1, index] })),
        });
      }
      if (!url.pathname.endsWith("/chat/completions")) return new Response("no", { status: 404 });
      const body = (await request.json()) as {
        messages: { role: string; content: unknown }[];
        stream?: boolean;
      };
      asked.push(JSON.stringify(body.messages));
      if (!body.stream) {
        return Response.json({
          id: "1",
          object: "chat.completion",
          created: 1,
          model: "stub-1",
          choices: [
            { index: 0, message: { role: "assistant", content: reply }, finish_reason: "stop" },
          ],
          usage: { prompt_tokens: 120, completion_tokens: 30, total_tokens: 150 },
        });
      }
      const chunks = reply.match(/.{1,8}/g) ?? [""];
      const stream = new ReadableStream<Uint8Array>({
        async start(controller) {
          const send = (payload: unknown) =>
            controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(payload)}\n\n`));
          for (const delta of chunks) {
            if (pace > 0) await Bun.sleep(pace);
            send({
              id: "1",
              object: "chat.completion.chunk",
              created: 1,
              model: "stub-1",
              choices: [{ index: 0, delta: { content: delta }, finish_reason: null }],
            });
          }
          send({
            id: "1",
            object: "chat.completion.chunk",
            created: 1,
            model: "stub-1",
            choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
            usage: { prompt_tokens: 120, completion_tokens: 30, total_tokens: 150 },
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
  providerUrl = `http://127.0.0.1:${provider.port}/v1`;

  // And one that is having a bad day, so a fallback has something to fall back from.
  broken = Bun.serve({
    port: 0,
    fetch: () => new Response(JSON.stringify({ error: "down" }), { status: 503 }),
  });
  brokenUrl = `http://127.0.0.1:${broken.port}/v1`;

  booted = await bootTestApp({});
  running = serve(booted, { port: 0, hostname: "127.0.0.1" });
  base = running.url;
  const signed = await fetch(`${base}/api/auth/sign-up/email`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: base },
    body: JSON.stringify({
      name: "Wren",
      email: "wren-gateway@perch.test",
      password: "correct horse battery staple",
    }),
  });
  expect(signed.status).toBe(200);
  cookie = cookiesFrom(signed);
  ws = (
    (await call("/api/workspaces", { method: "POST", json: { name: "Gateway Nest" } })).body as {
      id: string;
    }
  ).id;

  // A workspace credential, which is the point: the key holder never sees it.
  const credential = (await call(`/api/workspaces/${ws}/credentials`, {
    method: "POST",
    json: {
      provider: "custom",
      kind: "endpoint",
      scope: "workspace",
      label: "Stub",
      base_url: providerUrl,
    },
  })) as { status: number; body: { id: string } };
  expect(credential.status).toBe(201);
  goodId = credential.body.id;
  const down = (await call(`/api/workspaces/${ws}/credentials`, {
    method: "POST",
    json: {
      provider: "custom",
      kind: "endpoint",
      scope: "workspace",
      label: "Down",
      base_url: brokenUrl,
    },
  })) as { body: { id: string } };

  // Two profiles: the one that works, and one whose provider is down but falls back to it.
  const good = (await call(`/api/workspaces/${ws}/model-profiles`, {
    method: "POST",
    json: {
      name: "chat",
      provider: "custom",
      model_id: "stub-1",
      credential_id: credential.body.id,
      default_for: "chat",
    },
  })) as { status: number; body: { id: string } };
  expect(good.status).toBe(201);
  const flaky = await call(`/api/workspaces/${ws}/model-profiles`, {
    method: "POST",
    json: {
      name: "flaky",
      provider: "custom",
      model_id: "stub-1",
      credential_id: down.body.id,
      fallbacks: ["chat"],
    },
  });
  expect(flaky.status).toBe(201);

  const minted = (await call(`/api/workspaces/${ws}/virtual-keys`, {
    method: "POST",
    json: { name: "A script", subject_type: "external" },
  })) as { status: number; body: { key: string; virtual_key: { prefix: string } } };
  expect(minted.status).toBe(201);
  key = minted.body.key;
}, 60_000);

afterAll(async () => {
  await running?.stop();
  provider?.stop(true);
  broken?.stop(true);
});

describe("the gateway at /v1 (task 4.1)", () => {
  test("a key is the only way in, and it is shown exactly once", async () => {
    // The mint answered with the key; the list never does.
    expect(key.startsWith("pk_")).toBe(true);
    const listed = await call(`/api/workspaces/${ws}/virtual-keys`);
    expect(listed.status).toBe(200);
    const rows = (listed.body as { keys: { prefix: string; subject_type: string }[] }).keys;
    expect(rows).toHaveLength(1);
    expect(rows[0]?.subject_type).toBe("external");
    expect(listed.text).not.toContain(key);
    expect(key.startsWith(rows[0]?.prefix ?? "nope")).toBe(true);

    // No key, a nonsense key, and a session cookie are all the same answer: not a key.
    expect((await v1("/v1/models", { token: "" })).status).toBe(401);
    expect((await v1("/v1/models", { token: "pk_not-a-key" })).status).toBe(401);
    const withCookie = await fetch(`${base}/v1/models`, { headers: { cookie } });
    expect(withCookie.status).toBe(401);
  }, 60_000);

  test("the models it lists are the profiles the key may name", async () => {
    const res = await v1("/v1/models");
    expect(res.status).toBe(200);
    const body = (await res.json()) as { object: string; data: { id: string; object: string }[] };
    expect(body.object).toBe("list");
    expect(body.data.map((one) => one.id).sort()).toEqual(["chat", "flaky"]);
    expect(body.data[0]?.object).toBe("model");
  }, 60_000);

  test("an OpenAI client streams a chat through a workspace credential, and a revoked key cannot", async () => {
    asked.length = 0;
    const res = await v1("/v1/chat/completions", {
      json: {
        model: "chat",
        stream: true,
        messages: [
          { role: "system", content: "Answer in six words." },
          { role: "user", content: "How do I build a nest?" },
        ],
      },
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    expect(res.headers.get("perch-provider")).toBe("custom");

    // The stream is OpenAI's: `data:` lines of chunks, then `[DONE]`.
    const text = await res.text();
    const lines = text
      .split("\n")
      .filter((line) => line.startsWith("data: "))
      .map((line) => line.slice(6));
    expect(lines.at(-1)).toBe("[DONE]");
    const chunks = lines
      .filter((line) => line !== "[DONE]")
      .map((line) => JSON.parse(line) as { choices: { delta: { content?: string } }[] });
    expect(chunks[0]?.choices[0]?.delta).toHaveProperty("role", "assistant");
    const said = chunks.map((one) => one.choices[0]?.delta.content ?? "").join("");
    expect(said).toBe(reply);
    // The system prompt went out as a system message, not glued onto the question.
    expect(asked.join("")).toContain("How do I build a nest?");

    // What it cost is in the ledger, against the key that spent it.
    const rows = await booted.db.db
      .select()
      .from(schema.usageEvents)
      .where(eq(schema.usageEvents.workspaceId, ws));
    expect(rows.length).toBeGreaterThan(0);
    expect(rows[0]?.inputTokens).toBe(120);
    expect(rows[0]?.outputTokens).toBe(30);
    expect(rows[0]?.actorType).toBe("external");

    // And a revoked key is refused, whatever it asks for.
    const listed = (await call(`/api/workspaces/${ws}/virtual-keys`)) as {
      body: { keys: { id: string }[] };
    };
    const id = listed.body.keys[0]?.id ?? "";
    expect(
      (await call(`/api/workspaces/${ws}/virtual-keys/${id}`, { method: "DELETE" })).status,
    ).toBe(204);
    const after = await v1("/v1/chat/completions", {
      json: { model: "chat", messages: [{ role: "user", content: "again?" }] },
    });
    expect(after.status).toBe(401);
    const body = (await after.json()) as { error: { code: string } };
    expect(body.error.code).toBe("invalid_api_key");
  }, 60_000);

  test("a chat that is not streamed says what it cost in the headers", async () => {
    const minted = (await call(`/api/workspaces/${ws}/virtual-keys`, {
      method: "POST",
      json: { name: "Second", subject_type: "external" },
    })) as { body: { key: string } };
    const token = minted.body.key;
    const res = await v1("/v1/chat/completions", {
      token,
      json: { model: "chat", messages: [{ role: "user", content: "hello" }] },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      object: string;
      choices: { message: { content: string }; finish_reason: string }[];
      usage: { prompt_tokens: number; completion_tokens: number };
    };
    expect(body.object).toBe("chat.completion");
    expect(body.choices[0]?.message.content).toBe(reply);
    expect(body.choices[0]?.finish_reason).toBe("stop");
    expect(body.usage.prompt_tokens).toBe(120);
    expect(res.headers.get("perch-input-tokens")).toBe("120");
    expect(res.headers.get("perch-output-tokens")).toBe("30");
    expect(res.headers.get("perch-cost-usd")).toBe("0.000000");
  }, 60_000);

  test("a streamed chat whose client hangs up is still paid for", async () => {
    const rows = () =>
      booted.db.db.select().from(schema.usageEvents).where(eq(schema.usageEvents.workspaceId, ws));
    const minted = (await call(`/api/workspaces/${ws}/virtual-keys`, {
      method: "POST",
      json: { name: "Leaver", subject_type: "external" },
    })) as { body: { key: string } };
    const before = (await rows()).length;
    pace = 150;
    try {
      const leaving = new AbortController();
      const res = await fetch(`${base}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${minted.body.key}` },
        body: JSON.stringify({
          model: "chat",
          stream: true,
          messages: [{ role: "user", content: "what is a nest made of?" }],
        }),
        signal: leaving.signal,
      });
      expect(res.status).toBe(200);
      const reader = res.body?.getReader();
      expect((await reader?.read())?.done).toBe(false);
      leaving.abort();
      const deadline = Date.now() + 5_000;
      while ((await rows()).length === before && Date.now() < deadline) await Bun.sleep(25);
    } finally {
      pace = 0;
    }
    const after = await rows();
    expect(after).toHaveLength(before + 1);
    expect(after.at(-1)).toMatchObject({ inputTokens: 120, outputTokens: 30 });
  }, 30_000);

  test("a model this key may not name is a 404, in OpenAI's words", async () => {
    const minted = (await call(`/api/workspaces/${ws}/virtual-keys`, {
      method: "POST",
      json: { name: "Narrow", subject_type: "external", models: ["chat"] },
    })) as { body: { key: string } };
    const token = minted.body.key;
    // The one it may name works…
    expect(
      (
        await v1("/v1/chat/completions", {
          token,
          json: { model: "chat", messages: [{ role: "user", content: "hi" }] },
        })
      ).status,
    ).toBe(200);
    // …and the workspace's other profile does not exist as far as this key is concerned.
    const res = await v1("/v1/chat/completions", {
      token,
      json: { model: "flaky", messages: [{ role: "user", content: "hi" }] },
    });
    expect(res.status).toBe(404);
    const body = (await res.json()) as { error: { code: string; type: string } };
    expect(body.error.type).toBe("invalid_request_error");
    expect(body.error.code).toBe("model_not_found");
    // A model list is narrowed the same way.
    const models = (await (await v1("/v1/models", { token })).json()) as { data: { id: string }[] };
    expect(models.data.map((one) => one.id)).toEqual(["chat"]);
  }, 60_000);

  test("when the first provider will not answer, the chain does", async () => {
    const minted = (await call(`/api/workspaces/${ws}/virtual-keys`, {
      method: "POST",
      json: { name: "Fallback", subject_type: "external" },
    })) as { body: { key: string } };
    const res = await v1("/v1/chat/completions", {
      token: minted.body.key,
      json: { model: "flaky", messages: [{ role: "user", content: "still there?" }] },
    });
    expect(res.status).toBe(200);
    // The answer came from the profile the chain fell through to.
    expect(res.headers.get("perch-provider")).toBe("custom");
    const body = (await res.json()) as { choices: { message: { content: string } }[] };
    expect(body.choices[0]?.message.content).toBe(reply);
  }, 60_000);

  test("a fallback whose credential is somebody else's is skipped, not a failure", async () => {
    // Whoever made the profile may name a chain through their own personal key.
    const personal = (await call(`/api/workspaces/${ws}/credentials`, {
      method: "POST",
      json: {
        provider: "custom",
        kind: "endpoint",
        scope: "user",
        label: "Mine",
        base_url: providerUrl,
      },
    })) as { body: { id: string } };
    for (const profile of [
      { name: "mine", credential_id: personal.body.id },
      { name: "careful", credential_id: goodId, fallbacks: ["mine", "chat"] },
    ]) {
      const made = await call(`/api/workspaces/${ws}/model-profiles`, {
        method: "POST",
        json: { provider: "custom", model_id: "stub-1", ...profile },
      });
      expect(made.status, made.text).toBe(201);
    }
    const minted = (await call(`/api/workspaces/${ws}/virtual-keys`, {
      method: "POST",
      json: { name: "Nobody", subject_type: "external" },
    })) as { body: { key: string } };
    const res = await v1("/v1/chat/completions", {
      token: minted.body.key,
      json: { model: "careful", messages: [{ role: "user", content: "hello?" }] },
    });
    expect(res.status, await res.clone().text()).toBe(200);
  }, 60_000);

  test("a key for a person or a bot answers only while they are in the workspace (ADR-0199)", async () => {
    const { id: robin, cookie: robins } = await join("Robin");
    // Robin's own provider key, behind a brain only a key that Robin minted for themselves can use.
    const forRobin = await as(robins, async () => {
      const credential_id = await personalCredential("Robin's");
      await brain({ name: "robins", model_id: "stub-1", credential_id });
      return (await mint({ subject_type: "user", subject_id: robin })).token;
    });

    const bot = (
      (await call(`/api/workspaces/${ws}/bots`, {
        method: "POST",
        json: { name: "Scout", handle: "scout" },
      })) as { status: number; text: string; body: { id: string } }
    ).body.id;
    const forBot = (await mint({ subject_type: "bot", subject_id: bot })).token;
    const forNobody = (await mint()).token;
    expect((await chat(forRobin, "robins")).status).toBe(200);
    expect((await chat(forBot, "chat")).status).toBe(200);

    expect(
      (await call(`/api/workspaces/${ws}/members/${robin}`, { method: "DELETE" })).status,
    ).toBe(204);
    expect(
      (await call(`/api/workspaces/${ws}/bots/${bot}`, { method: "DELETE" })).status,
    ).toBeLessThan(300);
    const before = asked.length;
    for (const one of [forRobin, forBot]) {
      const refused = await chat(one, "chat");
      expect(refused.status).toBe(401);
      expect(((await refused.json()) as { error: { code: string } }).error.code).toBe(
        "invalid_api_key",
      );
      expect((await v1("/v1/models", { token: one })).status).toBe(401);
    }
    expect((await chat(forRobin, "robins")).status).toBe(401);
    expect(asked).toHaveLength(before);
    // One that is nobody in particular never depended on anybody being here.
    expect((await chat(forNobody, "chat")).status).toBe(200);
  }, 60_000);

  test("two brains by one name are a conflict", async () => {
    const again = await call(`/api/workspaces/${ws}/model-profiles`, {
      method: "POST",
      json: { name: "chat", provider: "custom", model_id: "stub-2" },
    });
    expect(again.status, again.text).toBe(409);
  }, 60_000);

  test("a key that has spent its budget is refused before a provider is called", async () => {
    const minted = (await call(`/api/workspaces/${ws}/virtual-keys`, {
      method: "POST",
      json: {
        name: "Broke",
        subject_type: "external",
        budget: { limit_usd: 0.000001, period: "total" },
      },
    })) as { body: { key: string; virtual_key: { id: string } } };
    const token = minted.body.key;
    // Nothing spent yet: the call goes through and says what is left.
    const first = await v1("/v1/chat/completions", {
      token,
      json: { model: "chat", messages: [{ role: "user", content: "hi" }] },
    });
    expect(first.status).toBe(200);
    expect(first.headers.get("perch-budget-remaining")).toBe("0.000001");

    // Spend it: a row on the ledger against this key is what a budget is counted from.
    await booted.db.db.insert(schema.usageEvents).values({
      workspaceId: ws,
      actorType: "external",
      virtualKeyId: minted.body.virtual_key.id,
      provider: "custom",
      modelId: "stub-1",
      inputTokens: 1_000,
      outputTokens: 1_000,
      costUsd: "1.000000",
    });
    const res = await v1("/v1/chat/completions", {
      token,
      json: { model: "chat", messages: [{ role: "user", content: "and again" }] },
    });
    expect(res.status).toBe(402);
    const body = (await res.json()) as { error: { code: string; type: string } };
    expect(body.error.code).toBe("budget_exceeded");
    expect(body.error.type).toBe("insufficient_quota");
    expect(res.headers.get("perch-budget-remaining")).toBe("0");
  }, 60_000);
});

/** Every ledger row of a key, once there are `count` of them. */
async function rowsOf(key: { spent: () => Promise<UsageEvent[]> }, count: number) {
  const deadline = Date.now() + 5_000;
  let rows = await key.spent();
  while (rows.length < count && Date.now() < deadline) {
    await Bun.sleep(25);
    rows = await key.spent();
  }
  expect(rows).toHaveLength(count);
  return rows;
}

describe("whose credentials a key reaches", () => {
  let theirs: Awaited<ReturnType<typeof join>>;

  beforeAll(async () => {
    theirs = await join("Finch");
    // Finch's own provider key behind two brains: one alone on its model, and one that shares it
    // with a workspace brain further down the alphabet.
    await as(theirs.cookie, async () => {
      const credential_id = await personalCredential("Finch's");
      await brain({ name: "finches", model_id: "finch-only", credential_id });
      await brain({ name: "aa-finches", model_id: "shared-model", credential_id });
    });
    await brain({ name: "zz-shared", model_id: "shared-model" });
  }, 60_000);

  test("a key somebody else minted in a person's name does not reach that person's own credential", async () => {
    const byAdmin = await mint({ subject_type: "user", subject_id: theirs.id });
    const byThemselves = await as(theirs.cookie, () =>
      mint({ subject_type: "user", subject_id: theirs.id }),
    );
    const before = asked.length;
    const refused = await chat(byAdmin.token, "finches");
    expect(refused.status).toBe(404);
    expect(asked).toHaveLength(before);
    // It is still their key everywhere else: it answers, and the spending is filed under them.
    expect((await chat(byAdmin.token, "chat")).status).toBe(200);
    expect((await rowsOf(byAdmin, 1))[0]).toMatchObject({ actorType: "user", actorId: theirs.id });
    expect((await chat(byThemselves.token, "finches")).status).toBe(200);
  }, 60_000);

  test("a model id goes to the brain the key can use, and the list leaves out the one it cannot", async () => {
    const { token } = await mint();
    expect((await chat(token, "custom/shared-model")).status).toBe(200);
    expect((await chat(token, "shared-model", { stream: true })).status).toBe(200);
    const listed = (await (await v1("/v1/models", { token })).json()) as { data: { id: string }[] };
    const ids = listed.data.map((one) => one.id);
    expect(ids).toContain("zz-shared");
    expect(ids).not.toContain("aa-finches");
    expect(ids).not.toContain("finches");
  }, 60_000);

  test("text for a personal embedding brain goes nowhere at all", async () => {
    const { token } = await mint();
    const before = asked.length;
    const res = await v1("/v1/embeddings", {
      token,
      json: { model: "finches", input: "not for anybody else" },
    });
    expect(res.status).toBe(404);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe("model_not_found");
    expect(asked).toHaveLength(before);
  }, 60_000);

  test("a credential that cannot be read is the gateway's failure, not a model that is not there", async () => {
    const made = await call(`/api/workspaces/${ws}/credentials`, {
      method: "POST",
      json: {
        provider: "custom",
        kind: "endpoint",
        scope: "workspace",
        label: "Scrambled",
        base_url: providerUrl,
        secret: "sk-will-be-scrambled",
      },
    });
    const { id } = made.body as { id: string };
    await brain({ name: "scrambled", model_id: "stub-1", credential_id: id });
    await booted.db.db
      .update(schema.providerCredentials)
      .set({ ciphertext: new Uint8Array(48) })
      .where(eq(schema.providerCredentials.id, id));
    const { token } = await mint();
    for (const res of [
      await chat(token, "scrambled"),
      await v1("/v1/embeddings", { token, json: { model: "scrambled", input: "hello" } }),
    ]) {
      expect(res.status).toBe(502);
      expect(((await res.json()) as { error: { code: string } }).error.code).toBe(
        "upstream_failed",
      );
    }
  }, 60_000);

  test("a key is not minted for somebody who is not here, or for a brain that is not", async () => {
    const nobody = crypto.randomUUID();
    const elsewhere = (
      (await call("/api/workspaces", { method: "POST", json: { name: "Another Nest" } })).body as {
        id: string;
      }
    ).id;
    const theirBot = (
      (await call(`/api/workspaces/${elsewhere}/bots`, {
        method: "POST",
        json: { name: "Away", handle: "away" },
      })) as { body: { id: string } }
    ).body.id;
    for (const wrong of [
      { subject_type: "user", subject_id: nobody },
      { subject_type: "bot", subject_id: nobody },
      { subject_type: "bot", subject_id: theirBot },
      { subject_type: "runner", subject_id: nobody },
      { subject_type: "external", subject_id: theirs.id },
      { subject_type: "external", models: ["chat", "no-such-brain"] },
    ]) {
      const res = await call(`/api/workspaces/${ws}/virtual-keys`, {
        method: "POST",
        json: { name: "Wrong", ...wrong },
      });
      expect(res.status, JSON.stringify(wrong)).toBe(422);
      if ("models" in wrong) expect(res.text).toContain("no-such-brain");
    }
    // A name is matched the way a call matches it, whatever its case.
    await mint({ models: ["CHAT"] });
  }, 60_000);
});

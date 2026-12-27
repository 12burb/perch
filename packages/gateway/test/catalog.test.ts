import { describe, expect, test } from "bun:test";
import {
  baseUrlFor,
  CallFailed,
  CatalogError,
  complete,
  costOf,
  detectOllama,
  type FetchLike,
  listModels,
  modelFor,
  PROVIDERS,
  providerInfo,
  streamCompletion,
} from "../src/index.ts";

/**
 * Task 1.15: the catalog is what a provider says it has, asked over the OpenAI-compatible model
 * list, so a key, an aggregator, and a laptop's Ollama all go through one path (ADR-0081). The rest
 * is what happens once a model is picked: where it is asked, and what the answer is said to have used.
 */

function server(handler: (url: string, init?: RequestInit) => Response | Promise<Response>) {
  const calls: { url: string; auth: string | null }[] = [];
  const stub: FetchLike = async (input, init) => {
    const url = String(input);
    const headers = new Headers(init?.headers);
    calls.push({ url, auth: headers.get("authorization") });
    return handler(url, init);
  };
  return { stub, calls };
}

const ok = (models: unknown[]) =>
  new Response(JSON.stringify({ object: "list", data: models }), {
    headers: { "content-type": "application/json" },
  });

describe("the model catalog (task 1.15)", () => {
  test("a provider's list becomes the picker's models, sorted, with the key only in the header", async () => {
    const { stub, calls } = server(() =>
      ok([
        { id: "gpt-4o-mini", object: "model", owned_by: "openai" },
        { id: "gpt-4.1", object: "model", owned_by: "openai" },
        { id: 42 },
        "nonsense",
      ]),
    );
    const models = await listModels({ provider: "openai", apiKey: "sk-secret", fetch: stub });
    expect(models).toEqual([
      { id: "gpt-4.1", ownedBy: "openai" },
      { id: "gpt-4o-mini", ownedBy: "openai" },
    ]);
    expect(calls[0]?.url).toBe("https://api.openai.com/v1/models");
    expect(calls[0]?.auth).toBe("Bearer sk-secret");
  });

  test("an endpoint credential brings its own base URL, and needs no key", async () => {
    const { stub, calls } = server(() => ok([{ id: "llama3.2:3b" }]));
    const models = await listModels({
      provider: "ollama",
      baseUrl: "http://nest.local:11434/v1/",
      fetch: stub,
    });
    expect(models).toEqual([{ id: "llama3.2:3b" }]);
    expect(calls[0]?.url).toBe("http://nest.local:11434/v1/models");
    expect(calls[0]?.auth).toBeNull();
    expect(baseUrlFor("custom", "https://gateway.example.com/v1/")).toBe(
      "https://gateway.example.com/v1",
    );
  });

  test("a refusal says what happened without repeating the request", async () => {
    const { stub } = server(
      () => new Response("nope", { status: 401, statusText: "Unauthorized" }),
    );
    await expect(
      listModels({ provider: "openai", apiKey: "sk-secret", fetch: stub }),
    ).rejects.toThrow(/401/);
    const failed = await listModels({ provider: "openai", apiKey: "sk-secret", fetch: stub }).catch(
      (error: unknown) => error,
    );
    expect(failed).toBeInstanceOf(CatalogError);
    expect(String(failed)).not.toContain("sk-secret");

    const { stub: dead } = server(() => {
      throw new Error("connect ECONNREFUSED");
    });
    await expect(
      listModels({ provider: "custom", baseUrl: "http://x/v1", fetch: dead }),
    ).rejects.toThrow(/could not reach/);
    // A key with a character of no width in it, copied off a page: no request is made with it, and
    // Bun's own complaint about the header, which quotes all of it, is not passed on.
    const pasted = "sk-live-\u200bsecret";
    const broken = await listModels({ provider: "openai", apiKey: pasted }).catch(String);
    expect(broken).toMatch(/no request can carry/);
    expect(broken).not.toContain("secret");
    // A provider whose list is not the OpenAI shape says so instead of guessing.
    expect(providerInfo("anthropic")?.lists).toBe(false);
    await expect(listModels({ provider: "anthropic", apiKey: "k", fetch: dead })).rejects.toThrow(
      /does not publish a model list/,
    );
  });

  test("Ollama is found where it answers, and not invented where it does not", async () => {
    const { stub, calls } = server((url) =>
      url.startsWith("http://nest.local")
        ? ok([{ id: "qwen3:8b" }])
        : new Response("", { status: 404 }),
    );
    const found = await detectOllama({
      urls: ["http://nowhere:1/v1", "http://nest.local:11434/v1"],
      fetch: stub,
    });
    expect(found).toEqual({ baseUrl: "http://nest.local:11434/v1", models: [{ id: "qwen3:8b" }] });
    expect(calls.map((c) => c.url)).toEqual([
      "http://nowhere:1/v1/models",
      "http://nest.local:11434/v1/models",
    ]);

    const { stub: none } = server(() => new Response("", { status: 404 }));
    expect(await detectOllama({ urls: [], fetch: none })).toBeNull();
  });
});

/** What a provider was asked, wherever it lives; every answer is a refusal, since none is needed. */
async function asked(
  provider: string,
  more: { chat?: boolean; baseUrl?: string; settings?: { stopSequences: string[] } } = {},
): Promise<{ url: string; body: Record<string, unknown> }> {
  const seen: { url: string; body: Record<string, unknown> }[] = [];
  const { settings, ...request } = more;
  const model = modelFor({
    provider,
    modelId: "m-1",
    apiKey: "sk-test",
    ...request,
    fetch: async (url, init) => {
      seen.push({ url, body: JSON.parse(String(init?.body)) as Record<string, unknown> });
      return new Response("{}", { status: 400 });
    },
  });
  await complete({
    model,
    messages: [{ role: "user", content: "hi" }],
    ...(settings ? { settings } : {}),
  }).catch(() => {});
  if (!seen[0]) throw new Error(`${provider} was asked nothing`);
  return seen[0];
}

describe("what a brain asks its provider", () => {
  test("every provider is asked at the address its API has", async () => {
    const at: Record<string, string> = {
      openai: "https://api.openai.com/v1/responses",
      anthropic: "https://api.anthropic.com/v1/messages",
      google: "https://generativelanguage.googleapis.com/v1beta/models/m-1:generateContent",
      groq: "https://api.groq.com/openai/v1/chat/completions",
      mistral: "https://api.mistral.ai/v1/chat/completions",
      xai: "https://api.x.ai/v1/responses",
      openrouter: "https://openrouter.ai/api/v1/chat/completions",
      ollama: "http://127.0.0.1:11434/v1/chat/completions",
      custom: "https://models.example.com/v1/chat/completions",
    };
    for (const { id, baseUrl } of PROVIDERS) {
      const own = baseUrl ? {} : { baseUrl: "https://models.example.com/v1" };
      expect((await asked(id, own)).url).toBe(at[id] ?? `${id} is not in this table`);
    }
    // The host as people have typed it, and a proxy of their own, which is taken at its word.
    const google = (baseUrl: string) => asked("google", { baseUrl });
    const typed = await google("https://generativelanguage.googleapis.com/");
    expect(typed.url).toBe(at.google ?? "");
    const proxied = await google("https://models.example.com/google");
    expect(proxied.url).toBe("https://models.example.com/google/models/m-1:generateContent");
  });

  test("a stop sequence reaches OpenAI and xAI, whose usual API has none", async () => {
    const settings = { stopSequences: ["END"] };
    for (const [provider, url] of [
      ["openai", "https://api.openai.com/v1/chat/completions"],
      ["xai", "https://api.x.ai/v1/chat/completions"],
      ["groq", "https://api.groq.com/openai/v1/chat/completions"],
    ] as const) {
      const call = await asked(provider, { chat: true, settings });
      expect(call.url).toBe(url);
      expect(call.body.stop).toEqual(["END"]);
    }
  });
});

describe("what an answer used, and whether it is one", () => {
  const messages = [{ role: "user" as const, content: "how do I build a nest?" }];

  /** A provider that answers every call with this, as it is. */
  function answering(provider: string, body: string, type: string) {
    return modelFor({
      provider,
      modelId: "m-1",
      baseUrl: "https://models.example.com/v1",
      apiKey: "sk-test",
      fetch: async () => new Response(body, { headers: { "content-type": type } }),
    });
  }

  const events = (list: { type: string }[]) =>
    list.map((one) => `event: ${one.type}\ndata: ${JSON.stringify(one)}\n\n`).join("");
  const begins = [
    {
      type: "message_start",
      message: {
        id: "1",
        type: "message",
        role: "assistant",
        model: "m-1",
        content: [],
        stop_reason: null,
        usage: { input_tokens: 9, output_tokens: 1 },
      },
    },
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    {
      type: "content_block_delta",
      index: 0,
      delta: { type: "text_delta", text: "Take some twigs" },
    },
  ];

  /** Everything a stream said before it ended or broke, and what it broke with. */
  async function heard(answer: ReturnType<typeof streamCompletion>) {
    let text = "";
    try {
      for await (const delta of answer.textStream) text += delta;
      return { text, error: null };
    } catch (error) {
      return { text, error: error instanceof Error ? error.message : String(error) };
    }
  }

  test("a connection that ends before the answer does is not an answer", async () => {
    // Anthropic's stream says that it is over; this one just stops, and the SDK alone lets it pass.
    const cut = streamCompletion({
      model: answering("anthropic", events(begins), "text/event-stream"),
      messages,
    });
    expect(await heard(cut)).toEqual({
      text: "Take some twigs",
      error: "the provider stopped before the answer was finished",
    });
    expect(cut.usage()).toEqual({ input: 6, output: 4, cached: 0, estimated: true });
    const whole = streamCompletion({
      model: answering(
        "anthropic",
        events([
          ...begins,
          { type: "content_block_stop", index: 0 },
          {
            type: "message_delta",
            delta: { stop_reason: "max_tokens", stop_sequence: null },
            usage: { output_tokens: 5 },
          },
          { type: "message_stop" },
        ] as { type: string }[]),
        "text/event-stream",
      ),
      messages,
    });
    expect(await heard(whole)).toEqual({ text: "Take some twigs", error: null });
    expect(whole.finishReason()).toBe("length");
    expect(whole.usage()).toEqual({ input: 9, output: 5, cached: 0, estimated: false });
  });

  test("an answer nobody can read was still made", async () => {
    const garbled = answering("custom", '{"choices": "none of these"}', "application/json");
    const error = await complete({ model: garbled, messages }).catch((failed: unknown) => failed);
    expect(error).toBeInstanceOf(CallFailed);
    expect((error as CallFailed).usage).toEqual({
      input: 6,
      output: 0,
      cached: 0,
      estimated: true,
    });
  });

  test("an answer its provider ended with an error is not one, streamed or not", async () => {
    // An aggregator says it this way when whoever it had asked went away half-way.
    const choice = { index: 0, finish_reason: "error" };
    const head = { id: "1", created: 1, model: "m-1" };
    const said = { role: "assistant", content: "Take some twigs" };
    const whole = JSON.stringify({ ...head, choices: [{ ...choice, message: said }] });
    const error = await complete({
      model: answering("openrouter", whole, "application/json"),
      messages,
    }).catch((failed: unknown) => failed);
    expect(error).toBeInstanceOf(CallFailed);
    const used = { input: 6, output: 4, cached: 0, estimated: true };
    expect((error as CallFailed).usage).toEqual(used);
    const live = streamCompletion({
      model: answering(
        "openrouter",
        `data: ${JSON.stringify({ ...head, choices: [{ ...choice, delta: said }] })}\n\n`,
        "text/event-stream",
      ),
      messages,
    });
    expect(await heard(live)).toEqual({
      text: "Take some twigs",
      error: "the provider ended the answer with an error",
    });
    expect(live.usage()).toEqual(used);
  });

  test("a price is the provider's: cached input costs less, and a model at home nothing", () => {
    const used = { input: 1_000_000, output: 1_000_000 };
    const cloud = { provider: "mistral", modelId: "mistral-large-latest" };
    expect(costOf(cloud, used)).toBe(8);
    expect(costOf({ provider: "ollama", modelId: "mistral-large:123b" }, used)).toBe(0);
    const claude = { provider: "anthropic", modelId: "claude-sonnet-4-5" };
    expect(costOf(claude, { ...used, cached: 900_000 })).toBeCloseTo(0.3 + 0.27 + 15, 6);
    // A model with no price for it is charged for its cached input like for any other.
    expect(costOf(cloud, { ...used, cached: 900_000 })).toBe(8);
  });
});

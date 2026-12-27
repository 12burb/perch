import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CreateSessionParams, Engine, EngineSession } from "@perch/engines";
import type { EngineEvent } from "@perch/events";
import { PROVIDERS } from "@perch/gateway";
import { createInProcessRunner } from "@perch/runner";
import type { Booted } from "../src/boot.ts";
import { setCredentialStatus } from "../src/repos/brains.ts";
import { type RunningServer, serve } from "../src/server.ts";
import { bootTestApp } from "../src/testing.ts";

/**
 * Task 1.15 (spec §3.4 brains, §3.6 lane A): a workspace's credentials and the models they reach.
 * The acceptance is that a key and an endpoint both run a session — here an OpenAI-shaped key and
 * an Ollama-shaped endpoint, both pointed at a stand-in provider — and the invariant is that the
 * secret reaches the engine's environment and nothing else: no listing, no error, no log line.
 */

let booted: Booted;
let running: RunningServer;
let base = "";
let projectsDir = "";
let provider: ReturnType<typeof Bun.serve> | null = null;
let providerUrl = "";
const KEY = "sk-test-0000-secret-4f2a";

/** What the engine was handed when a session opened, so the test can look at its environment. */
const opened: CreateSessionParams[] = [];

const recorder: Engine = {
  id: "recorder",
  capabilities: { code: true, tools: false, subagents: false, streaming: true },
  async createSession(params: CreateSessionParams): Promise<EngineSession> {
    opened.push(params);
    return { id: params.sessionId };
  },
  async *send(): AsyncIterable<EngineEvent> {
    yield { type: "text", delta: "ok" };
    yield { type: "done" };
  },
  async respondPermission() {},
  async cancel() {},
};

function cookiesFrom(res: Response): string {
  return res.headers
    .getSetCookie()
    .map((c) => c.split(";")[0] ?? "")
    .filter(Boolean)
    .join("; ");
}

async function signUp(name: string, email: string) {
  const res = await fetch(`${base}/api/auth/sign-up/email`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: base },
    body: JSON.stringify({ name, email, password: "correct horse battery staple" }),
  });
  expect(res.status).toBe(200);
  return { cookie: cookiesFrom(res) };
}

async function call(path: string, cookie: string, init: { method?: string; json?: unknown } = {}) {
  const res = await fetch(`${base}${path}`, {
    method: init.method ?? "GET",
    headers: { cookie, "content-type": "application/json", origin: base },
    body: init.json === undefined ? undefined : JSON.stringify(init.json),
  });
  const text = await res.text();
  return {
    status: res.status,
    text,
    body: (text ? JSON.parse(text) : null) as unknown,
  };
}

async function readyProject(cookie: string, ws: string, name: string): Promise<string> {
  const created = (await call(`/api/workspaces/${ws}/projects`, cookie, {
    method: "POST",
    json: { name },
  })) as { body: { id: string } };
  const id = created.body.id;
  const deadline = Date.now() + 20_000;
  for (;;) {
    const res = (await call(`/api/workspaces/${ws}/projects/${id}`, cookie)) as {
      body: { status: string; status_message: string | null };
    };
    if (res.body.status === "ready") return id;
    if (res.body.status === "error" || Date.now() > deadline) {
      throw new Error(`project ${res.body.status}: ${res.body.status_message}`);
    }
    await Bun.sleep(50);
  }
}

type Credential = { id: string; hint: string | null; status: string; provider: string };
type Profile = { id: string; name: string; default_for: string | null };

beforeAll(async () => {
  // A stand-in provider that answers the OpenAI-compatible model list, with or without a key.
  provider = Bun.serve({
    port: 0,
    fetch(request) {
      const url = new URL(request.url);
      if (!url.pathname.endsWith("/models")) return new Response("no", { status: 404 });
      const auth = request.headers.get("authorization");
      if (url.pathname.startsWith("/key/")) {
        if (auth !== `Bearer ${KEY}`) return new Response("nope", { status: 401 });
        return Response.json({ data: [{ id: "gpt-test", owned_by: "stand-in" }] });
      }
      return Response.json({ data: [{ id: "llama-test" }] });
    },
  });
  providerUrl = `http://127.0.0.1:${provider.port}`;

  booted = await bootTestApp({}, { engines: [recorder], sessions: { silenceMs: 60_000 } });
  projectsDir = mkdtempSync(join(tmpdir(), "perch-brains-"));
  booted.runners.attach(createInProcessRunner({ projectsDir, portsIntervalMs: 0 }));
  running = serve(booted, { port: 0, hostname: "127.0.0.1" });
  base = running.url;
}, 60_000);

afterAll(async () => {
  await running.stop();
  provider?.stop(true);
  rmSync(projectsDir, { recursive: true, force: true });
});

describe("brains (task 1.15)", () => {
  test("a key and an endpoint: listed, tested, profiled, and handed to an engine", async () => {
    const owner = await signUp("Bea", "bea-brains@perch.test");
    const created = (await call("/api/workspaces", owner.cookie, {
      method: "POST",
      json: { name: "Brains Nest" },
    })) as { body: { id: string } };
    const ws = created.body.id;

    // The provider catalog is there before any credential is.
    const providers = (await call(`/api/workspaces/${ws}/providers`, owner.cookie)) as {
      status: number;
      body: { providers: { id: string; lists: boolean }[]; ollama: unknown };
    };
    expect(providers.status).toBe(200);
    expect(providers.body.providers.map((p) => p.id)).toContain("ollama");
    expect(providers.body.providers.find((p) => p.id === "anthropic")?.lists).toBe(false);

    // A key. The reply carries a hint, never the key, and neither does the list.
    const key = (await call(`/api/workspaces/${ws}/credentials`, owner.cookie, {
      method: "POST",
      json: {
        provider: "openai",
        kind: "api_key",
        scope: "workspace",
        label: "Test key",
        secret: KEY,
        base_url: `${providerUrl}/key/v1`,
      },
    })) as { status: number; text: string; body: Credential };
    expect(key.status).toBe(201);
    expect(key.body.hint).toBe("sk…4f2a");
    expect(key.text).not.toContain(KEY);

    // An endpoint with no secret at all, the way a laptop's Ollama arrives.
    const endpoint = (await call(`/api/workspaces/${ws}/credentials`, owner.cookie, {
      method: "POST",
      json: {
        provider: "ollama",
        kind: "endpoint",
        scope: "workspace",
        label: "Nest Ollama",
        base_url: `${providerUrl}/v1`,
      },
    })) as { status: number; body: Credential };
    expect(endpoint.status).toBe(201);
    expect(endpoint.body.hint).toBeNull();

    const listed = (await call(`/api/workspaces/${ws}/credentials`, owner.cookie)) as {
      text: string;
      body: { credentials: Credential[] };
    };
    expect(listed.body.credentials).toHaveLength(2);
    expect(listed.text).not.toContain(KEY);
    // The hint outlives the request that set the key: two keys stay tellable apart.
    expect(listed.body.credentials.find((c) => c.id === key.body.id)?.hint).toBe("sk…4f2a");
    expect(listed.body.credentials.find((c) => c.id === endpoint.body.id)?.hint).toBeNull();

    // Each one lists what it can reach, which is also the test button.
    const keyModels = (await call(
      `/api/workspaces/${ws}/models?credential=${key.body.id}`,
      owner.cookie,
    )) as { status: number; body: { models: { id: string }[] } };
    expect(keyModels.status).toBe(200);
    expect(keyModels.body.models.map((m) => m.id)).toEqual(["gpt-test"]);
    const endpointModels = (await call(
      `/api/workspaces/${ws}/models?credential=${endpoint.body.id}`,
      owner.cookie,
    )) as { body: { models: { id: string }[] } };
    expect(endpointModels.body.models.map((m) => m.id)).toEqual(["llama-test"]);

    // Two brains, one of them the workspace's default for code.
    const keyProfile = (await call(`/api/workspaces/${ws}/model-profiles`, owner.cookie, {
      method: "POST",
      json: {
        name: "Test GPT",
        provider: "openai",
        model_id: "gpt-test",
        credential_id: key.body.id,
        default_for: "code",
      },
    })) as { status: number; body: Profile };
    expect(keyProfile.status).toBe(201);
    expect(keyProfile.body.default_for).toBe("code");
    const localProfile = (await call(`/api/workspaces/${ws}/model-profiles`, owner.cookie, {
      method: "POST",
      json: {
        name: "Nest Llama",
        provider: "ollama",
        model_id: "llama-test",
        credential_id: endpoint.body.id,
      },
    })) as { body: Profile };

    // A session with no brain named takes the workspace's default for code…
    const project = await readyProject(owner.cookie, ws, "Brainy");
    opened.length = 0;
    const onDefault = (await call(
      `/api/workspaces/${ws}/projects/${project}/sessions`,
      owner.cookie,
      { method: "POST", json: { engine: "recorder", prompt: "hello" } },
    )) as { status: number; body: { id: string; model: { provider: string; model_id: string } } };
    expect(onDefault.status).toBe(201);
    expect(onDefault.body.model).toMatchObject({ provider: "openai", model_id: "gpt-test" });

    // …and the key reaches the engine's environment, which is the only place it may go.
    const deadline = Date.now() + 10_000;
    while (opened.length === 0 && Date.now() < deadline) await Bun.sleep(20);
    expect(opened[0]?.env).toMatchObject({ OPENAI_API_KEY: KEY });

    // The endpoint brain hands over its base URL instead, and no key.
    opened.length = 0;
    const onLocal = (await call(
      `/api/workspaces/${ws}/projects/${project}/sessions`,
      owner.cookie,
      {
        method: "POST",
        json: { engine: "recorder", model_profile_id: localProfile.body.id, prompt: "hello" },
      },
    )) as { status: number; body: { model: { provider: string; model_id: string } } };
    expect(onLocal.status).toBe(201);
    expect(onLocal.body.model).toMatchObject({ provider: "ollama", model_id: "llama-test" });
    while (opened.length === 0 && Date.now() < deadline) await Bun.sleep(20);
    expect(opened[0]?.env).toEqual({ OLLAMA_HOST: providerUrl });
    expect(JSON.stringify(opened[0]?.env)).not.toContain(KEY);
  }, 60_000);

  test("making a brain that is gone the default leaves the title where it was", async () => {
    const owner = await signUp("Lin", "lin-brains@perch.test");
    const nest = async (name: string) =>
      (
        (await call("/api/workspaces", owner.cookie, { method: "POST", json: { name } })) as {
          body: { id: string };
        }
      ).body.id;
    const [ws, other] = [await nest("Default Nest"), await nest("Other Nest")];
    const add = async (where: string, name: string, more = {}) =>
      (
        (await call(`/api/workspaces/${where}/model-profiles`, owner.cookie, {
          method: "POST",
          json: { name, provider: "ollama", model_id: "llama-test", ...more },
        })) as { body: Profile }
      ).body.id;
    await add(ws, "Ours", { default_for: "code" });
    const theirs = await add(other, "Theirs");
    const second = await add(ws, "Second");
    const promote = async (id: string) =>
      (
        await call(`/api/workspaces/${ws}/model-profiles/${id}/default`, owner.cookie, {
          method: "POST",
          json: { for: "code" },
        })
      ).status;
    const holder = async () =>
      (
        (await call(`/api/workspaces/${ws}/model-profiles`, owner.cookie)) as {
          body: { profiles: Profile[] };
        }
      ).body.profiles.find((one) => one.default_for === "code")?.name;
    for (const id of [crypto.randomUUID(), theirs]) {
      expect(await promote(id)).toBe(404);
      expect(await holder()).toBe("Ours");
    }
    expect(await promote(second)).toBe(200);
    expect(await holder()).toBe("Second");
  }, 60_000);

  test("a wrong key is marked invalid; a stranger sees nothing; a member cannot share one", async () => {
    const owner = await signUp("Cal", "cal-brains@perch.test");
    const member = await signUp("Mo", "mo-brains@perch.test");
    const stranger = await signUp("Sid", "sid-brains@perch.test");
    const created = (await call("/api/workspaces", owner.cookie, {
      method: "POST",
      json: { name: "Keys Nest" },
    })) as { body: { id: string } };
    const ws = created.body.id;
    const invite = (await call(`/api/workspaces/${ws}/invites`, owner.cookie, {
      method: "POST",
      json: { email: "mo-brains@perch.test", role: "member" },
    })) as { status: number; body: { accept_url: string } };
    expect(invite.status).toBe(201);
    const token = invite.body.accept_url.split("/invite/")[1] ?? "";
    expect(
      (await call(`/api/invites/${token}/accept`, member.cookie, { method: "POST" })).status,
    ).toBe(200);

    // A key with a character of no width in it, copied off a page, is said to be one and not kept.
    const damaged = await call(`/api/workspaces/${ws}/credentials`, owner.cookie, {
      method: "POST",
      json: {
        provider: "openai",
        kind: "api_key",
        scope: "workspace",
        label: "Copied off a page",
        secret: "sk-live-\u200bsecret",
      },
    });
    expect(damaged.status).toBe(422);
    expect(JSON.stringify(damaged.body)).not.toContain("sk-live");

    // A key the provider refuses: the row says invalid, and the message does not repeat the key.
    const bad = (await call(`/api/workspaces/${ws}/credentials`, owner.cookie, {
      method: "POST",
      json: {
        provider: "openai",
        kind: "api_key",
        scope: "workspace",
        label: "Wrong key",
        secret: "sk-wrong-key-value",
        base_url: `${providerUrl}/key/v1`,
      },
    })) as { body: Credential };
    const refused = await call(
      `/api/workspaces/${ws}/models?credential=${bad.body.id}`,
      owner.cookie,
    );
    expect(refused.status).toBe(502);
    expect(refused.text).not.toContain("sk-wrong-key-value");
    const after = (await call(`/api/workspaces/${ws}/credentials`, owner.cookie)) as {
      body: { credentials: Credential[] };
    };
    expect(after.body.credentials.find((c) => c.id === bad.body.id)?.status).toBe("invalid");

    // A member may add their own key, but not one the whole workspace runs on, and no profiles.
    const told: string[][] = [];
    const stop = booted.bus.subscribe("connection.created", (event) => {
      told.push(event.topics);
    });
    const mine = (await call(`/api/workspaces/${ws}/credentials`, member.cookie, {
      method: "POST",
      json: { provider: "openai", kind: "api_key", scope: "user", label: "Mine", secret: KEY },
    })) as { status: number; body: Credential };
    stop();
    expect(mine.status).toBe(201);
    // And nobody else hears of it.
    const { body: me } = (await call("/api/me", member.cookie)) as { body: { id: string } };
    expect(told).toEqual([[`inbox:${me.id}`]]);
    expect(
      (
        await call(`/api/workspaces/${ws}/credentials`, member.cookie, {
          method: "POST",
          json: {
            provider: "openai",
            kind: "api_key",
            scope: "workspace",
            label: "Ours",
            secret: KEY,
          },
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await call(`/api/workspaces/${ws}/model-profiles`, member.cookie, {
          method: "POST",
          json: { name: "Member brain", provider: "openai", model_id: "gpt-test" },
        })
      ).status,
    ).toBe(403);

    // Nor can anyone else build a brain on the member's own key: it is not theirs to use.
    expect(
      (
        await call(`/api/workspaces/${ws}/model-profiles`, owner.cookie, {
          method: "POST",
          json: {
            name: "Borrowed",
            provider: "openai",
            model_id: "gpt-test",
            credential_id: (mine.body as Credential).id,
          },
        })
      ).status,
    ).toBe(404);

    // The owner does not see the member's own key, and a stranger sees nothing at all.
    const ownerSees = (await call(`/api/workspaces/${ws}/credentials`, owner.cookie)) as {
      body: { credentials: Credential[] };
    };
    expect(ownerSees.body.credentials.map((c) => c.id)).not.toContain((mine.body as Credential).id);
    expect((await call(`/api/workspaces/${ws}/credentials`, stranger.cookie)).status).toBe(404);
    expect(
      (await call(`/api/workspaces/${ws}/models?credential=${bad.body.id}`, stranger.cookie))
        .status,
    ).toBe(404);
  }, 60_000);

  test("an engine gets the key and the address in the variables its provider has for them", async () => {
    const owner = await signUp("Eve", "eve-brains@perch.test");
    const ws = (
      (await call("/api/workspaces", owner.cookie, {
        method: "POST",
        json: { name: "Env Nest" },
      })) as { body: { id: string } }
    ).body.id;
    const [me] = await booted.db.db.query.memberships.findMany({
      where: (row, { eq }) => eq(row.workspaceId, ws),
    });
    const envOf = async (provider: string, secret: string, url?: string) => {
      const info = PROVIDERS.find((one) => one.id === provider);
      const credential = (await call(`/api/workspaces/${ws}/credentials`, owner.cookie, {
        method: "POST",
        json: {
          provider,
          kind: info?.kind,
          scope: "workspace",
          label: provider,
          ...(secret ? { secret } : {}),
          ...(url ? { base_url: url } : {}),
        },
      })) as { status: number; text: string; body: Credential };
      expect(credential.status, credential.text).toBe(201);
      const profile = await booted.brains.addProfile({
        workspaceId: ws,
        userId: me?.userId ?? "",
        name: `${provider} ${url} ${secret}`,
        provider,
        modelId: "m",
        credentialId: credential.body.id,
        by: { actor: { type: "system" }, meta: {} },
      });
      return booted.brains.engineEnv(profile, me?.userId ?? "");
    };
    // An endpoint of one's own with a key: the key goes along.
    expect(await envOf("custom", "sk-of-the-endpoint", `${providerUrl}/v1/`)).toEqual({
      OPENAI_API_KEY: "sk-of-the-endpoint",
      OPENAI_BASE_URL: `${providerUrl}/v1`,
    });
    expect(await envOf("custom", "", `${providerUrl}/v1`)).toEqual({
      OPENAI_BASE_URL: `${providerUrl}/v1`,
    });
    // A proxy's key never goes to the provider the proxy stands in front of.
    expect(await envOf("anthropic", "sk-of-the-proxy", `${providerUrl}/v1`)).toEqual({
      ANTHROPIC_API_KEY: "sk-of-the-proxy",
      ANTHROPIC_BASE_URL: providerUrl,
    });
    expect(await envOf("google", "g-of-the-proxy", `${providerUrl}/v1beta`)).toEqual({
      GEMINI_API_KEY: "g-of-the-proxy",
      GOOGLE_GEMINI_BASE_URL: providerUrl,
    });
    expect(await envOf("groq", "gsk-1", `${providerUrl}/v1`)).toEqual({
      GROQ_API_KEY: "gsk-1",
      OPENAI_BASE_URL: `${providerUrl}/v1`,
    });
    // An OpenAI key says where it is for, so a runner can tell it from a project's own.
    expect(await envOf("openai", "sk-1")).toEqual({
      OPENAI_API_KEY: "sk-1",
      OPENAI_BASE_URL: "https://api.openai.com/v1",
    });
    expect(await envOf("anthropic", "sk-ant-1")).toEqual({ ANTHROPIC_API_KEY: "sk-ant-1" });
    // And an Ollama behind a key is never told that the key is its address.
    expect(await envOf("ollama", "ollama-key")).toEqual({ OLLAMA_API_KEY: "ollama-key" });
    expect(await envOf("ollama", "ollama-key", `${providerUrl}/v1`)).toEqual({
      OLLAMA_API_KEY: "ollama-key",
      OLLAMA_HOST: providerUrl,
    });
  }, 60_000);

  test("a brain whose credential was removed runs nowhere, and says why", async () => {
    const owner = await signUp("Fay", "fay-brains@perch.test");
    const ws = (
      (await call("/api/workspaces", owner.cookie, {
        method: "POST",
        json: { name: "Removal Nest" },
      })) as { body: { id: string } }
    ).body.id;
    const credential = async (label: string) =>
      (
        (await call(`/api/workspaces/${ws}/credentials`, owner.cookie, {
          method: "POST",
          json: {
            provider: "openai",
            kind: "api_key",
            scope: "workspace",
            label,
            secret: KEY,
            base_url: `${providerUrl}/key/v1`,
          },
        })) as { body: Credential }
      ).body.id;
    const brain = async (name: string, credentialId: string) =>
      (
        (await call(`/api/workspaces/${ws}/model-profiles`, owner.cookie, {
          method: "POST",
          json: { name, provider: "openai", model_id: "gpt-test", credential_id: credentialId },
        })) as { body: Profile & { credential_removed: boolean } }
      ).body;
    const old = await credential("Old key");
    const cloud = await brain("Cloud", old);
    const twin = await brain("Twin", old);
    expect(cloud.credential_removed).toBe(false);
    const project = await readyProject(owner.cookie, ws, "Removed");
    const start = async () =>
      (await call(`/api/workspaces/${ws}/projects/${project}/sessions`, owner.cookie, {
        method: "POST",
        json: { engine: "recorder", model_profile_id: cloud.id, prompt: "hello" },
      })) as { status: number; body: { status: string } };
    expect((await start()).status).toBe(201);

    const removed = await call(`/api/workspaces/${ws}/credentials/${old}`, owner.cookie, {
      method: "DELETE",
    });
    expect(removed.body).toEqual({ profiles: ["Cloud", "Twin"] });
    // It is gone from every list, and so is the key itself.
    const left = (await call(`/api/workspaces/${ws}/credentials`, owner.cookie)) as {
      body: { credentials: Credential[] };
    };
    expect(left.body.credentials).toEqual([]);
    const again = await call(`/api/workspaces/${ws}/credentials/${old}`, owner.cookie, {
      method: "DELETE",
    });
    expect(again.status).toBe(404);
    const row = await booted.db.db.query.providerCredentials.findFirst({
      where: (one, { eq }) => eq(one.id, old),
    });
    expect(row?.ciphertext.length).toBe(0);
    expect(row).toMatchObject({ hint: null, baseUrl: null });

    // A test of the key that was under way when it went does not bring it back.
    await setCredentialStatus(booted.db.db, old, "invalid");

    // Its brains are still there, and say so; no session and no call runs on one.
    const listed = (await call(`/api/workspaces/${ws}/model-profiles`, owner.cookie)) as {
      body: { profiles: { name: string; credential_removed: boolean }[] };
    };
    expect(listed.body.profiles).toMatchObject([
      { name: "Cloud", credential_removed: true },
      { name: "Twin", credential_removed: true },
    ]);
    opened.length = 0;
    const refused = await start();
    expect(refused.body).toMatchObject({
      status: "error",
      status_message: expect.stringContaining("the credential of the brain Cloud was removed"),
    });
    expect(opened).toEqual([]);
    const minted = (await call(`/api/workspaces/${ws}/virtual-keys`, owner.cookie, {
      method: "POST",
      json: { name: "ci", subject_type: "external" },
    })) as { body: { key: string } };
    for (const [path, body] of [
      ["/v1/chat/completions", { messages: [{ role: "user", content: "hi" }] }],
      ["/v1/embeddings", { input: ["hi"] }],
    ] as const) {
      const answer = await fetch(`${base}${path}`, {
        method: "POST",
        headers: { authorization: `Bearer ${minted.body.key}`, "content-type": "application/json" },
        body: JSON.stringify({ model: "Cloud", ...body }),
      });
      expect(await answer.text(), path).toContain("the credential of the brain Cloud was removed");
      expect(answer.status, path).toBeGreaterThanOrEqual(400);
    }

    // Made again on another credential it works, and nothing of the old one is kept for it.
    for (const id of [cloud.id, twin.id]) {
      await call(`/api/workspaces/${ws}/model-profiles/${id}`, owner.cookie, { method: "DELETE" });
    }
    expect(
      await booted.db.db.query.providerCredentials.findFirst({
        where: (one, { eq }) => eq(one.id, old),
      }),
    ).toBeUndefined();
    const fresh = await brain("Cloud", await credential("New key"));
    expect(fresh.credential_removed).toBe(false);
  }, 60_000);
});

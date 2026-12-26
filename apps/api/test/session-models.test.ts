import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FakeEngine } from "@perch/engines";
import { createInProcessRunner } from "@perch/runner";
import type { Booted } from "../src/boot.ts";
import { findProject, updateProject } from "../src/repos/projects.ts";
import { type RunningServer, serve } from "../src/server.ts";
import { bootTestApp } from "../src/testing.ts";

/**
 * Which models a session may run on (spec §5.7 "per-channel and per-project model allow-lists";
 * ADR-0101, ADR-0196). The policy is asked when a session is opened, by whatever opened it, and
 * again on every turn, so a rule written this afternoon holds for a session opened this morning.
 * A refusal is a 451 and one `policy.violation`.
 */

let booted: Booted;
let running: RunningServer;
let base = "";
let projectsDir = "";
let ws = "";
/** The project the rules are about, and one nothing is said about. */
let payroll = { id: "", key: "" };
let open = { id: "", key: "" };
let room = "";
const fake = new FakeEngine();

type Person = { cookie: string; id: string };
let ada: Person;
let mo: Person;
const violations: { rule: string; subjectType: string; details?: Record<string, unknown> }[] = [];

beforeAll(async () => {
  booted = await bootTestApp({}, { engines: [fake], sessions: { silenceMs: 60_000 } });
  projectsDir = mkdtempSync(join(tmpdir(), "perch-session-models-"));
  booted.runners.attach(createInProcessRunner({ projectsDir, portsIntervalMs: 0 }));
  running = serve(booted, { port: 0, hostname: "127.0.0.1" });
  base = running.url;
  booted.bus.subscribe("policy.violation", (event) => {
    violations.push(event.payload as (typeof violations)[number]);
  });
  ada = await signUp("Ada", "ada-models@perch.test");
  mo = await signUp("Mo", "mo-models@perch.test");
  ws = (await call<{ id: string }>("/api/workspaces", ada, { json: { name: "Model Nest" } })).body
    .id;
  const invite = await call<{ accept_url: string }>(`/api/workspaces/${ws}/invites`, ada, {
    json: { email: "mo-models@perch.test", role: "member" },
  });
  const code = invite.body.accept_url.split("/invite/")[1] ?? "";
  await call(`/api/invites/${code}/accept`, mo, { method: "POST" });
  payroll = await readyProject("Payroll");
  open = await readyProject("Open");
  room = (
    await call<{ id: string }>(`/api/workspaces/${ws}/channels`, ada, {
      json: { type: "public", name: "local-only" },
    })
  ).body.id;
}, 60_000);

afterAll(async () => {
  await running.stop();
  rmSync(projectsDir, { recursive: true, force: true });
});

beforeEach(() => {
  violations.length = 0;
});

async function call<T = unknown>(
  path: string,
  who: Person,
  init: { method?: string; json?: unknown } = {},
) {
  const res = await fetch(`${base}${path}`, {
    method: init.method ?? (init.json === undefined ? "GET" : "POST"),
    headers: { cookie: who.cookie, "content-type": "application/json", origin: base },
    body: init.json === undefined ? undefined : JSON.stringify(init.json),
  });
  const text = await res.text();
  return { status: res.status, body: (text ? JSON.parse(text) : null) as T };
}

async function signUp(name: string, email: string): Promise<Person> {
  const res = await fetch(`${base}/api/auth/sign-up/email`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: base },
    body: JSON.stringify({ name, email, password: "correct horse battery staple" }),
  });
  const cookie = res.headers
    .getSetCookie()
    .map((c) => c.split(";")[0] ?? "")
    .join("; ");
  return { cookie, id: (await call<{ id: string }>("/api/me", { cookie, id: "" })).body.id };
}

async function readyProject(name: string): Promise<{ id: string; key: string }> {
  const { id } = (
    await call<{ id: string }>(`/api/workspaces/${ws}/projects`, ada, { json: { name } })
  ).body;
  const deadline = Date.now() + 20_000;
  for (;;) {
    const row = await findProject(booted.db.db, ws, id);
    if (row?.status === "ready") {
      await updateProject(booted.db.db, id, { defaultEngine: "fake" });
      return { id, key: row.key };
    }
    if (Date.now() > deadline) throw new Error("the project was never ready");
    await Bun.sleep(50);
  }
}

async function workspacePolicy(yaml: string): Promise<void> {
  const saved = await call(`/api/workspaces/${ws}/policy`, ada, { method: "PUT", json: { yaml } });
  expect(saved.status).toBe(200);
}

type SessionBody = { id: string; status: string; turns: number; last_seq: number };
type Refused = { error: { code: string; message: string; details: { rule: string } } };

const sessionsOf = (project: string) => `/api/workspaces/${ws}/projects/${project}/sessions`;
const listed = async (project: string) =>
  (await call<{ sessions: SessionBody[] }>(sessionsOf(project), ada)).body.sessions.length;
const CLOUD = { provider: "openai", model_id: "gpt-5" };
const LOCAL = { provider: "ollama", model_id: "llama3.2" };

async function settled(id: string): Promise<SessionBody> {
  const deadline = Date.now() + 10_000;
  for (;;) {
    const { body } = await call<SessionBody>(`/api/sessions/${id}`, ada);
    if (body.status !== "running") return body;
    if (Date.now() > deadline) throw new Error("the round never ended");
    await Bun.sleep(20);
  }
}

describe("the model a session runs on", () => {
  test("is asked about when it is opened, by project, before anything is made", async () => {
    await workspacePolicy(`models: { projects: { ${payroll.key}: { deny: ["openai/*"] } } }`);
    const before = await listed(payroll.id);
    const refused = await call<Refused>(sessionsOf(payroll.id), ada, {
      json: { model: CLOUD, prompt: "hello" },
    });
    expect(refused.status).toBe(451);
    expect(refused.body.error).toMatchObject({
      code: "policy_violation",
      details: { rule: `models.projects.${payroll.key}.deny` },
    });
    expect(violations).toHaveLength(1);
    expect(violations[0]).toMatchObject({
      rule: `models.projects.${payroll.key}.deny`,
      subjectType: "user",
      details: { kind: "model", projectId: payroll.id },
    });
    expect(await listed(payroll.id)).toBe(before);

    // What it allows, and what it says nothing about, open as they did.
    expect((await call(sessionsOf(payroll.id), ada, { json: { model: LOCAL } })).status).toBe(201);
    expect((await call(sessionsOf(open.id), ada, { json: { model: CLOUD } })).status).toBe(201);
    expect(violations).toHaveLength(1);
  }, 30_000);

  test("and again on every turn, so a rule written later holds for a session already open", async () => {
    await workspacePolicy("version: 1");
    const opened = await call<SessionBody>(sessionsOf(payroll.id), ada, {
      json: { model: CLOUD, prompt: "hello" },
    });
    expect(opened.status).toBe(201);
    const before = await settled(opened.body.id);
    expect(before.turns).toBe(1);

    await workspacePolicy(`models: { projects: { ${payroll.key}: { allow: ["ollama/*"] } } }`);
    const refused = await call<Refused>(`/api/sessions/${before.id}/turns`, ada, {
      json: { text: "one more" },
    });
    expect(refused.status).toBe(451);
    expect(refused.body.error.details.rule).toBe(`models.projects.${payroll.key}.allow`);
    expect(violations).toHaveLength(1);
    // The session is as it was: nothing sent, nothing written, and usable again if the rule goes.
    expect(await settled(before.id)).toMatchObject({
      status: "idle",
      turns: 1,
      last_seq: before.last_seq,
    });
    // A fork would carry the refused model along.
    expect((await call(`/api/sessions/${before.id}/fork`, ada, { method: "POST" })).status).toBe(
      451,
    );
    await workspacePolicy("version: 1");
    const again = await call(`/api/sessions/${before.id}/turns`, ada, { json: { text: "now?" } });
    expect(again.status).toBe(202);
    await settled(before.id);
  }, 30_000);

  test("the engine's own choice is a model nobody named, so an allow-list has to name it", async () => {
    await workspacePolicy('models: { allow: ["ollama/*"] }');
    const refused = await call<Refused>(sessionsOf(open.id), ada, { json: {} });
    expect(refused.status).toBe(451);
    // Nothing in the app is called that, so the refusal says what it is and both ways out.
    const { message } = refused.body.error;
    expect(message).toContain("agent's own sign-in");
    expect(message).toContain("Pick a brain with a key");
    expect(message).toContain("to add engine/default to the list");
    await workspacePolicy('models: { deny: ["engine/default"] }');
    const denied = await call<Refused>(sessionsOf(open.id), ada, { json: {} });
    expect(denied.status).toBe(451);
    expect(denied.body.error.message).toContain("Pick a brain with a key");
    await workspacePolicy('models: { allow: ["ollama/*", "engine/default"] }');
    expect((await call(sessionsOf(open.id), ada, { json: {} })).status).toBe(201);
  }, 30_000);

  test("a name an agent is never told is not what it runs on", async () => {
    // An ACP agent takes no model from Perch. With no brain it is on its own sign-in, whatever the
    // request calls it, so calling it local does not make it so.
    const acp = (model?: typeof LOCAL) =>
      call<Refused>(sessionsOf(open.id), ada, {
        json: { engine: "acp", ...(model ? { model } : {}) },
      });
    await workspacePolicy('models: { allow: ["ollama/*"] }');
    const refused = await acp(LOCAL);
    expect(refused.status).toBe(451);
    expect(refused.body.error.message).toContain("engine/default");
    expect(violations).toHaveLength(1);
    // And a name that is refused is refused, told or not.
    await workspacePolicy('models: { deny: ["openai/*"] }');
    expect((await acp(CLOUD)).status).toBe(451);
    expect((await acp(LOCAL)).status).toBe(201);
  }, 30_000);

  test("nor is a brain that hands the agent no key, because the agent is on its own login then too", async () => {
    const by = { actor: { type: "user" as const, id: ada.id }, meta: {} };
    const brain = async (name: string, credential?: { secret?: string; baseUrl?: string }) => {
      const provider = credential?.secret ? "openai" : "ollama";
      const row = credential
        ? await booted.brains.addCredential({
            workspaceId: ws,
            userId: ada.id,
            provider,
            kind: credential.secret ? "api_key" : "endpoint",
            scope: "workspace",
            label: name,
            ...credential,
            by,
          })
        : null;
      return booted.brains.addProfile({
        workspaceId: ws,
        userId: ada.id,
        name,
        provider,
        modelId: provider === "ollama" ? "llama3.2" : "gpt-5",
        ...(row ? { credentialId: row.id } : {}),
        by,
      });
    };
    const on = (profile: { id: string }, engine: string) =>
      call<Refused>(sessionsOf(open.id), ada, { json: { engine, model_profile_id: profile.id } });
    const bare = await brain("Local");
    const endpoint = await brain("Local box", { baseUrl: "http://127.0.0.1:11434/v1" });
    const keyed = await brain("Keyed", { secret: "sk-workspace-000000" });

    await workspacePolicy('models: { allow: ["ollama/*", "openai/*"] }');
    for (const profile of [bare, endpoint]) {
      const refused = await on(profile, "acp");
      expect(refused.status, profile.name).toBe(451);
      expect(refused.body.error.message, profile.name).toContain("engine/default");
      // An engine that is started on the session's model does run it.
      expect((await on(profile, "fake")).status, profile.name).toBe(201);
    }
    // A brain by its name is on the list, and what the agent would run on is still not.
    await workspacePolicy('models: { allow: ["Local"] }');
    expect((await on(bare, "acp")).status).toBe(451);
    await workspacePolicy('models: { allow: ["openai/*"] }');
    expect((await on(keyed, "acp")).status).toBe(201);
    await workspacePolicy('models: { allow: ["ollama/*", "engine/default"] }');
    expect((await on(bare, "acp")).status).toBe(201);
  }, 30_000);

  test("a member's own project policy cannot let it back in", async () => {
    await workspacePolicy(
      `models: { allow: ["ollama/*"], projects: { ${payroll.key}: { deny: ["openai/*"] } } }`,
    );
    const saved = await call(`/api/workspaces/${ws}/projects/${payroll.id}/policy`, mo, {
      method: "PUT",
      json: { yaml: `models: { allow: ["**"], projects: { ${payroll.key}: {} } }` },
    });
    expect(saved.status).toBe(200);
    expect((await call(sessionsOf(payroll.id), mo, { json: { model: CLOUD } })).status).toBe(451);
    // The dry run is the same question, so it has the same answer without the project being named twice.
    const dry = await call<{ allow: boolean; rule: string }>(
      `/api/workspaces/${ws}/policy/evaluate`,
      mo,
      { json: { request: { kind: "model", ref: "openai/gpt-5" }, project_id: payroll.id } },
    );
    expect(dry.body).toMatchObject({ allow: false, rule: `models.projects.${payroll.key}.deny` });
    // What it may do is ask for less.
    await call(`/api/workspaces/${ws}/projects/${payroll.id}/policy`, mo, {
      method: "PUT",
      json: { yaml: 'models: { deny: ["ollama/llama*"] }' },
    });
    expect((await call(sessionsOf(payroll.id), mo, { json: { model: LOCAL } })).status).toBe(451);
    await call(`/api/workspaces/${ws}/projects/${payroll.id}/policy`, mo, {
      method: "PUT",
      json: { yaml: "version: 1" },
    });
  }, 30_000);

  test("a brain named beside a model has to be that model, and one of this workspace's", async () => {
    await workspacePolicy('models: { deny: ["openai/*"] }');
    const by = { actor: { type: "user" as const, id: ada.id }, meta: {} };
    const cloud = await booted.brains.addProfile({
      workspaceId: ws,
      userId: ada.id,
      name: "Cloud",
      provider: "openai",
      modelId: "gpt-5",
      by,
    });
    // Named as something local, it would have been allowed and run on the cloud key.
    const lied = await call(sessionsOf(open.id), ada, {
      json: { model: { ...LOCAL, profile_id: cloud.id } },
    });
    expect(lied.status).toBe(422);
    const unknown = await call(sessionsOf(open.id), ada, {
      json: { model: { ...LOCAL, profile_id: crypto.randomUUID() } },
    });
    expect(unknown.status).toBe(404);
    const named = await call(sessionsOf(open.id), ada, { json: { model_profile_id: cloud.id } });
    expect(named.status).toBe(451);
  }, 30_000);

  test("whatever opened it: the board, a run for the night, and the editor's own lane", async () => {
    await workspacePolicy(
      `models: { projects: { ${payroll.key}: { allow: ["ollama/*"] } }, channels: { local-only: { allow: ["ollama/*"] } } }`,
    );
    const item = await call<{ id: string }>(
      `/api/workspaces/${ws}/projects/${payroll.id}/work-items`,
      ada,
      { json: { title: "Fix the header" } },
    );
    expect(item.status).toBe(201);
    const started = await call(`/api/work-items/${item.body.id}/start-session`, ada, { json: {} });
    expect(started.status).toBe(451);
    // Said once, though a worktree that cannot be made has the board try without one.
    expect(violations).toHaveLength(1);

    // The channel a run reports in has a say as well, in a project nothing is said about.
    const night = await call<Refused>(`${sessionsOf(open.id)}/background`, ada, {
      json: { prompt: "overnight", channel_id: room },
    });
    expect(night.status).toBe(451);
    expect(night.body.error.details.rule).toBe("models.channels.local-only.allow");

    // The inline session was opened while it was allowed; each round asks all the same.
    const project = await findProject(booted.db.db, ws, payroll.id);
    if (!project) throw new Error("no project");
    const edit = () =>
      booted.sessions.inlineEdit({
        project,
        userId: ada.id,
        path: "a.ts",
        selection: "a",
        instruction: "b",
        // Named, because the editor has no picker and this runner has no agent of its own.
        engine: "fake",
        by: { actor: { type: "user", id: ada.id }, meta: {} },
      });
    await workspacePolicy("version: 1");
    await edit();
    await workspacePolicy(`models: { projects: { ${payroll.key}: { allow: ["ollama/*"] } } }`);
    violations.length = 0;
    await expect(edit()).rejects.toMatchObject({ code: "policy_violation", status: 451 });
    expect(violations).toHaveLength(1);
  }, 30_000);

  test("an agent bot asked in a pinned channel says so in the thread, and opens nothing", async () => {
    await workspacePolicy('models: { channels: { local-only: { allow: ["ollama/*"] } } }');
    const bot = await call<{ id: string }>(`/api/workspaces/${ws}/bots`, ada, {
      json: {
        handle: "dawn",
        name: "Dawn",
        visibility: "workspace",
        spec: { engine: "fake", projects: ["Open"], triggers: [{ on: "mention" }] },
      },
    });
    await call(`/api/workspaces/${ws}/bots/${bot.body.id}/install`, ada, {
      json: { channel_id: room },
    });
    const before = await listed(open.id);
    const asked = await call<{ id: string }>(
      `/api/workspaces/${ws}/channels/${room}/messages`,
      ada,
      { json: { text: "<@dawn> have a look" } },
    );
    await booted.bots.settled();
    const thread = await call<{ messages: { author_type: string; blocks: { text?: string }[] }[] }>(
      `/api/workspaces/${ws}/messages/${asked.body.id}/thread`,
      ada,
    );
    const said = thread.body.messages.filter((row) => row.author_type === "bot");
    expect(JSON.stringify(said)).toContain("this channel lists the models it allows");
    expect(JSON.stringify(said)).toContain("Pick a brain with a key");
    expect(await listed(open.id)).toBe(before);
    expect(violations).toHaveLength(1);
    expect(violations[0]).toMatchObject({
      rule: "models.channels.local-only.allow",
      subjectType: "bot",
      subjectId: bot.body.id,
    });
  }, 30_000);
});

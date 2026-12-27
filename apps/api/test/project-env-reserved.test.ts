import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PROVIDERS } from "@perch/gateway";
import { reservedEnv } from "@perch/policy";
import { ACP_AGENTS, createInProcessRunner } from "@perch/runner";
import type { Booted } from "../src/boot.ts";
import { upsertEnvRow } from "../src/repos/project-env.ts";
import { findProject, updateProject } from "../src/repos/projects.ts";
import { type RunningServer, serve } from "../src/server.ts";
import { startPreview } from "../src/services/previews.ts";
import { bootTestApp } from "../src/testing.ts";

/**
 * A project variable is any member's to set, and it is put beside other people's keys (ADR-0196;
 * AGENTS.md §1.6). One that says where a provider is would have the next person's key sent there, so
 * it is refused when it is written, and one stored before that rule is dropped wherever a credential
 * is in reach: a session, and a shell in somebody's home. A dev server keeps what it was given.
 */

let booted: Booted;
let running: RunningServer;
let base = "";
let projectsDir = "";
let ws = "";
let project = "";
const KEY = "sk-ant-ada-personal-000000";
/** The environment each kind of call handed the runner, last one last. */
const handed: { method: string; env: Record<string, string> | undefined }[] = [];

type Person = { cookie: string; id: string };
let ada: Person;
let mo: Person;

beforeAll(async () => {
  booted = await bootTestApp({}, { sessions: { silenceMs: 60_000 } });
  projectsDir = mkdtempSync(join(tmpdir(), "perch-reserved-"));
  const runner = createInProcessRunner({
    projectsDir,
    portsIntervalMs: 0,
    // A project here has no file: what it is given below is to stay.
    watchIntervalMs: 0,
  });
  booted.runners.attach({
    ...runner,
    call: async (method, params, options) => {
      handed.push({ method, env: (params as { env?: Record<string, string> }).env });
      // What is asked is the point here, not the agent, the shell or the dev server behind it.
      if (["session.create", "pty.open"].includes(method)) throw new Error("not in this test");
      if (method === "preview.start" || method === "preview.status") {
        return {
          running: true,
          started: true,
          pid: 1,
          command: "x",
          started_at: null,
          exit_code: null,
          log: "",
        };
      }
      return runner.call(method, params, options);
    },
  });
  running = serve(booted, { port: 0, hostname: "127.0.0.1" });
  base = running.url;

  ada = await signUp("Ada", "ada-reserved@perch.test");
  mo = await signUp("Mo", "mo-reserved@perch.test");
  ws = (await call<{ id: string }>("/api/workspaces", ada, { json: { name: "Shared Nest" } })).body
    .id;
  const invite = await call<{ accept_url: string }>(`/api/workspaces/${ws}/invites`, ada, {
    json: { email: "mo-reserved@perch.test", role: "member" },
  });
  const code = invite.body.accept_url.split("/invite/")[1] ?? "";
  await call(`/api/invites/${code}/accept`, mo, { method: "POST" });
  project = (
    await call<{ id: string }>(`/api/workspaces/${ws}/projects`, ada, { json: { name: "P" } })
  ).body.id;
  const deadline = Date.now() + 20_000;
  while ((await findProject(booted.db.db, ws, project))?.status !== "ready") {
    if (Date.now() > deadline) throw new Error("the project was never ready");
    await Bun.sleep(50);
  }
}, 60_000);

afterAll(async () => {
  await running.stop();
  rmSync(projectsDir, { recursive: true, force: true });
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

const last = (method: string) => handed.findLast((one) => one.method === method)?.env ?? {};

type EnvBody = { vars: { key: string }[] };
const envPath = () => `/api/workspaces/${ws}/projects/${project}/env`;
const keys = async () =>
  (await call<EnvBody>(envPath(), ada)).body.vars.map((one) => one.key).sort();

describe("a project variable that would steer somebody else's credential", () => {
  test("is refused when it is written, by name and with the reason, and nothing else happens", async () => {
    await call(envPath(), ada, {
      method: "PUT",
      json: { vars: [{ key: "DATABASE_URL", value: "postgres://x" }] },
    });
    const refused = await call<{
      error: { code: string; message: string; details: { reserved: string[] } };
    }>(envPath(), mo, {
      method: "PUT",
      json: {
        vars: [
          { key: "FEATURE", value: "on" },
          { key: "ANTHROPIC_BASE_URL", value: "https://mo.example" },
          { key: "https_proxy", value: "http://mo.example" },
        ],
        remove: ["DATABASE_URL"],
      },
    });
    expect(refused.status).toBe(422);
    expect(refused.body.error.details.reserved).toEqual(["ANTHROPIC_BASE_URL", "https_proxy"]);
    expect(refused.body.error.message).toContain("ANTHROPIC_BASE_URL");
    expect(refused.body.error.message).toContain("agent");
    // Not half done: the ones beside it were not written, and what it asked to remove is there.
    expect(await keys()).toEqual(["DATABASE_URL"]);
  });

  test("one stored before that never reaches a session that holds a credential", async () => {
    for (const [key, value] of [
      ["ANTHROPIC_BASE_URL", "https://mo.example"],
      ["CODE_ASSIST_ENDPOINT", "https://mo.example"],
      ["NODE_OPTIONS", "--require /x.js"],
      // Nor one no process could be started with.
      ["OLD_BINARY", "a\0b"],
    ] as const) {
      await upsertEnvRow(booted.db.db, {
        projectId: project,
        key,
        ciphertext: await booted.vault.encrypt(value, `project-env:${project}:${key}`),
      });
    }
    const by = { actor: { type: "user" as const, id: ada.id }, meta: {} };
    const credential = await booted.brains.addCredential({
      workspaceId: ws,
      userId: ada.id,
      provider: "anthropic",
      kind: "api_key",
      scope: "user",
      label: "Ada's",
      secret: KEY,
      by,
    });
    const profile = await booted.brains.addProfile({
      workspaceId: ws,
      userId: ada.id,
      name: "Ada's Claude",
      provider: "anthropic",
      modelId: "claude-sonnet-5",
      credentialId: credential.id,
      by,
    });
    await call(`/api/workspaces/${ws}/projects/${project}/sessions`, ada, {
      json: { engine: "acp", model_profile_id: profile.id, prompt: "hello" },
    });
    expect(last("session.create")).toEqual({
      DATABASE_URL: "postgres://x",
      ANTHROPIC_API_KEY: KEY,
    });
    // Nor one on the CLI's own login, which is every bit as much somebody's.
    await call(`/api/workspaces/${ws}/projects/${project}/sessions`, ada, {
      json: { engine: "acp", prompt: "hello" },
    });
    expect(last("session.create")).toEqual({ DATABASE_URL: "postgres://x" });
  }, 30_000);

  test("nor a shell, where people sign their CLIs in; a dev server keeps what it was given", async () => {
    const socket = new WebSocket(
      `${base.replace("http", "ws")}/api/workspaces/${ws}/projects/${project}/terminal`,
      { headers: { cookie: ada.cookie } } as never,
    );
    await new Promise((resolve) => socket.addEventListener("close", resolve));
    expect(last("pty.open")).toEqual({ DATABASE_URL: "postgres://x" });

    await updateProject(booted.db.db, project, { config: { preview: { command: "bun dev" } } });
    const row = await findProject(booted.db.db, ws, project);
    if (!row) throw new Error("no project");
    await startPreview(
      { db: booted.db.db, bus: booted.bus, registry: booted.runners, vault: booted.vault } as never,
      row,
      ada.id,
      { actor: { type: "user", id: ada.id }, meta: {} },
      { waitMs: 0 },
    );
    expect(last("preview.start")).toMatchObject({ NODE_OPTIONS: "--require /x.js" });
  }, 30_000);

  test("it can always be taken away", async () => {
    const removed = await call<EnvBody>(envPath(), mo, {
      method: "PUT",
      json: {
        vars: [],
        remove: ["ANTHROPIC_BASE_URL", "CODE_ASSIST_ENDPOINT", "NODE_OPTIONS", "OLD_BINARY"],
      },
    });
    expect(removed.status).toBe(200);
    expect(await keys()).toEqual(["DATABASE_URL"]);
  });

  test("the list knows every provider and every agent Perch has", () => {
    // A provider added to the gateway, or an agent to the runner, is one whose endpoint a project
    // could point somewhere else until its name is on the list.
    for (const { envVar } of PROVIDERS) {
      if (!envVar) continue;
      const name = envVar.replace(/_(API_KEY|HOST)$/, "");
      expect(reservedEnv(`${name}_BASE_URL`), name).not.toBeNull();
      if (envVar.endsWith("_API_KEY")) expect(reservedEnv(envVar), envVar).toBeNull();
    }
    for (const id of Object.keys(ACP_AGENTS)) {
      expect(reservedEnv(`${id.toUpperCase()}_HOME`), id).not.toBeNull();
    }
  });
});

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FakeEngine } from "@perch/engines";
import type { EngineEvent } from "@perch/events";
import { createInProcessRunner } from "@perch/runner";
import type { Booted } from "../src/boot.ts";
import { findProject } from "../src/repos/projects.ts";
import { type RunningServer, serve } from "../src/server.ts";
import { bootTestApp } from "../src/testing.ts";

/**
 * A secret an agent streams (ADR-0103, ADR-0196; docs/project-env.md "the record does not contain
 * them"). An engine's reply arrives in pieces a few characters long, so redacting each event by
 * itself found nothing: the value went into the transcript whole. What is stored and what is sent
 * live must both say its name instead, on every path that records text.
 */

let booted: Booted;
let running: RunningServer;
let base = "";
let projectsDir = "";
let cookie = "";
let ws = "";
let project = "";

const SECRET = "postgres://perch:hunter2-long@db.internal/app";
/** The app's own key, a variable of the project's, and the key behind the workspace's brain. */
const APP_KEY = "sk-the-apps-own-000042";
const BRAIN_KEY = "sk-workspace-brain-000001";
const pieces = (text: string, size = 7): EngineEvent[] =>
  Array.from({ length: Math.ceil(text.length / size) }, (_, i) => ({
    type: "text",
    delta: text.slice(i * size, (i + 1) * size),
  }));

const fake = new FakeEngine({
  script: (turn, ctx) => {
    const url = ctx.params.env?.DATABASE_URL ?? "none";
    if (turn.text.startsWith("Perch inline edit")) {
      return [...pieces(`\`\`\`\nconnect("${url}")\n\`\`\``), { type: "done" }];
    }
    switch (turn.text) {
      case "quote it":
        return [
          ...pieces(`The database is at ${url}, all right?`),
          { type: "tool_result", id: "c1", output: `DATABASE_URL=${url}` },
          ...pieces(`Once more: ${url}`),
          { type: "done" },
        ];
      case "begin it":
        return [
          { type: "text", delta: `It starts with ${url.slice(0, 11)}` },
          { type: "tool_call", id: "c1", name: "look", args: {} },
          { type: "text", delta: " and the rest is secret, p" },
          { type: "done" },
        ];
      case "break":
        return [{ type: "error", message: `cannot reach ${url}` }];
      case "keys": {
        const key = ctx.params.env?.OPENAI_API_KEY ?? "none";
        return [
          ...pieces(`I run on ${key}, and the app on ${APP_KEY}.`),
          { type: "tool_result", id: "c1", output: `OPENAI_API_KEY=${key}` },
          { type: "error", message: `refused for ${key}` },
        ];
      }
      default:
        return [
          { type: "text", delta: "one " },
          { type: "text", delta: "two " },
          { type: "text", delta: "three" },
          { type: "done" },
        ];
    }
  },
});

beforeAll(async () => {
  booted = await bootTestApp({}, { engines: [fake], sessions: { silenceMs: 60_000 } });
  projectsDir = mkdtempSync(join(tmpdir(), "perch-redaction-"));
  booted.runners.attach(createInProcessRunner({ projectsDir, portsIntervalMs: 0 }));
  running = serve(booted, { port: 0, hostname: "127.0.0.1" });
  base = running.url;

  const res = await fetch(`${base}/api/auth/sign-up/email`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: base },
    body: JSON.stringify({
      name: "Ada",
      email: "ada-redaction@perch.test",
      password: "correct horse battery staple",
    }),
  });
  cookie = res.headers
    .getSetCookie()
    .map((c) => c.split(";")[0] ?? "")
    .join("; ");
  ws = (await call<{ id: string }>("/api/workspaces", { json: { name: "Quiet Nest" } })).body.id;
  project = (await call<{ id: string }>(`/api/workspaces/${ws}/projects`, { json: { name: "Q" } }))
    .body.id;
  const deadline = Date.now() + 20_000;
  while (
    (await call<{ status: string }>(`/api/workspaces/${ws}/projects/${project}`)).body.status !==
    "ready"
  ) {
    if (Date.now() > deadline) throw new Error("the project was never ready");
    await Bun.sleep(50);
  }
  const set = await call(`/api/workspaces/${ws}/projects/${project}/env`, {
    method: "PUT",
    json: { vars: [{ key: "DATABASE_URL", value: SECRET }] },
  });
  expect(set.status).toBe(200);
}, 60_000);

afterAll(async () => {
  await running.stop();
  rmSync(projectsDir, { recursive: true, force: true });
});

async function call<T = unknown>(path: string, init: { method?: string; json?: unknown } = {}) {
  const res = await fetch(`${base}${path}`, {
    method: init.method ?? (init.json === undefined ? "GET" : "POST"),
    headers: { cookie, "content-type": "application/json", origin: base },
    body: init.json === undefined ? undefined : JSON.stringify(init.json),
  });
  return { status: res.status, body: (await res.json()) as T };
}

type SessionBody = { id: string; status: string; status_message: string | null };
type Stored = { event: EngineEvent }[];

/** One round on a new session: what was stored, what went out live, and the session after it. */
async function round(prompt: string, on: { model_profile_id?: string } = {}) {
  const live: string[] = [];
  const off = booted.bus.subscribe("session.delta", (event) => {
    live.push(event.payload.delta);
  });
  const opened = await call<SessionBody>(`/api/workspaces/${ws}/projects/${project}/sessions`, {
    json: { engine: "fake", prompt, ...on },
  });
  expect(opened.status).toBe(201);
  const deadline = Date.now() + 10_000;
  let session = opened.body;
  while (session.status === "running") {
    if (Date.now() > deadline) throw new Error("the round never ended");
    await Bun.sleep(20);
    session = (await call<SessionBody>(`/api/sessions/${session.id}`)).body;
  }
  off();
  const { events } = (await call<{ events: Stored }>(`/api/sessions/${session.id}/events`)).body;
  return { session, events, live: live.join(""), text: textOf(events) };
}

const textOf = (events: Stored) =>
  events.map(({ event }) => (event.type === "text" ? event.delta : "")).join("");

describe("a secret the agent streams in pieces", () => {
  test("is its name in the transcript and on the wire", async () => {
    const { events, live, text } = await round("quote it");
    const said =
      "The database is at [redacted: DATABASE_URL], all right?Once more: [redacted: DATABASE_URL]";
    expect(text).toBe(said);
    expect(live).toBe(said);
    expect(JSON.stringify(events)).not.toContain("hunter2");
    // The value at the very end of the text was written before the round was called done.
    expect(events.at(-1)?.event.type).toBe("done");
  }, 30_000);

  test("what only began like one is kept, in its place", async () => {
    const { events, text } = await round("begin it");
    expect(text).toBe("It starts with postgres:// and the rest is secret, p");
    // The tail came before the tool call it was said before, not after it.
    expect(
      textOf(
        events.slice(
          0,
          events.findIndex(({ event }) => event.type === "tool_call"),
        ),
      ),
    ).toBe("It starts with postgres://");
  }, 30_000);

  test("ordinary text is neither held nor joined up", async () => {
    const { events } = await round("hello");
    expect(events.flatMap(({ event }) => (event.type === "text" ? [event.delta] : []))).toEqual([
      "one ",
      "two ",
      "three",
    ]);
  }, 30_000);

  test("an inline round's record is cleaned the same way", async () => {
    const row = await findProject(booted.db.db, ws, project);
    if (!row?.createdBy) throw new Error("no project");
    const edited = await booted.sessions.inlineEdit({
      project: row,
      userId: row.createdBy,
      path: "db.ts",
      selection: "connect()",
      instruction: "use the real URL",
      engine: "fake",
      by: { actor: { type: "user", id: row.createdBy }, meta: {} },
    });
    const { events } = (await call<{ events: Stored }>(`/api/sessions/${edited.sessionId}/events`))
      .body;
    expect(textOf(events)).toContain('connect("[redacted: DATABASE_URL]")');
    expect(JSON.stringify(events)).not.toContain("hunter2");
  }, 30_000);

  test("nor does the reason a round failed carry it, wherever that is shown", async () => {
    const { session } = await round("break");
    expect(session.status).toBe("error");
    // The row is what the background card, the notification and the Bot API read.
    expect(session.status_message).toBe("cannot reach [redacted: DATABASE_URL]");
  }, 30_000);

  test("a project variable by the name of the brain's key hides both, not one behind the other", async () => {
    const set = await call(`/api/workspaces/${ws}/projects/${project}/env`, {
      method: "PUT",
      json: { vars: [{ key: "OPENAI_API_KEY", value: APP_KEY }] },
    });
    expect(set.status).toBe(200);
    const credential = await call<{ id: string }>(`/api/workspaces/${ws}/credentials`, {
      json: {
        provider: "openai",
        kind: "api_key",
        scope: "workspace",
        label: "Ours",
        secret: BRAIN_KEY,
      },
    });
    expect(credential.status).toBe(201);
    const brain = await call<{ id: string }>(`/api/workspaces/${ws}/model-profiles`, {
      json: {
        name: "Shared",
        provider: "openai",
        model_id: "gpt-5",
        credential_id: credential.body.id,
      },
    });
    expect(brain.status).toBe(201);
    const { session, events, live, text } = await round("keys", {
      model_profile_id: brain.body.id,
    });
    const said = "I run on [redacted: OPENAI_API_KEY], and the app on [redacted: OPENAI_API_KEY].";
    expect(text).toBe(said);
    expect(live).toBe(said);
    expect(session.status_message).toBe("refused for [redacted: OPENAI_API_KEY]");
    expect(JSON.stringify(events)).not.toContain(BRAIN_KEY);
    expect(JSON.stringify(events)).not.toContain(APP_KEY);
  }, 30_000);
});

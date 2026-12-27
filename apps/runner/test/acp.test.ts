import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { EngineEvent, RunnerNotification } from "@perch/events";
import {
  ACP_AGENTS,
  lastWordsOf,
  pickMode,
  resolveAgentLaunch,
  selectPermissionOption,
} from "../src/acp.ts";
import { worktreePath } from "../src/git.ts";
import { runnerPolicy } from "../src/policy.ts";
import { projectDir } from "../src/projects.ts";
import { SessionManager } from "../src/sessions.ts";
import { removeTree } from "./helpers/tmp.ts";

/**
 * Task 1.9 (spec §3.3 acp, §7.6 session.*): a registry-shaped agent (test/fixtures/acp-agent.ts)
 * is spawned per session; two turns complete with one permission prompt; the agent's edit lands
 * through the client's fs capability with a diff in the tool result; modes map onto the agent's;
 * cancel ends a slow turn; deny reaches the agent; a failing prompt is an error event; paths
 * outside the session's directory are refused; unknown or absent agents are refused at create.
 */

const WS = "0190f2d0-0000-7000-8000-000000000001";
const PROJECT = "0190f2d0-0000-7000-8000-0000000000b1";
const USER = "0190f2d0-0000-7000-8000-0000000000aa";
const ctx = { workspace_id: WS, user_id: USER, cap: "test" } as const;
const fixture = join(import.meta.dir, "fixtures", "acp-agent.ts");
const agents = {
  fake: { name: "Fake Agent", command: process.execPath, args: [fixture] },
  broken: {
    name: "Broken",
    command: process.execPath,
    args: ["-e", "console.error('the ACP package is not installed'); process.exit(3)"],
  },
  ghost: { name: "Ghost", command: "definitely-not-installed-anywhere-xyz" },
  plain: {
    name: "Plain Agent",
    command: process.execPath,
    args: [fixture],
    env: { FAKE_AGENT: "plain" },
  },
  started: {
    name: "Started Agent",
    command: process.execPath,
    args: [fixture],
    startEnv: ({ modelId }: { modelId: string }) => ({ FAKE_MODEL: modelId }),
  },
  held: {
    name: "Held Agent",
    command: process.execPath,
    args: [fixture],
    providers: ["openai"],
  },
  named: {
    name: "Named Agent",
    command: process.execPath,
    args: [
      "-e",
      `process.env.FAKE_AGENT = "plain"; process.env.OPENAI_API_KEY = process.env.ITS_MODEL; await import(${JSON.stringify(fixture)})`,
    ],
    modelEnv: "ITS_MODEL",
  },
};

let root = "";
let events: { session: string; event: EngineEvent }[] = [];
const notifications: RunnerNotification[] = [];
let manager: SessionManager;

const notify = (n: RunnerNotification) => {
  notifications.push(n);
  if (n.method === "session.event")
    events.push({ session: n.params.session_id, event: n.params.event });
};

function eventsOf(session: string): EngineEvent[] {
  return events.filter((e) => e.session === session).map((e) => e.event);
}

async function until(predicate: () => boolean, ms = 15_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("timed out");
    await Bun.sleep(10);
  }
}

function newSession(id: string, extra: Partial<Parameters<SessionManager["create"]>[0]> = {}) {
  return manager.create({
    ...ctx,
    session_id: id,
    project: PROJECT,
    engine: "acp",
    model: { provider: "fake", modelId: "default" },
    mode: "build",
    ...extra,
  });
}

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "perch-acp-"));
  const dir = projectDir(root, WS, PROJECT);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "README.md"), "# Project\n");
  mkdirSync(join(dir, ".git"), { recursive: true });
  writeFileSync(join(dir, ".git", "HEAD"), "ref: refs/heads/main\n");
  manager = new SessionManager({
    root,
    policy: runnerPolicy(),
    notify,
    agents,
    defaultAgent: "fake",
  });
});

afterAll(async () => {
  await manager.closeAll();
  removeTree(root);
});

/** One turn, run to its end, and what it said and spent. */
async function turn(
  id: string,
  text: string,
  extra: Partial<Parameters<SessionManager["send"]>[0]> = {},
) {
  events = events.filter((one) => one.session !== id);
  await manager.send({ ...ctx, session_id: id, turn: { text }, ...extra });
  await until(() => ["done", "error"].includes(eventsOf(id).at(-1)?.type ?? ""));
  const round = eventsOf(id);
  return {
    round,
    said: round.flatMap((event) => (event.type === "text" ? [event.delta] : [])).join(""),
    usage: round.find((event) => event.type === "usage"),
    notes: round.flatMap((event) => (event.type === "tool_result" ? [event.output] : [])),
  };
}

describe("what a session is told to run on, over ACP (ADR-0204)", () => {
  test("the model a session names is the one its agent is on", async () => {
    const id = "0190f2d0-0000-7000-8000-0000000001a1";
    await newSession(id, { model: { provider: "openai", modelId: "small-cheap-model" } });
    expect((await turn(id, "model?")).said).toBe("model: small-cheap-model, at its own");
  }, 30_000);

  test("one the agent does not have, or cannot be told, refuses the session and says what it has", async () => {
    const model = { provider: "openai", modelId: "gpt-9" };
    await expect(newSession("0190f2d0-0000-7000-8000-0000000001a2", { model })).rejects.toThrow(
      "Fake Agent does not offer gpt-9. It has default, gpt-5, gpt-test, gpt-test-mini, llama-test, small-cheap-model. Open the session on a brain with a model it has, or on the engine's own choice.",
    );
    await expect(
      newSession("0190f2d0-0000-7000-8000-0000000001a3", { agent: "plain", model }),
    ).rejects.toThrow(/Plain Agent does not let its model be chosen/);
    // One that reads its model from its environment is told there.
    const id = "0190f2d0-0000-7000-8000-0000000001a4";
    await newSession(id, { agent: "named", model });
    expect((await turn(id, "key?")).said).toBe("OPENAI_API_KEY=gpt-9");
    // One that can be started on a model it does not list has it.
    const started = "0190f2d0-0000-7000-8000-0000000001ab";
    await newSession(started, { agent: "started", model });
    expect((await turn(started, "model?")).said).toBe("model: gpt-9, at its own");
    // And a session on the engine's own choice asks nothing of either.
    const own = "0190f2d0-0000-7000-8000-0000000001a5";
    await newSession(own, { agent: "plain", model: { provider: "engine", modelId: "default" } });
    expect((await turn(own, "model?")).said).toBe("model: default, at its own");
  }, 30_000);

  test("an agent held to its maker's brains is not put on another's that has a model of its name", async () => {
    const at = (id: string, model: { provider: string; modelId: string }, env = {}) =>
      newSession(`0190f2d0-0000-7000-8000-0000000001${id}`, { agent: "held", model, env });
    await expect(at("b1", { provider: "openrouter", modelId: "gpt-5" })).rejects.toThrow(
      "Held Agent does not run on openrouter brains, so this session cannot be put on gpt-5. Open the session on a brain with a model it has, or on the engine's own choice.",
    );
    const custom = { provider: "custom", modelId: "gpt-5" };
    const env = { OPENAI_BASE_URL: "http://127.0.0.1:9/v1", OPENAI_API_KEY: "sk-brain" };
    await expect(at("b2", custom, env)).rejects.toThrow(/does not run on custom brains/);
    // Its maker's, and a model name for whatever it is signed in to.
    await at("b3", { provider: "openai", modelId: "gpt-5" });
    await at("b4", custom);
    expect(ACP_AGENTS.claude?.providers).toEqual(["anthropic"]);
    expect(ACP_AGENTS.codex?.providers).toEqual(["openai", "custom"]);
    expect(ACP_AGENTS.gemini?.providers).toEqual(["google"]);
  }, 30_000);

  test("a brain's endpoint and key go to an agent that takes them over ACP, a project's key does not", async () => {
    const id = "0190f2d0-0000-7000-8000-0000000001a6";
    const model = { provider: "custom", modelId: "gpt-test" };
    const env = { OPENAI_BASE_URL: "http://127.0.0.1:9/v1", OPENAI_API_KEY: "sk-brain" };
    await newSession(id, { model, env });
    expect((await turn(id, "model?")).said).toBe(
      "model: gpt-test, at http://127.0.0.1:9/v1 with Bearer sk-brain",
    );
    const other = "0190f2d0-0000-7000-8000-0000000001a7";
    await newSession(other, { model, env: { OPENAI_API_KEY: "sk-the-projects" } });
    expect((await turn(other, "model?")).said).toBe("model: gpt-test, at its own");
  }, 30_000);

  test("the agents Perch ships are started on what they can run, and on nothing else", () => {
    const endpoint = { baseUrl: "https://api.openai.com/v1", key: "sk-brain" };
    const openai = { provider: "openai", modelId: "gpt-9" };
    const anthropic = { provider: "anthropic", modelId: "claude-9" };
    const codex = ACP_AGENTS.codex?.startEnv;
    expect(codex?.(openai, endpoint)).toEqual({ CODEX_CONFIG: '{"model":"gpt-9"}' });
    // On its own login it is held to the list it gives, which says what it does have.
    expect(codex?.(openai)).toEqual({});
    const claude = ACP_AGENTS.claude?.startEnv;
    expect(claude?.(anthropic)).toEqual({ ANTHROPIC_MODEL: "claude-9" });
    expect(claude?.(openai, endpoint)).toEqual({});
    // A brain on the agent's own login, whose provider nobody was asked for.
    const own = { provider: "custom", modelId: "claude-9" };
    expect(claude?.(own)).toEqual({ ANTHROPIC_MODEL: "claude-9" });
    expect(claude?.(own, endpoint)).toEqual({});
    expect(ACP_AGENTS.gemini?.modelEnv).toBe("GEMINI_MODEL");
  });

  test("the cost of a round is what the session's total grew by", async () => {
    const id = "0190f2d0-0000-7000-8000-0000000001a8";
    await newSession(id);
    for (let i = 0; i < 3; i++) {
      expect((await turn(id, "spend")).usage).toEqual({
        type: "usage",
        input: "spend".length,
        output: 7,
        costUsd: 1,
      });
    }
    expect((await turn(id, "hello there")).usage).toMatchObject({ costUsd: 0 });
  }, 30_000);

  test("servers that come and go are there from the next round, on the model it was on", async () => {
    const id = "0190f2d0-0000-7000-8000-0000000001a9";
    await newSession(id, { model: { provider: "openai", modelId: "gpt-5" } });
    expect((await turn(id, "servers?")).said).toBe("servers: ");
    const mcp_servers = [{ name: "playwright", command: "npx", args: ["-y", "@playwright/mcp"] }];
    expect((await turn(id, "servers?", { mcp_servers })).said).toBe("servers: playwright");
    expect((await turn(id, "servers?")).said).toBe("servers: playwright");
    expect((await turn(id, "model?")).said).toBe("model: gpt-5, at its own");
    expect((await turn(id, "servers?", { mcp_servers: [] })).said).toBe("servers: ");
  }, 30_000);

  test("an agent that takes them only at the start goes on without, and that is said once", async () => {
    const id = "0190f2d0-0000-7000-8000-0000000001aa";
    await newSession(id, { agent: "plain", model: { provider: "engine", modelId: "default" } });
    const mcp_servers = [{ name: "playwright", command: "npx" }];
    const told = await turn(id, "servers?", { mcp_servers });
    expect(told.said).toBe("servers: ");
    expect(told.notes).toEqual([
      "This session goes on without playwright: Plain Agent takes its tools when a session is opened. A new session has them.",
    ]);
    expect((await turn(id, "servers?")).notes).toEqual([]);
    // Another connection to a provider it has one of is as much a new one.
    const other = "0190f2d0-0000-7000-8000-0000000001ac";
    const github = (at: string) => ({ name: "github", url: `http://127.0.0.1:9/mcp/${at}` });
    const model = { provider: "engine", modelId: "default" };
    const first = [{ ...github("one"), token: "a" }];
    await newSession(other, { agent: "plain", model, mcp_servers: first });
    const swapped = await turn(other, "servers?", {
      mcp_servers: [{ ...github("two"), token: "b" }],
    });
    expect(swapped.notes.join()).toContain("goes on without github");
    // A new bearer for the one it has is nothing to tell a person about.
    const signed = await turn(other, "servers?", {
      mcp_servers: [{ ...github("one"), token: "c" }],
    });
    expect(signed.notes).toEqual([]);
  }, 30_000);
});

describe("the ACP adapter (task 1.9)", () => {
  test("two turns with one permission prompt: the edit lands with a diff, usage per turn, modes", async () => {
    const id = "0190f2d0-0000-7000-8000-0000000000e1";
    const created = await newSession(id);
    expect(created.agent).toEqual({ id: "fake", name: "Fake Agent" });
    expect(created.engine_session_id).toMatch(/^fake-/);
    expect(created.modes).toEqual({
      current: "build",
      available: [
        { id: "build", name: "Build" },
        { id: "plan", name: "Plan" },
      ],
    });

    expect(
      await manager.send({ ...ctx, session_id: id, turn: { text: "edit the notes" } }),
    ).toEqual({
      started: true,
    });
    await until(() => eventsOf(id).some((e) => e.type === "permission"));
    const first = eventsOf(id);
    expect(first.map((e) => e.type)).toEqual([
      "text",
      "tool_call",
      "tool_result",
      "tool_call",
      "permission",
    ]);
    expect(first[1]).toMatchObject({ type: "tool_call", id: "call_read", name: "Read README.md" });
    expect(first[2]).toMatchObject({ type: "tool_result", id: "call_read", output: "# Project" });
    const permission = first[4] as Extract<EngineEvent, { type: "permission" }>;
    expect(permission).toMatchObject({ id: "p1", tool: "Edit notes.txt" });
    // A wrong id is refused; a round already running is refused.
    await expect(
      manager.permission({ ...ctx, session_id: id, permission_id: "nope", answer: "allow" }),
    ).rejects.toThrow(/no permission nope/);
    await expect(manager.send({ ...ctx, session_id: id, turn: { text: "again" } })).rejects.toThrow(
      /already running/,
    );
    expect(
      await manager.permission({ ...ctx, session_id: id, permission_id: "p1", answer: "always" }),
    ).toEqual({
      answered: true,
    });
    await until(() => eventsOf(id).at(-1)?.type === "done");
    const done = eventsOf(id);
    expect(done.map((e) => e.type)).toEqual([
      "text",
      "tool_call",
      "tool_result",
      "tool_call",
      "permission",
      "tool_result",
      "text",
      "usage",
      "done",
    ]);
    const result = done[5] as Extract<EngineEvent, { type: "tool_result" }>;
    expect(result.id).toBe("call_edit");
    expect(result.diff).toEqual([
      {
        path: "notes.txt",
        patch: "--- /dev/null\n+++ b/notes.txt\n@@ -1,0 +1,1 @@\n+written by the agent\n",
        additions: 1,
        deletions: 0,
        status: "added",
      },
    ]);
    expect(readFileSync(join(projectDir(root, WS, PROJECT), "notes.txt"), "utf8")).toBe(
      "written by the agent\n",
    );
    expect(
      notifications.some((n) => n.method === "fs.changed" && n.params.paths[0] === "notes.txt"),
    ).toBe(true);
    expect(done[7]).toMatchObject({ type: "usage", input: "edit the notes".length, output: 7 });

    // The second turn, in plan mode: the agent's mode switches and usage is this turn's own.
    events = [];
    await manager.send({ ...ctx, session_id: id, turn: { text: "mode?" }, mode: "plan" });
    await until(() => eventsOf(id).at(-1)?.type === "done");
    const second = eventsOf(id);
    expect(second.map((e) => e.type)).toEqual(["text", "usage", "done"]);
    expect(second[0]).toEqual({ type: "text", delta: "plan" });
    expect(second[1]).toMatchObject({ type: "usage", input: "mode?".length, output: 7 });
    await manager.close(id);
    expect(manager.has(id)).toBe(false);
  }, 30_000);

  test("cancel ends a slow round; deny reaches the agent; a failing prompt is an error event", async () => {
    const id = "0190f2d0-0000-7000-8000-0000000000e2";
    await newSession(id);
    events = [];
    await manager.send({ ...ctx, session_id: id, turn: { text: "slow" } });
    await until(() => eventsOf(id).length >= 2);
    expect(await manager.cancel({ ...ctx, session_id: id })).toEqual({ cancelled: true });
    await until(() => eventsOf(id).at(-1)?.type === "done");
    expect(eventsOf(id).filter((e) => e.type === "text").length).toBeLessThan(100);
    expect(await manager.cancel({ ...ctx, session_id: id })).toEqual({ cancelled: false });

    events = [];
    await manager.send({ ...ctx, session_id: id, turn: { text: "edit" } });
    await until(() => eventsOf(id).some((e) => e.type === "permission"));
    await manager.permission({ ...ctx, session_id: id, permission_id: "p1", answer: "deny" });
    await until(() => eventsOf(id).at(-1)?.type === "done");
    const denied = eventsOf(id);
    expect(denied.find((e) => e.type === "tool_result" && e.id === "call_edit")).toMatchObject({
      output: '{"denied":true}',
    });
    expect(denied.filter((e) => e.type === "text").at(-1)).toEqual({
      type: "text",
      delta: " and skipped the edit.",
    });

    events = [];
    await manager.send({ ...ctx, session_id: id, turn: { text: "fail" } });
    await until(() => eventsOf(id).at(-1)?.type === "error");
    expect(eventsOf(id).at(-1)).toMatchObject({
      type: "error",
      message: expect.stringContaining("unavailable"),
    });
    // The session survives a failed round.
    events = [];
    await manager.send({ ...ctx, session_id: id, turn: { text: "hello" } });
    await until(() => eventsOf(id).at(-1)?.type === "done");
    expect(eventsOf(id)[0]).toEqual({ type: "text", delta: "Hello from the fake agent" });
    await manager.close(id);
  }, 30_000);

  test("two permissions asked at once are put to the person one after the other", async () => {
    const id = "0190f2d0-0000-7000-8000-0000000000e9";
    await newSession(id);
    const asked = () => eventsOf(id).filter((e) => e.type === "permission");
    events = [];
    await manager.send({ ...ctx, session_id: id, turn: { text: "both" } });
    await until(() => asked().length === 1);
    await Bun.sleep(100);
    expect(asked().map((e) => e.type === "permission" && e.tool)).toEqual(["Write one"]);
    await manager.permission({ ...ctx, session_id: id, permission_id: "p1", answer: "allow" });
    await until(() => asked().length === 2);
    await manager.permission({ ...ctx, session_id: id, permission_id: "p2", answer: "deny" });
    await until(() => eventsOf(id).at(-1)?.type === "done");
    expect(eventsOf(id).filter((e) => e.type === "text")).toEqual([
      { type: "text", delta: "once no" },
    ]);

    // Stopping the round answers the one waiting and the one behind it, and asks nothing more.
    events = [];
    await manager.send({ ...ctx, session_id: id, turn: { text: "both" } });
    await until(() => asked().length === 1);
    await manager.cancel({ ...ctx, session_id: id });
    await until(() => eventsOf(id).at(-1)?.type === "done");
    expect(asked()).toHaveLength(1);
    await manager.close(id);
  }, 30_000);

  test("the fs capability stays inside the session's directory and the policy", async () => {
    const id = "0190f2d0-0000-7000-8000-0000000000e3";
    await newSession(id);
    const dir = projectDir(root, WS, PROJECT);
    const ask = async (path: string) => {
      events = [];
      await manager.send({ ...ctx, session_id: id, turn: { text: `read ${path}` } });
      await until(() => eventsOf(id).at(-1)?.type === "done");
      return (eventsOf(id)[0] as { delta: string }).delta;
    };
    expect(await ask(join(dir, "README.md"))).toBe("file says: # Project");
    expect(await ask(join(dir, "..", "..", "outside.txt"))).toMatch(/read refused: .*outside/);
    expect(await ask("/etc/hostname")).toMatch(/read refused/);
    expect(await ask(join(dir, ".git", "HEAD"))).toMatch(/read refused|file says: ref/);
    // A pipe nobody writes to is not waited on: that would be the whole runner waiting (ADR-0200).
    if (process.platform !== "win32") {
      expect(Bun.spawnSync(["mkfifo", join(dir, "pipe")]).exitCode).toBe(0);
      expect(await ask(join(dir, "pipe"))).toMatch(/read refused: .*not a file/);
    }
    await manager.close(id);
  }, 30_000);

  test("an agent that dies on start is reported with what it said", async () => {
    await expect(
      newSession("0190f2d0-0000-7000-8000-0000000000e9", { agent: "broken" }),
    ).rejects.toThrow(/session.*It said:\nthe ACP package is not installed/s);
  });

  test("an agent's last words carry no credential, and only the end of a long story", () => {
    const env = { OPENAI_API_KEY: "sk-secret-value", HOME: "/home/someone" };
    expect(
      lastWordsOf(
        ["", "bad key sk-secret-value", "from https://me:pw@host/x", "in /home/someone"],
        env,
      ),
    ).toBe("bad key [redacted: OPENAI_API_KEY]\nfrom https://***@host/x\nin /home/someone");
    const long = lastWordsOf(
      Array.from({ length: 50 }, (_, i) => `line ${i} ${"x".repeat(200)}`),
      {},
    );
    expect(long.length).toBe(600);
    expect(long).toContain("line 49");
  });

  test("unknown engines and agents, absent binaries, and missing projects are refused", async () => {
    await expect(
      newSession("0190f2d0-0000-7000-8000-0000000000e4", { engine: "cli-harness" }),
    ).rejects.toMatchObject({
      code: -32602,
    });
    await expect(
      newSession("0190f2d0-0000-7000-8000-0000000000e5", { agent: "nope" }),
    ).rejects.toThrow(/unknown ACP agent nope/);
    await expect(
      newSession("0190f2d0-0000-7000-8000-0000000000e6", { agent: "ghost" }),
    ).rejects.toThrow(/not installed/);
    await expect(
      newSession("0190f2d0-0000-7000-8000-0000000000e7", {
        project: "0190f2d0-0000-7000-8000-0000000000ff",
      }),
    ).rejects.toThrow(/not on this runner/);
    expect(manager.availableAgents()).toEqual([
      "fake",
      "broken",
      "plain",
      "started",
      "held",
      "named",
    ]);
    // No agent named means the runner's default, whatever brain the model names (ADR-0081).
    const id = "0190f2d0-0000-7000-8000-0000000000e8";
    const created = await newSession(id, { model: { provider: "openai", modelId: "gpt-5" } });
    expect(created.agent?.id).toBe("fake");
    await manager.close(id);
  }, 30_000);

  test("helpers: launch resolution, mode mapping, permission options", () => {
    expect(
      resolveAgentLaunch({ name: "x", command: "definitely-not-installed-anywhere-xyz" }),
    ).toBeNull();
    expect(
      resolveAgentLaunch({ name: "bun", command: process.execPath, args: ["--version"] }),
    ).toEqual({
      file: process.execPath,
      args: ["--version"],
    });
    const modes = [
      { id: "code", name: "Code" },
      { id: "plan", name: "Plan" },
    ];
    expect(pickMode("plan", modes)).toBe("plan");
    expect(pickMode("build", modes)).toBe("code");
    expect(pickMode("plan", [{ id: "default", name: "Default" }])).toBeNull();
    // Codex has no plan by that name: looking and not touching is what it is.
    const codex = ["read-only", "agent", "agent-full-access"].map((id) => ({ id, name: id }));
    expect(pickMode("plan", codex)).toBe("read-only");
    expect(pickMode("build", codex)).toBe("agent");
    expect(
      pickMode("build", [
        { id: "architect", name: "Architect (plan)" },
        { id: "act", name: "Act" },
      ]),
    ).toBe("act");
    const options = [
      { kind: "allow_once" as const, name: "Once", optionId: "o" },
      { kind: "reject_always" as const, name: "Never", optionId: "n" },
    ];
    expect(selectPermissionOption(options, "allow")).toEqual({
      outcome: { outcome: "selected", optionId: "o" },
    });
    expect(selectPermissionOption(options, "always")).toEqual({
      outcome: { outcome: "selected", optionId: "o" },
    });
    expect(selectPermissionOption(options, "deny")).toEqual({
      outcome: { outcome: "selected", optionId: "n" },
    });
    // An agent that offers no way to say no: a denial is never its "allow".
    const only = [{ kind: "allow_once" as const, name: "Once", optionId: "o" }];
    expect(selectPermissionOption(only, "deny")).toEqual({ outcome: { outcome: "cancelled" } });
    expect(selectPermissionOption(options, "cancelled")).toEqual({
      outcome: { outcome: "cancelled" },
    });
  });
});

/**
 * Task 3.14: a session works in the project's worktree for its branch. The branch is a git name
 * and the worktree is a directory, and `worktree.create` is the one that turns one into the other
 * — a session that joins the branch onto the path looks in `…/perch/aviary-4/acp-fake` for a
 * checkout that is really at `…/perch-aviary-4-acp-fake`, and every agent on a worktree fails.
 */
describe("a session in a worktree (task 3.14)", () => {
  test("it runs where worktree.create put the checkout, whatever the branch is called", async () => {
    const dir = projectDir(root, WS, PROJECT);
    const branch = "perch/aviary-4/acp-fake";
    const worktree = worktreePath(root, WS, PROJECT, branch);
    expect(worktree).toBe(join(`${dir}.worktrees`, "perch-aviary-4-acp-fake"));
    mkdirSync(worktree, { recursive: true });
    writeFileSync(join(worktree, "README.md"), "# The worktree\n");

    const id = "0190f2d0-0000-7000-8000-0000000000e1";
    await newSession(id, { worktree: branch });
    try {
      events = [];
      await manager.send({ ...ctx, session_id: id, turn: { text: "read README.md" } });
      await until(() => ["done", "error"].includes(eventsOf(id).at(-1)?.type ?? ""));
      // It read the file in the worktree, not the one in the project directory.
      const said = eventsOf(id)
        .filter((one) => one.type === "text")
        .map((one) => (one as { type: "text"; delta: string }).delta)
        .join("");
      expect(said).toContain("The worktree");
      expect(said).not.toContain("# Project");
    } finally {
      await manager.close(id);
    }
  }, 120_000);
});

const realAgent = process.env.PERCH_ACP_TEST_AGENT;

/**
 * The acceptance with a real registry agent and its credentials, e.g.
 *   PERCH_ACP_TEST_AGENT=gemini GEMINI_API_KEY=… bun test apps/runner/test/acp.test.ts
 *   PERCH_ACP_TEST_AGENT=codex OPENAI_API_KEY=… bun test apps/runner/test/acp.test.ts
 */
describe.skipIf(!realAgent)("the ACP adapter with a real registry agent", () => {
  test("two turns complete", async () => {
    const live = new SessionManager({ root, policy: runnerPolicy(), notify });
    const id = "0190f2d0-0000-7000-8000-00000000ee01";
    try {
      await live.create({
        ...ctx,
        session_id: id,
        project: PROJECT,
        engine: "acp",
        agent: realAgent ?? "gemini",
        model: { provider: "engine", modelId: "default" },
        mode: "build",
      });
      for (const prompt of [
        "Reply with exactly the word pong and nothing else.",
        "Now reply with ping.",
      ]) {
        events = [];
        await live.send({ ...ctx, session_id: id, turn: { text: prompt } });
        await until(() => ["done", "error"].includes(eventsOf(id).at(-1)?.type ?? ""), 180_000);
        expect(eventsOf(id).at(-1)?.type).toBe("done");
      }
    } finally {
      await live.closeAll();
    }
  }, 400_000);
});

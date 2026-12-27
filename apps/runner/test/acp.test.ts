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
import { RoundLog } from "../src/round-log.ts";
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
  loads: {
    name: "Loading Agent",
    command: process.execPath,
    args: [fixture],
    env: { FAKE_AGENT: "loads" },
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

/** The id of the permission a session is asking for. */
function asking(session: string): string {
  const last = eventsOf(session).findLast((event) => event.type === "permission");
  return last?.type === "permission" ? last.id : "";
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
  test("a session that is open is gone on with, whoever forgot it, and not a second time", async () => {
    const id = "0190f2d0-0000-7000-8000-000000000201";
    const first = await newSession(id);
    expect(first.resumed).toBe(false);
    const { said } = await turn(id, "pid?");
    const again = await newSession(id);
    expect(again).toMatchObject({ resumed: true, engine_session_id: first.engine_session_id });
    expect((await turn(id, "pid?")).said).toBe(said);
    // For somebody else it is not there to be had.
    const other = "0190f2d0-0000-7000-8000-0000000000ab";
    await expect(newSession(id, { user_id: other })).rejects.toThrow(/somebody else/);
    // A round the api has lost is nobody's to wait for.
    await manager.send({ ...ctx, session_id: id, turn: { text: "deaf" } });
    await until(() => eventsOf(id).at(-1)?.type === "text");
    await newSession(id);
    expect((await turn(id, "pid?")).said).not.toBe(said);
    await manager.close(id);
  });

  test("two calls for one session while its agent starts leave one agent", async () => {
    const id = "0190f2d0-0000-7000-8000-000000000202";
    const store = mkdtempSync(join(root, "store-"));
    const env = { FAKE_STORE: store, FAKE_START_MS: "300" };
    const [one, two] = await Promise.all([newSession(id, { env }), newSession(id, { env })]);
    expect(two.engine_session_id).toBe(one.engine_session_id);
    expect(readFileSync(join(store, "opened"), "utf8").trim().split("\n")).toHaveLength(1);
    await manager.close(id);
  });

  test("an agent that never answers does not start for ever", async () => {
    const slow = new SessionManager({
      root,
      policy: runnerPolicy(),
      agents,
      defaultAgent: "fake",
      startMs: 300,
    });
    const opening = slow.create({
      ...ctx,
      session_id: "0190f2d0-0000-7000-8000-000000000203",
      project: PROJECT,
      engine: "acp",
      model: { provider: "fake", modelId: "default" },
      mode: "build",
      env: { FAKE_START_MS: "60000" },
    });
    await expect(opening).rejects.toThrow(/did not start within/);
    await slow.closeAll();
  });

  test("an agent that died is refused by its code, and the next one has the conversation where it can", async () => {
    const id = "0190f2d0-0000-7000-8000-000000000204";
    for (const [agent, takesUp] of [
      ["fake", true],
      ["loads", true],
      ["plain", false],
    ] as const) {
      const env = { FAKE_STORE: mkdtempSync(join(root, "store-")) };
      const model = { provider: "engine", modelId: "default" };
      const { engine_session_id: resume = "" } = await newSession(id, { agent, env, model });
      await turn(id, "hello");
      expect((await turn(id, "crash")).round.at(-1)).toMatchObject({ type: "error" });
      await expect(
        manager.send({ ...ctx, session_id: id, turn: { text: "again" } }),
      ).rejects.toMatchObject({ code: -32404 });
      const again = await newSession(id, { agent, env, model, resume });
      expect(again.resumed).toBe(takesUp);
      expect(again.engine_session_id === resume).toBe(takesUp);
      // Only what this turn says: what a loaded session plays back is in the transcript already.
      expect((await turn(id, "hello")).said).toBe(
        `Hello from the fake agent (turn ${takesUp ? 3 : 1}).`,
      );
      await manager.close(id);
    }
  });

  test("a permission's id is no other's, whatever agent asks", async () => {
    const id = "0190f2d0-0000-7000-8000-000000000205";
    const asked = async () => {
      events = events.filter((one) => one.session !== id);
      await manager.send({ ...ctx, session_id: id, turn: { text: "edit" } });
      await until(() => asking(id) !== "");
      return asking(id);
    };
    await newSession(id);
    const before = await asked();
    await newSession(id);
    const now = await asked();
    expect(now).not.toBe(before);
    await expect(
      manager.permission({ ...ctx, session_id: id, permission_id: before, answer: "allow" }),
    ).rejects.toThrow(/no permission/);
    await manager.close(id);
  });

  test("a round's events are numbered, and what came after one of them can be asked for", async () => {
    const id = "0190f2d0-0000-7000-8000-000000000206";
    await newSession(id);
    await turn(id, "hello");
    const { round } = await turn(id, "hello");
    const said = notifications.flatMap((one) =>
      one.method === "session.event" && one.params.session_id === id ? [one.params.n] : [],
    );
    expect(said.slice(-round.length)).toEqual(round.map((_, i) => i + 1));
    const { events: rest } = manager.events({ ...ctx, session_id: id, after: 1 });
    expect(rest.map((one) => one.event)).toEqual(round.slice(1));
    await manager.close(id);
  });

  test("a round that has said too much to keep lets go of its beginning", () => {
    const log = new RoundLog(200);
    for (let i = 1; i <= 50; i++) log.add({ type: "text", delta: `piece ${i}` });
    const kept = log.after(0);
    expect(kept.at(-1)).toEqual({ n: 50, event: { type: "text", delta: "piece 50" } });
    expect(kept.length).toBeLessThan(10);
    expect(kept.map((one) => one.n)).toEqual(kept.map((_, i) => 51 - kept.length + i));
  });

  test("and it is counted in bytes, as the message it goes in is", () => {
    const log = new RoundLog(3_000);
    for (let i = 1; i <= 50; i++) log.add({ type: "text", delta: "文".repeat(100) });
    const kept = log.after(0);
    expect(kept.length).toBeGreaterThan(1);
    expect(Buffer.byteLength(JSON.stringify(kept))).toBeLessThan(4_000);
  });

  test("and what no answer could hold is kept without its content, under its number", () => {
    const log = new RoundLog(1_000);
    log.add({ type: "text", delta: "before" });
    log.add({ type: "tool_result", id: "call", output: "x".repeat(2_000) });
    log.add({ type: "done" });
    const kept = log.after(0);
    expect(kept.map((one) => one.n)).toEqual([1, 2, 3]);
    expect(kept[1]?.event).toMatchObject({ type: "tool_result", id: "call" });
    expect(JSON.stringify(kept[1])).toContain("too large to be shown here");
  });

  test("a round stopped before its agent was asked is not asked", async () => {
    const id = "0190f2d0-0000-7000-8000-000000000209";
    await newSession(id);
    events = events.filter((one) => one.session !== id);
    // The mode is set first, and that is an answer to wait for.
    await manager.send({ ...ctx, session_id: id, turn: { text: "deaf" }, mode: "plan" });
    expect(await manager.cancel({ ...ctx, session_id: id })).toEqual({ cancelled: true });
    await until(() => eventsOf(id).length > 0);
    expect(eventsOf(id)).toEqual([{ type: "done" }]);
    expect((await turn(id, "hello")).said).toBe("Hello from the fake agent (turn 1).");
    await manager.close(id);
  });

  test("text goes with a turn and a picture to an agent that takes one", async () => {
    const id = "0190f2d0-0000-7000-8000-000000000207";
    expect((await newSession(id)).takes).toEqual(["text", "image"]);
    const files = [
      { name: "log.txt", kind: "text" as const, mime: "text/plain", data: "line one" },
      { name: "shot.png", kind: "image" as const, mime: "image/png", data: "aGk=" },
    ];
    expect((await turn(id, "echo", { turn: { text: "echo", files } })).said).toBe(
      "echo\n\nAttached: log.txt\n\nline one [image/png, 4]",
    );
    await manager.close(id);
    const model = { provider: "engine", modelId: "default" };
    expect((await newSession(id, { agent: "plain", model })).takes).toEqual(["text"]);
    await manager.close(id);
  });

  const isThere = (pid: number) => {
    try {
      // A zombie has ended, and waits for somebody to ask how.
      return !/^State:\s+Z/m.test(readFileSync(`/proc/${pid}/status`, "utf8"));
    } catch {
      return false;
    }
  };

  test.skipIf(process.platform !== "linux")(
    "what an agent started ends with it, and what a stopped round started ends with that",
    async () => {
      const id = "0190f2d0-0000-7000-8000-000000000208";
      await newSession(id);
      const started = Number((await turn(id, "background")).said.replace("pid ", ""));
      const itself = Number((await turn(id, "pid?")).said.replace("pid ", ""));
      expect(isThere(started)).toBe(true);
      events = events.filter((one) => one.session !== id);
      await manager.send({ ...ctx, session_id: id, turn: { text: "background and stay" } });
      await until(() => eventsOf(id).at(-1)?.type === "text");
      const last = eventsOf(id).at(-1);
      const stopped = Number(last?.type === "text" ? last.delta.replace("pid ", "") : 0);
      expect(isThere(stopped)).toBe(true);
      await manager.cancel({ ...ctx, session_id: id });
      await until(() => !isThere(stopped));
      // The agent goes on, and so does what an earlier round was asked to leave running.
      expect([isThere(itself), isThere(started)]).toEqual([true, true]);
      // A busy machine hears of a tool when what it started is there already. The agent's own helper is
      // there by then as well, and is not the tool's.
      events = events.filter((one) => one.session !== id);
      await manager.send({ ...ctx, session_id: id, turn: { text: "background late and stay" } });
      await until(() => eventsOf(id).at(-1)?.type === "text");
      const said = eventsOf(id).at(-1);
      const [tool = 0, helper = 0] = (said?.type === "text" ? said.delta : "")
        .split(" ")
        .slice(1)
        .map(Number);
      expect([isThere(tool), isThere(helper)]).toEqual([true, true]);
      await manager.cancel({ ...ctx, session_id: id });
      await until(() => !isThere(tool), 3_000);
      expect([isThere(helper), isThere(itself), isThere(started)]).toEqual([true, true, true]);
      await manager.close(id);
      expect([isThere(itself), isThere(started)]).toEqual([false, false]);
      // And with one that dies.
      await newSession(id);
      const orphan = Number((await turn(id, "background")).said.replace("pid ", ""));
      await turn(id, "crash");
      await until(() => !isThere(orphan));
      await manager.close(id);
    },
  );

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
    expect(permission.id).toMatch(/^p1-/);
    expect(permission.tool).toBe("Edit notes.txt");
    // What it would do, which this agent said when it announced the call.
    expect(JSON.stringify(permission.args)).toContain("notes.txt");
    // A wrong id is refused; a round already running is refused.
    await expect(
      manager.permission({ ...ctx, session_id: id, permission_id: "nope", answer: "allow" }),
    ).rejects.toThrow(/no permission nope/);
    await expect(manager.send({ ...ctx, session_id: id, turn: { text: "again" } })).rejects.toThrow(
      /already running/,
    );
    expect(
      await manager.permission({
        ...ctx,
        session_id: id,
        permission_id: asking(id),
        answer: "always",
      }),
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
    await manager.permission({ ...ctx, session_id: id, permission_id: asking(id), answer: "deny" });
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
    await manager.permission({
      ...ctx,
      session_id: id,
      permission_id: asking(id),
      answer: "allow",
    });
    await until(() => asked().length === 2);
    await manager.permission({ ...ctx, session_id: id, permission_id: asking(id), answer: "deny" });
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
      "loads",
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

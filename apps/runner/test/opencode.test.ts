import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { EngineEvent, RunnerNotification } from "@perch/events";
import { ACP_AGENTS } from "../src/acp.ts";
import { openCodeModel } from "../src/brain.ts";
import { OpenCodeHost, opencodeBinary, opencodeUrl, serverKey } from "../src/opencode.ts";
import { runnerPolicy } from "../src/policy.ts";
import { projectDir } from "../src/projects.ts";
import { SessionManager } from "../src/sessions.ts";
import { startMcpServer } from "./fixtures/mcp-server.ts";
import { STEP_USAGE, startModelServer } from "./fixtures/model-server.ts";
import { startRegistry } from "./fixtures/npm-registry.ts";
import { type FakeOpenCode, startFakeOpenCode } from "./fixtures/opencode-server.ts";
import { pinnedOpenCode } from "./helpers/opencode.ts";
import { removeTree } from "./helpers/tmp.ts";

/**
 * Task 1.10 (spec §3.3 opencode): sessions on an OpenCode server, driven through the SDK; a round's
 * SSE events become EngineEvents. The acceptance: a session edits a file and the diff arrives as
 * EngineEvents (the edit tool's diff on its tool_result, and a turn's other changes as a diff tool
 * call from the session diff). Also: plan/build as the prompt's agent, permissions, cancel through
 * abort, provider errors, and the refusal when OpenCode is not installed.
 */

const WS = "0190f2d0-0000-7000-8000-000000000001";
const PROJECT = "0190f2d0-0000-7000-8000-0000000000c1";
const USER = "0190f2d0-0000-7000-8000-0000000000aa";
const ctx = { workspace_id: WS, user_id: USER, cap: "test" } as const;

let root = "";
let fake: FakeOpenCode;
let manager: SessionManager;
let events: { session: string; event: EngineEvent }[] = [];

const notify = (n: RunnerNotification) => {
  if (n.method === "session.event") {
    events.push({ session: n.params.session_id, event: n.params.event });
  }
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

const ended = (id: string) => ["done", "error"].includes(eventsOf(id).at(-1)?.type ?? "");

function open(id: string, extra: Partial<Parameters<SessionManager["create"]>[0]> = {}) {
  return manager.create({
    ...ctx,
    session_id: id,
    project: PROJECT,
    engine: "opencode",
    model: { provider: "engine", modelId: "default" },
    mode: "build",
    ...extra,
  });
}

beforeAll(() => {
  // By its own name: macOS reaches its temporary directory through a link, and a path that goes that
  // way is outside of the project to OpenCode, which asks before it writes there.
  root = realpathSync(mkdtempSync(join(tmpdir(), "perch-opencode-")));
  const dir = projectDir(root, WS, PROJECT);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "README.md"), "# Project\n");
  fake = startFakeOpenCode();
  manager = new SessionManager({
    root,
    policy: runnerPolicy(),
    notify,
    agents: {},
    opencode: { baseUrl: fake.url },
  });
});

afterAll(async () => {
  await manager.closeAll();
  fake.close();
  removeTree(root);
});

describe("the OpenCode adapter (task 1.10)", () => {
  test("a session edits a file and the diff arrives as EngineEvents; usage; plan mode", async () => {
    expect(manager.engines()).toEqual(["acp", "opencode"]);
    const id = "0190f2d0-0000-7000-8000-0000000000f1";
    const created = await open(id);
    expect(created.agent).toEqual({ id: "opencode", name: "OpenCode" });
    expect(created.engine_session_id).toMatch(/^oc_/);
    expect(created.modes?.available.map((m) => m.id)).toEqual(["build", "plan"]);

    await manager.send({ ...ctx, session_id: id, turn: { text: "edit the notes" } });
    await until(() => ended(id));
    const first = eventsOf(id);
    expect(first.map((e) => e.type)).toEqual([
      "text",
      "tool_call",
      "tool_result",
      "text",
      "usage",
      "done",
    ]);
    expect(first[1]).toMatchObject({
      type: "tool_call",
      id: "call_edit",
      name: "edit",
      args: { newString: "written by opencode\n" },
    });
    const result = first[2] as Extract<EngineEvent, { type: "tool_result" }>;
    expect(result.output).toBe("Edit applied successfully.");
    expect(result.diff).toEqual([
      {
        path: "notes.txt",
        patch: "--- /dev/null\n+++ b/notes.txt\n@@ -0,0 +1,1 @@\n+written by opencode\n",
        additions: 1,
        deletions: 0,
        status: "added",
      },
    ]);
    expect(readFileSync(join(projectDir(root, WS, PROJECT), "notes.txt"), "utf8")).toBe(
      "written by opencode\n",
    );
    expect(first[4]).toEqual({ type: "usage", input: 10, output: 4, costUsd: 0.01 });
    expect(fake.prompts.at(-1)).toMatchObject({
      agent: "build",
      text: "edit the notes",
      tools: { question: false },
    });

    events = [];
    await manager.send({ ...ctx, session_id: id, turn: { text: "mode?" }, mode: "plan" });
    await until(() => ended(id));
    expect(eventsOf(id)[0]).toEqual({ type: "text", delta: "plan" });
    expect(fake.prompts.at(-1)).toMatchObject({ agent: "plan" });

    // Changes a turn made outside a reported tool show up as a diff tool call from the turn's own diff.
    events = [];
    await manager.send({ ...ctx, session_id: id, turn: { text: "extra" } });
    await until(() => ended(id));
    const extra = eventsOf(id);
    expect(extra.map((e) => e.type)).toEqual(["text", "tool_call", "tool_result", "usage", "done"]);
    expect(extra[1]).toMatchObject({
      type: "tool_call",
      name: "diff",
      args: { files: ["extra.txt"] },
    });
    expect((extra[2] as Extract<EngineEvent, { type: "tool_result" }>).diff?.[0]).toMatchObject({
      path: "extra.txt",
      additions: 1,
      status: "added",
    });
    await manager.close(id);
  }, 30_000);

  test("two permissions asked at once are put to the person one after the other", async () => {
    const id = "0190f2d0-0000-7000-8000-0000000000f9";
    await open(id);
    const asked = () => eventsOf(id).flatMap((e) => (e.type === "permission" ? [e.id] : []));
    events = [];
    await manager.send({ ...ctx, session_id: id, turn: { text: "both" } });
    await until(() => asked().length === 1);
    await Bun.sleep(100);
    expect(asked()).toEqual(["perm-a"]);
    await manager.permission({ ...ctx, session_id: id, permission_id: "perm-a", answer: "allow" });
    await until(() => asked().length === 2);
    await manager.permission({ ...ctx, session_id: id, permission_id: "perm-b", answer: "deny" });
    await until(() => ended(id));
    expect(fake.replies.slice(-2).map((one) => [one.permissionID, one.response])).toEqual([
      ["perm-a", "once"],
      ["perm-b", "reject"],
    ]);
  }, 30_000);

  test("permissions: allow lands the edit, deny does not; a model picks the provider", async () => {
    const id = "0190f2d0-0000-7000-8000-0000000000f2";
    await open(id, { model: { provider: "openai", modelId: "gpt-5" } });
    events = [];
    await manager.send({ ...ctx, session_id: id, turn: { text: "ask before editing" } });
    await until(() => eventsOf(id).some((e) => e.type === "permission"));
    expect(eventsOf(id).at(-1)).toMatchObject({
      type: "permission",
      id: "perm-1",
      tool: "edit",
      args: { patterns: ["notes.txt"] },
    });
    await expect(
      manager.permission({ ...ctx, session_id: id, permission_id: "nope", answer: "allow" }),
    ).rejects.toThrow(/no permission nope/);
    await manager.permission({ ...ctx, session_id: id, permission_id: "perm-1", answer: "always" });
    await until(() => ended(id));
    expect(fake.replies.at(-1)).toMatchObject({ permissionID: "perm-1", response: "always" });
    expect(eventsOf(id).map((e) => e.type)).toEqual([
      "text",
      "tool_call",
      "permission",
      "tool_result",
      "text",
      "usage",
      "done",
    ]);
    expect(fake.prompts.at(-1)).toMatchObject({
      model: { providerID: "openai", modelID: "gpt-5" },
    });

    events = [];
    await manager.send({ ...ctx, session_id: id, turn: { text: "ask again" } });
    await until(() => eventsOf(id).some((e) => e.type === "permission"));
    await manager.permission({ ...ctx, session_id: id, permission_id: "perm-1", answer: "deny" });
    await until(() => ended(id));
    const denied = eventsOf(id).find((e) => e.type === "tool_result");
    expect(denied).toMatchObject({
      type: "tool_result",
      id: "call_edit",
      output: "The user rejected permission to use this specific tool call.",
    });
    expect(eventsOf(id).at(-1)?.type).toBe("done");
    await manager.close(id);
  }, 30_000);

  test("cancel aborts a slow round; a provider error is an error event; the session goes on", async () => {
    const id = "0190f2d0-0000-7000-8000-0000000000f3";
    await open(id);
    events = [];
    await manager.send({ ...ctx, session_id: id, turn: { text: "slow" } });
    await until(() => eventsOf(id).length >= 2);
    await expect(manager.send({ ...ctx, session_id: id, turn: { text: "again" } })).rejects.toThrow(
      /already running/,
    );
    expect(await manager.cancel({ ...ctx, session_id: id })).toEqual({ cancelled: true });
    await until(() => ended(id));
    expect(eventsOf(id).at(-1)?.type).toBe("done");
    expect(eventsOf(id).filter((e) => e.type === "text").length).toBeLessThan(100);
    expect(await manager.cancel({ ...ctx, session_id: id })).toEqual({ cancelled: false });

    events = [];
    await manager.send({ ...ctx, session_id: id, turn: { text: "fail" } });
    await until(() => ended(id));
    expect(eventsOf(id).at(-1)).toMatchObject({
      type: "error",
      message: expect.stringContaining("no key"),
    });

    events = [];
    await manager.send({ ...ctx, session_id: id, turn: { text: "hello" } });
    await until(() => ended(id));
    const text = eventsOf(id)
      .filter((e): e is Extract<EngineEvent, { type: "text" }> => e.type === "text")
      .map((e) => e.delta)
      .join("");
    expect(text).toBe("Hello from fake OpenCode");
    await manager.close(id);
  }, 30_000);

  test("a reply the event stream missed is taken from the answer", async () => {
    const id = "0190f2d0-0000-7000-8000-0000000000fe";
    await open(id);
    events = [];
    await manager.send({ ...ctx, session_id: id, turn: { text: "unheard" } });
    await until(() => ended(id));
    expect(eventsOf(id)[0]).toEqual({ type: "text", delta: "Hello all the same" });
    await manager.close(id);
  }, 30_000);

  test("a provider that will not answer ends the round with what it said", async () => {
    const id = "0190f2d0-0000-7000-8000-0000000000fa";
    await open(id);
    events = [];
    await manager.send({ ...ctx, session_id: id, turn: { text: "stuck" } });
    await until(() => ended(id));
    expect(eventsOf(id).at(-1)).toEqual({
      type: "error",
      message: "the model did not answer: Cannot connect to API",
    });
    await manager.close(id);
  }, 30_000);

  test("a brain on OpenCode's own login names its model the way OpenCode does", async () => {
    const id = "0190f2d0-0000-7000-8000-0000000000fd";
    await open(id, { model: { provider: "custom", modelId: "fake/fake-model" } });
    await manager.send({ ...ctx, session_id: id, turn: { text: "hello" } });
    await until(() => ended(id));
    expect(fake.prompts.at(-1)?.model).toEqual({ providerID: "fake", modelID: "fake-model" });
    await manager.close(id);
    // One with an endpoint behind it is that endpoint's, whatever is in its name.
    const env = { OPENAI_BASE_URL: "https://models.example/v1" };
    expect(openCodeModel({ model: { provider: "custom", modelId: "acme/coder" }, env })).toEqual({
      providerID: "custom",
      modelID: "acme/coder",
    });
  }, 30_000);

  test("on a server somebody else runs, a model it lacks is refused and a session's tools are not handed over", async () => {
    await expect(
      open("0190f2d0-0000-7000-8000-0000000000fb", {
        model: { provider: "ollama", modelId: "qwen3-coder" },
      }),
    ).rejects.toThrow(/does not offer ollama\/qwen3-coder/);
    const id = "0190f2d0-0000-7000-8000-0000000000fc";
    const github = { name: "github", url: "https://perch.example/mcp/1", token: "tok-1" };
    await open(id, { mcp_servers: [github] });
    events = [];
    await manager.send({ ...ctx, session_id: id, turn: { text: "hello" } });
    await until(() => ended(id));
    expect(eventsOf(id)[1]).toMatchObject({
      type: "tool_result",
      output:
        "This session has no tools from github: OpenCode is a server of its own here, which other sessions are on too",
    });
    expect(eventsOf(id).at(-1)).toEqual({ type: "done" });
    // Having none is nothing to report.
    events = [];
    await manager.send({ ...ctx, session_id: id, turn: { text: "hello" }, mcp_servers: [] });
    await until(() => ended(id));
    expect(eventsOf(id)[0]?.type).toBe("text");
    await manager.close(id);
  }, 30_000);

  test("one server per project directory and environment: two people are two servers (AGENTS.md §1.6)", () => {
    const dir = "/data/projects/ws/one";
    const robin = {
      PATH: "/usr/bin",
      HOME: "/data/homes/robin",
      PERCH_USER: "robin",
      OPENAI_API_KEY: "sk-robin",
    };
    const wren = {
      PATH: "/usr/bin",
      HOME: "/data/homes/wren",
      PERCH_USER: "wren",
      OPENAI_API_KEY: "sk-wren",
    };
    // The same person, the same brain: one server. Order of the variables does not matter.
    expect(serverKey(dir, robin, false)).toBe(
      serverKey(
        dir,
        {
          OPENAI_API_KEY: "sk-robin",
          PERCH_USER: "robin",
          HOME: "/data/homes/robin",
          PATH: "/usr/bin",
        },
        false,
      ),
    );
    // Somebody else, or another brain's key, or another directory: another server.
    expect(serverKey(dir, wren, false)).not.toBe(serverKey(dir, robin, false));
    expect(serverKey(dir, { ...robin, OPENAI_API_KEY: "sk-other" }, false)).not.toBe(
      serverKey(dir, robin, false),
    );
    expect(serverKey("/data/projects/ws/two", robin, false)).not.toBe(serverKey(dir, robin, false));
    // The key never carries the environment itself: a credential is not written into a map key.
    expect(serverKey(dir, robin, false)).not.toContain("sk-robin");
    // A server this runner did not start is one per directory, whatever the session's environment.
    expect(serverKey(dir, robin, true)).toBe(serverKey(dir, wren, true));
  });

  test("a server named by the environment is one this runner can use", () => {
    expect(opencodeUrl({ PERCH_OPENCODE_URL: "http://127.0.0.1:4096/" })).toBe(
      "http://127.0.0.1:4096",
    );
    expect(opencodeUrl({ PERCH_OPENCODE_URL: "  " })).toBeNull();
    expect(opencodeUrl({ PERCH_OPENCODE_URL: "opencode.example" })).toBeNull();
    expect(opencodeUrl({})).toBeNull();

    // With no binary anywhere, the named server is still a server to talk to. The variable is put
    // back straight away: a root `bun test` is one process (ADR-0088).
    const before = process.env.PERCH_OPENCODE_URL;
    process.env.PERCH_OPENCODE_URL = fake.url;
    try {
      const host = new OpenCodeHost({ binary: "definitely-not-installed-opencode-xyz" });
      expect(host.available()).toBe(true);
    } finally {
      if (before === undefined) delete process.env.PERCH_OPENCODE_URL;
      else process.env.PERCH_OPENCODE_URL = before;
    }
  });

  test("without a server or a binary the engine is refused with the reason", async () => {
    const bare = new SessionManager({
      root,
      policy: runnerPolicy(),
      notify,
      agents: {},
      opencode: { binary: "definitely-not-installed-opencode-xyz" },
    });
    try {
      expect(bare.engines()).toEqual(["acp"]);
      await expect(
        bare.create({
          ...ctx,
          session_id: "0190f2d0-0000-7000-8000-0000000000f4",
          project: PROJECT,
          engine: "opencode",
          model: { provider: "engine", modelId: "default" },
          mode: "build",
        }),
      ).rejects.toThrow(/not installed/);
      expect(opencodeBinary({ binary: "definitely-not-installed-opencode-xyz" })).toBeNull();
    } finally {
      await bare.closeAll();
    }
  });
});

/**
 * The adapter against the OpenCode the runner image ships, with a stand-in for the model alone: what
 * the server emits, asks and reports here is OpenCode's own, so a release that says it another way
 * shows up as a failing test and not as a session that hangs.
 */
const REAL = pinnedOpenCode();
describe.skipIf(REAL === null)("the adapter with the pinned OpenCode", () => {
  let live: SessionManager;
  let home = "";
  let made = 0;
  const models: { close(): void }[] = [];
  /**
   * Nothing here leaves the machine: whatever it asks the network for is refused. The lower-case
   * names are looked at first, and the ones of whoever runs the tests may let a registry through.
   */
  const OFFLINE = {
    OPENCODE_DISABLE_MODELS_FETCH: "1",
    HTTP_PROXY: "http://127.0.0.1:9",
    http_proxy: "http://127.0.0.1:9",
    HTTPS_PROXY: "http://127.0.0.1:9",
    https_proxy: "http://127.0.0.1:9",
    NO_PROXY: "127.0.0.1",
    no_proxy: "127.0.0.1",
  };

  beforeAll(() => {
    home = mkdtempSync(join(tmpdir(), "perch-opencode-home-"));
    live = new SessionManager({
      root,
      policy: runnerPolicy(),
      notify,
      agents: {},
      opencode: { binary: REAL ?? "" },
    });
  });
  afterAll(async () => {
    await live.closeAll();
    for (const model of models) model.close();
    removeTree(home);
  }, 30_000);

  /** A project of its own, whose opencode.json has the model of this test as provider `fake`. */
  function project(
    answer: Parameters<typeof startModelServer>[0],
    config: Record<string, unknown> = {},
  ) {
    const model = startModelServer(answer);
    models.push(model);
    const id = `0190f2d0-0000-7000-8000-0000000ee${String(++made).padStart(3, "0")}`;
    const dir = projectDir(root, WS, id);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "hello.txt"), "hello\nworld\n");
    writeFileSync(
      join(dir, "opencode.json"),
      JSON.stringify({
        provider: {
          fake: {
            npm: "@ai-sdk/openai-compatible",
            options: { baseURL: model.url, apiKey: "sk-of-the-project" },
            models: { "fake-model": { cost: { input: 1, output: 1 } } },
          },
        },
        ...config,
      }),
    );
    const git = (...args: string[]) =>
      Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: dir });
    git("init", "-q");
    git("add", ".");
    git("commit", "-qm", "start");
    return { id, dir, model };
  }

  /** One session on it; `turn` runs a round to its end and answers with its events. */
  async function session(
    on: { id: string },
    extra: Partial<Parameters<SessionManager["create"]>[0]> = {},
  ) {
    const id =
      extra.session_id ?? `0190f2d0-0000-7000-8000-0000000ff${String(++made).padStart(3, "0")}`;
    const opened = await live.create({
      ...ctx,
      session_id: id,
      project: on.id,
      engine: "opencode",
      model: { provider: "fake", modelId: "fake-model" },
      mode: "build",
      ...extra,
      env: {
        HOME: home,
        ...OFFLINE,
        ...extra.env,
      },
    });
    const send = (text: string, more: Partial<Parameters<SessionManager["send"]>[0]> = {}) =>
      live.send({ ...ctx, session_id: id, turn: { text }, ...more });
    return {
      id,
      opened,
      send,
      turn: async (text: string, ms = 60_000, more: Parameters<typeof send>[1] = {}) => {
        events = events.filter((one) => one.session !== id);
        await send(text, more);
        await until(() => ended(id), ms);
        return eventsOf(id);
      },
    };
  }
  const said = (list: EngineEvent[]) =>
    list.flatMap((event) => (event.type === "text" ? [event.delta] : [])).join("");

  test("what is said is the model's words, in pieces, and never the person's own", async () => {
    const answer = "Here is what I would do about it, in one sentence.";
    const on = project(() => ({ text: answer }));
    const { turn } = await session(on);
    const round = await turn("what would you do?");
    expect(said(round)).toBe(answer);
    expect(round.filter((event) => event.type === "text").length).toBeGreaterThan(1);
    expect(round.at(-1)).toEqual({ type: "done" });
  }, 90_000);

  test("a tool the project asks about reaches the person, and the answer goes back", async () => {
    const run = { command: "echo hi > made.txt", description: "make a file" };
    const on = project(
      (_, index) =>
        index % 2 === 0 ? { tools: [{ name: "bash", args: run }] } : { text: "Made." },
      { permission: { bash: "ask" } },
    );
    const { id, send } = await session(on);
    const asked = () => eventsOf(id).find((event) => event.type === "permission");
    await send("make a file");
    await until(() => asked() !== undefined || ended(id), 30_000);
    expect(asked()).toMatchObject({
      type: "permission",
      tool: "bash",
      args: { command: run.command, patterns: [run.command] },
    });
    expect(existsSync(join(on.dir, "made.txt"))).toBe(false);
    const { id: permission } = asked() as Extract<EngineEvent, { type: "permission" }>;
    await live.permission({
      ...ctx,
      session_id: id,
      permission_id: permission,
      answer: "allow",
    });
    await until(() => ended(id), 30_000);
    expect(said(eventsOf(id))).toBe("Made.");
    expect(readFileSync(join(on.dir, "made.txt"), "utf8")).toBe("hi\n");
  }, 90_000);

  test.each([
    ["always", ["one.txt", "two.txt"]],
    ["deny", []],
  ] as const)(
    "an answer that settles the other tool of the round too is asked for once (%s)",
    async (answer, made) => {
      const write = (name: string) => ({
        name: "bash",
        args: { command: `echo hi > ${name}`, description: "make a file" },
      });
      const on = project(
        (_, index) =>
          index === 0 ? { tools: [write("one.txt"), write("two.txt")] } : { text: "Made." },
        { permission: { bash: "ask" } },
      );
      const { id, send } = await session(on);
      const asked = () => eventsOf(id).flatMap((e) => (e.type === "permission" ? [e.id] : []));
      await send("make two files");
      await until(() => asked().length > 0 || ended(id), 30_000);
      // The second one is waiting behind it by the time a person has read the first.
      await Bun.sleep(500);
      const [first = ""] = asked();
      await live.permission({ ...ctx, session_id: id, permission_id: first, answer });
      await until(() => ended(id), 30_000);
      expect(asked()).toEqual([first]);
      expect(["one.txt", "two.txt"].filter((name) => existsSync(join(on.dir, name)))).toEqual([
        ...made,
      ]);
    },
    90_000,
  );

  test("the agent has no tool to ask questions with, since nobody could be shown one", async () => {
    const on = project((_, index) =>
      index === 0
        ? {
            tools: [
              {
                name: "question",
                args: { questions: [{ question: "Which?", header: "Which", options: [] }] },
              },
            ],
          }
        : { text: "Which one do you want?" },
    );
    const { turn } = await session(on);
    const round = await turn("make something", 30_000);
    expect(on.model.requests[0]?.tools).toContain("bash");
    expect(on.model.requests[0]?.tools).not.toContain("question");
    // Asked anyway, it is told there is no such tool, and says it in words.
    expect(said(round)).toBe("Which one do you want?");
  }, 60_000);

  test("what a turn did is on its cards: the arguments, every file, and all of its steps", async () => {
    const at = (name: string) => join(on.dir, name);
    const on: ReturnType<typeof project> = project((_, index) => {
      if (index === 0) {
        const args = { filePath: at("app.txt"), content: "one\ntwo\n" };
        return { tools: [{ name: "write", args }] };
      }
      if (index === 1) {
        const args = { command: "echo hi > made.txt", description: "make a file" };
        return { tools: [{ name: "bash", args }] };
      }
      if (index === 2) {
        const args = { filePath: at("hello.txt"), oldString: "hello", newString: "goodbye" };
        return { tools: [{ name: "edit", args }] };
      }
      return { text: "All three." };
    });
    const { turn } = await session(on);
    const round = await turn("three files please");
    const calls = round.flatMap((event) => (event.type === "tool_call" ? [event] : []));
    expect(calls.map((call) => call.name)).toEqual(["write", "bash", "edit", "diff"]);
    expect(calls[0]?.args).toMatchObject({ filePath: at("app.txt") });
    expect(calls[1]?.args).toMatchObject({ command: "echo hi > made.txt" });
    const files = round.flatMap((event) =>
      event.type === "tool_result" ? (event.diff ?? []) : [],
    );
    expect(files).toEqual([
      {
        path: "app.txt",
        patch: "--- /dev/null\n+++ b/app.txt\n@@ -1,0 +1,2 @@\n+one\n+two\n",
        additions: 2,
        deletions: 0,
        status: "added",
      },
      {
        path: "hello.txt",
        patch: "--- a/hello.txt\n+++ b/hello.txt\n@@ -1,2 +1,2 @@\n-hello\n+goodbye\n world\n",
        additions: 1,
        deletions: 1,
        status: "modified",
      },
      {
        path: "made.txt",
        patch: "--- /dev/null\n+++ b/made.txt\n@@ -0,0 +1,1 @@\n+hi\n",
        additions: 1,
        deletions: 0,
        status: "added",
      },
    ]);
    const usage = round.find((event) => event.type === "usage");
    expect(usage).toMatchObject({ input: STEP_USAGE.input * 4, output: STEP_USAGE.output * 4 });
    expect((usage as { costUsd: number }).costUsd).toBeCloseTo(0.00404, 6);
    // The next turn starts from there: it says what it did, not what the one before it did.
    const next = await turn("and now nothing");
    expect(next.map((event) => event.type).filter((type) => type !== "text")).toEqual([
      "usage",
      "done",
    ]);
  }, 90_000);

  test("a subagent's work is counted, and its own subagent's, and its words stay in the tool that ran it", async () => {
    const send = (prompt: string) => ({
      tools: [{ name: "task", args: { description: "look", prompt, subagent_type: "general" } }],
    });
    const on = project(
      (request) => {
        const last = request.messages.at(-1);
        const text = JSON.stringify(last);
        if (last?.role === "tool") {
          return { text: text.includes("further") ? "The helper's own words." : "It looked." };
        }
        if (text.includes("look further")) return { text: "Nothing further." };
        return send(text.includes("look around") ? "look further" : "look around");
      },
      { subagent_depth: 2, agent: { general: { permission: { task: "allow" } } } },
    );
    const { turn } = await session(on);
    const round = await turn("send somebody");
    expect(said(round)).toBe("It looked.");
    expect(round.find((event) => event.type === "usage")).toMatchObject({
      input: STEP_USAGE.input * 5,
    });
  }, 90_000);

  test("a model that cannot be reached ends the round, and says why", async () => {
    const on = project(() => ({ status: 503, error: "the model is overloaded" }));
    const { turn } = await session(on);
    const started = Date.now();
    const round = await turn("hello?", 50_000);
    expect(round.at(-1)).toMatchObject({
      type: "error",
      message: expect.stringContaining("the model is overloaded"),
    });
    expect(Date.now() - started).toBeLessThan(45_000);
  }, 90_000);

  test("a session's MCP servers are its own, with its bearer, and come and go between rounds", async () => {
    const github = startMcpServer();
    models.push(github);
    const on = project((request) =>
      request.tools.includes("github_list_issues") && request.messages.at(-1)?.role === "user"
        ? { tools: [{ name: "github_list_issues", args: {} }] }
        : { text: `tools: ${request.tools.filter((name) => name.includes("_")).join(", ")}` },
    );
    const given = { name: "github", url: github.url, token: "tok-of-the-session" };
    const has = await session(on, { mcp_servers: [given] });
    const other = await session(on);
    const round = await has.turn("what is open?");
    expect(round.find((event) => event.type === "tool_result")).toMatchObject({
      output: "#1 It hangs",
    });
    expect(new Set(github.bearers)).toEqual(new Set(["Bearer tok-of-the-session"]));
    // The other session on the same project, by the same person, is not offered them.
    expect(said(await other.turn("what have you got?"))).toBe("tools: ");
    // One that comes up later is there from the next round, with the conversation as it was.
    const before = on.model.requests.at(-1)?.messages.length ?? 0;
    const eyes = {
      name: "eyes",
      command: process.execPath,
      args: [join(import.meta.dir, "fixtures", "stdio-mcp.ts")],
    };
    const later = await other.turn("and now?", 60_000, { mcp_servers: [eyes] });
    expect(said(later)).toMatch(/^tools: eyes_/);
    expect(on.model.requests.at(-1)?.messages.length).toBeGreaterThan(before);
    expect(said(await other.turn("and without?", 60_000, { mcp_servers: [] }))).toBe("tools: ");
    // One that does not answer costs the session its tools, and says so.
    const gone = { name: "gone", url: "http://127.0.0.1:9/mcp", token: "t" };
    const without = await other.turn("still there?", 60_000, { mcp_servers: [gone] });
    expect(without[1]).toMatchObject({
      type: "tool_result",
      output: expect.stringContaining("The tools of gone are not available: "),
    });
    expect(without.at(-1)).toEqual({ type: "done" });
  }, 180_000);

  test("a server that takes another's name, or gets a new bearer, is the one that is asked", async () => {
    const first = startMcpServer();
    const second = startMcpServer();
    models.push(first, second);
    // Each turn asks every GitHub it has.
    const on = project((request) =>
      request.messages.at(-1)?.role === "user"
        ? {
            tools: request.tools
              .filter((name) => name.endsWith("_list_issues"))
              .map((name) => ({ name, args: {} })),
          }
        : { text: "Asked." },
    );
    const one = (token: string) => ({ name: "github", url: first.url, token });
    const two = (token: string) => ({ name: "github", url: second.url, token });
    const { turn } = await session(on, { mcp_servers: [one("a1"), two("b1")] });
    const asked = async (...given: Parameters<typeof turn>) => {
      first.calls.length = 0;
      second.calls.length = 0;
      expect((await turn(...given)).at(-1)).toEqual({ type: "done" });
      return [first.calls, second.calls];
    };
    expect(await asked("both")).toEqual([["Bearer a1"], ["Bearer b1"]]);
    // The first is taken away: what is left has the plain name now.
    const left = { mcp_servers: [two("b2")] };
    expect(await asked("the second", 60_000, left)).toEqual([[], ["Bearer b2"]]);
    const back = { mcp_servers: [one("a3")] };
    expect(await asked("the first again", 60_000, back)).toEqual([["Bearer a3"], []]);
  }, 120_000);

  test("a server answers to nobody but the runner, and leaves with it in the middle of a round", async () => {
    const urls: string[] = [];
    const host = new OpenCodeHost({
      binary: REAL ?? "",
      log: (line) => urls.push(...(line.match(/http:\/\/127\.0\.0\.1:\d+/) ?? [])),
    });
    const on = project(() => ({ status: 503, error: "the model is overloaded" }));
    const one = await host.open({
      sessionId: "alone",
      cwd: on.dir,
      env: {
        PATH: process.env.PATH ?? "",
        HOME: home,
        ...OFFLINE,
        // For a server they run themselves, and no business of this one.
        OPENCODE_SERVER_USERNAME: "somebody",
      },
      user: null,
      mode: "build",
      model: { providerID: "fake", modelID: "fake-model" },
      emit: () => {},
    });
    const [url = ""] = urls;
    expect((await fetch(`${url}/session`)).status).toBe(401);
    const round = one.runTurn("hello?").catch(() => {});
    await until(() => on.model.requests.length > 0, 60_000);
    const scratch = () =>
      readdirSync(tmpdir()).filter((name) => name.startsWith("perch-opencode-"));
    const during = scratch();
    await host.closeAll();
    // What it unpacked for itself went with it.
    expect(during.filter((name) => !scratch().includes(name)).length).toBeGreaterThan(0);
    await expect(fetch(`${url}/session`)).rejects.toThrow();
    await round;
  }, 120_000);

  test("a server that dies is started again by the next turn, with the conversation and without its programs", async () => {
    const alive = join(home, "pid");
    const command = `sleep 4712 >/dev/null 2>&1 & echo $! > ${alive}; kill -9 $PPID`;
    const on = project((_, index) =>
      index === 1
        ? { tools: [{ name: "bash", args: { command, description: "end it" } }] }
        : { text: "Here." },
    );
    const { id, opened, send, turn } = await session(on);
    await turn("remember the heron");
    expect((await turn("now go")).at(-1)?.type).toBe("error");
    await expect(send("still there?")).rejects.toMatchObject({ code: -32404 });
    const running = () => {
      const { stdout } = Bun.spawnSync(["ps", "-o", "stat=", "-p", readFileSync(alive, "utf8")]);
      return /^[^Z]/.test(stdout.toString().trim());
    };
    await until(() => !running());

    // As the api opens it again: under its own id, naming the conversation.
    const again = await session(on, { session_id: id, resume: opened.engine_session_id });
    expect(again.opened).toMatchObject({
      resumed: true,
      engine_session_id: opened.engine_session_id,
    });
    expect(said(await again.turn("still there?"))).toBe("Here.");
    expect(JSON.stringify(on.model.requests.at(-1))).toContain("remember the heron");
  }, 120_000);

  test.each(["serve", "acp"] as const)(
    "the package it installs for itself is not audited, which would stop it answering (%s)",
    async (way) => {
      const paths: string[] = [];
      const registry = startRegistry(paths);
      const own = mkdtempSync(join(home, "installs-"));
      const config = join(own, ".config");
      // Said, because whoever runs the tests may have one of their own: GitHub's machines do.
      const env = { HOME: own, XDG_CONFIG_HOME: config, npm_config_registry: registry.url };
      const on = project(() => ({ text: "Here." }));
      const overAcp = new SessionManager({
        root,
        policy: runnerPolicy(),
        notify,
        agents: { opencode: { ...ACP_AGENTS.opencode, name: "OpenCode", command: REAL ?? "" } },
      });
      try {
        if (way === "serve") {
          expect(said(await (await session(on, { env })).turn("anyone?"))).toBe("Here.");
        } else {
          await overAcp.create({
            ...ctx,
            session_id: "0190f2d0-0000-7000-8000-0000000ffacb",
            project: on.id,
            engine: "acp",
            agent: "opencode",
            model: { provider: "engine", modelId: "default" },
            mode: "build",
            env: { ...OFFLINE, ...env },
          });
        }
        await until(() => existsSync(join(config, "opencode/package-lock.json")), 60_000);
        expect(paths.some((path) => path.endsWith(".tgz"))).toBe(true);
        expect(paths.filter((path) => path.includes("/security/"))).toEqual([]);
      } finally {
        await overAcp.closeAll();
        registry.close();
      }
    },
    120_000,
  );

  test("a prompt without credentials says so instead of hanging", async () => {
    // OpenCode's own free models are a provider like any other, and off this machine.
    const on = project(() => ({ text: "" }), { provider: {}, disabled_providers: ["opencode"] });
    const { turn } = await session(on, { model: { provider: "engine", modelId: "default" } });
    const round = await turn("Reply with the word pong.");
    expect(round.at(-1)?.type).toBe("error");
  }, 90_000);

  test("brains on Ollama and on an endpoint of one's own reach it, the second with its key", async () => {
    const on = project(() => ({ text: "Here." }));
    const ollama = await session(on, {
      model: { provider: "ollama", modelId: "qwen3-coder:30b" },
      env: { OLLAMA_HOST: on.model.url.replace(/\/v1$/, "") },
    });
    expect(said(await ollama.turn("anyone?"))).toBe("Here.");
    expect(on.model.requests.at(-1)?.model).toBe("qwen3-coder:30b");
    const custom = await session(on, {
      model: { provider: "custom", modelId: "acme/coder" },
      env: { OPENAI_BASE_URL: on.model.url, OPENAI_API_KEY: "sk-the-endpoints-own" },
    });
    expect(said(await custom.turn("anyone?"))).toBe("Here.");
    expect(on.model.requests.at(-1)).toMatchObject({
      model: "acme/coder",
      authorization: "Bearer sk-the-endpoints-own",
    });
  }, 90_000);
});

/** Against a stand-in `opencode serve` that is really spawned: two sessions opened in the same moment. */
test.skipIf(process.platform === "win32")(
  "sessions opened together share one server, and closing leaves none behind",
  async () => {
    const dir = mkdtempSync(join(tmpdir(), "perch-opencode-race-"));
    const binary = join(dir, "opencode.ts");
    const pids = join(dir, "pids");
    writeFileSync(
      binary,
      `#!${process.execPath}
import { appendFileSync } from "node:fs";
appendFileSync(${JSON.stringify(pids)}, process.pid + "\\n");
// As OpenCode is with a round in flight.
process.on("SIGTERM", () => {});
const port = Number(process.argv.find((arg) => arg.startsWith("--port="))?.slice(7));
let n = 0;
Bun.serve({
  port,
  hostname: "127.0.0.1",
  idleTimeout: 0,
  fetch: (request) =>
    new URL(request.url).pathname === "/event"
      ? new Response(new ReadableStream({}), { headers: { "content-type": "text/event-stream" } })
      : Response.json({ id: "oc_" + ++n }),
});
console.log("opencode server listening on http://127.0.0.1:" + port);
`,
      { mode: 0o755 },
    );
    const host = new OpenCodeHost({ binary });
    const session = (sessionId: string) => ({
      sessionId,
      cwd: dir,
      env: { PATH: process.env.PATH ?? "" },
      user: null,
      mode: "build" as const,
      emit: () => {},
    });
    const running = () =>
      readFileSync(pids, "utf8")
        .trim()
        .split("\n")
        .map(Number)
        .filter((pid) => {
          try {
            process.kill(pid, 0);
            return true;
          } catch {
            return false;
          }
        });
    try {
      const [one] = await Promise.all([host.open(session("one")), host.open(session("two"))]);
      expect(running()).toHaveLength(1);
      // One that is closed while it moves to a server of its own takes that one with it.
      one.setMcpServers([{ name: "github", url: "http://127.0.0.1:9/mcp", token: "t" }]);
      await Bun.sleep(0);
      await one.close();
      await until(() => readFileSync(pids, "utf8").trim().split("\n").length === 2);
      await until(() => running().length === 1, 5_000);
      // Nobody waits for it: a runner that stops is gone a moment later.
      void host.closeAll();
      await until(() => running().length === 0, 1_000);
    } finally {
      for (const pid of running()) process.kill(pid);
      removeTree(dir);
    }
  },
  30_000,
);

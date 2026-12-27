#!/usr/bin/env bun
/**
 * A registry-shaped ACP agent for the adapter's tests (task 1.9), built on the official SDK over
 * stdio: modes (build, plan), a model to choose, text chunks, tool calls with results and a diff, a
 * permission request before an edit, the client's fs capabilities, usage in the prompt response,
 * cancellation, resuming with other MCP servers, and a prompt that fails. What it does depends on
 * the prompt's first word. Where the agents Perch ships were run to see (ADR-0204), it does as they
 * do: a prompt's tokens are its own while the cost is the session's so far, and a model it does not
 * have is refused. `FAKE_AGENT=plain` is one that can do neither of the optional things.
 *
 * With `FAKE_STORE`, a directory, its sessions outlive it, as they do with the real ones: another
 * process resumes them, or loads them with `FAKE_AGENT=loads`, playing back what was said.
 * `FAKE_START_MS` is how long it takes to open one.
 */
import { spawn } from "node:child_process";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { Readable, Writable } from "node:stream";
import * as acp from "@agentclientprotocol/sdk";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

type Session = {
  cwd: string;
  mode: string;
  pending: AbortController | null;
  turns: number;
  /** What session/new handed us: Perch's gateway, never a provider (task 1.17). */
  mcpServers: acp.McpServer[];
  model: string;
  /** Dollars, since the session was opened. */
  cost: number;
};
const sessions = new Map<string, Session>();
/** Where the client said a provider is (`providers/set`), and with what. */
let endpoint = "its own";

const plain = process.env.FAKE_AGENT === "plain";
const loads = process.env.FAKE_AGENT === "loads";
const store = process.env.FAKE_STORE;
const stored = (id: string) => `${store}/${id}.json`;
/** A session of an earlier process, as it was put away. */
function fromStore(id: string): Session | undefined {
  if (!store || !existsSync(stored(id))) return undefined;
  const session = { ...(JSON.parse(readFileSync(stored(id), "utf8")) as Session), pending: null };
  sessions.set(id, session);
  return session;
}
const MODELS = ["gpt-5", "gpt-test", "gpt-test-mini", "llama-test", "small-cheap-model"];
/** Started on a model it does not list, it lists that one too. */
const startedOn = process.env.FAKE_MODEL;
if (startedOn) MODELS.push(startedOn);
const configOptions = (session: Session): acp.SessionConfigOption[] =>
  plain
    ? []
    : [
        {
          id: "model",
          name: "Model",
          category: "model",
          type: "select",
          currentValue: session.model,
          options: [
            { group: "own", name: "Its own", options: [{ value: "default", name: "Default" }] },
            {
              group: "others",
              name: "Others",
              options: MODELS.map((value) => ({ value, name: value })),
            },
          ],
        },
      ];

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function runTurn(
  sessionId: string,
  session: Session,
  text: string,
  signal: AbortSignal,
  cx: acp.AgentContext,
): Promise<void> {
  const say = (delta: string) =>
    cx.notify(acp.methods.client.session.update, {
      sessionId,
      update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: delta } },
    });
  const notify = (update: acp.SessionNotification["update"]) =>
    cx.notify(acp.methods.client.session.update, { sessionId, update });
  // Task 1.20: the commit-message prompt asks for the message and nothing else.
  if (text.startsWith("Perch commit message")) {
    const touched = /^\+\+\+ b\/(.+)$/m.exec(text)?.[1] ?? "the project";
    const scope =
      touched
        .split("/")
        .pop()
        ?.replace(/\.[^.]+$/, "") ?? "project";
    await say(`feat(${scope}): update ${touched}\n\nWritten by the fake agent from the diff.`);
    return;
  }
  // A file larger than one message to the api can be, written whole (ADR-0216).
  if (text.startsWith("Write a very large file")) {
    const call = { toolCallId: "call_large" };
    notify({ sessionUpdate: "tool_call", ...call, title: "Write big.json", kind: "edit" });
    const newText = `${"x".repeat(16 * 1024 * 1024)}\n`;
    const path = `${session.cwd}/big.json`;
    const content = [{ type: "diff" as const, path, oldText: null, newText }];
    notify({ sessionUpdate: "tool_call_update", ...call, status: "completed", content });
    await say("Written.");
    return;
  }
  // Task 1.14: the api's ⌘K prompt asks for a replacement and nothing else.
  if (text.startsWith("Perch inline edit")) {
    const fenced = /```[^\n]*\n([\s\S]*?)\n?```/.exec(text);
    const selection = fenced?.[1] ?? "";
    if (/permission/i.test(text)) {
      // Nobody is watching an inline round: the api refuses, and the agent carries on anyway.
      const answer = await cx.request(acp.methods.client.session.requestPermission, {
        sessionId,
        toolCall: { toolCallId: "call_inline", title: "Edit selection", kind: "edit" },
        options: [
          { kind: "allow_once", name: "Allow once", optionId: "once" },
          { kind: "reject_once", name: "Deny", optionId: "no" },
        ],
      });
      const denied = answer.outcome.outcome === "cancelled" || answer.outcome.optionId === "no";
      await say(denied ? "Denied, answering anyway.\n" : "Allowed.\n");
    }
    const rewritten = /uppercase/i.test(text)
      ? selection.toUpperCase()
      : selection
          .split("\n")
          .map((line) => (line ? `// ${line}` : line))
          .join("\n");
    await say(`Here you go:\n\`\`\`\n${rewritten}\n\`\`\`\n`);
    return;
  }
  /**
   * Task 2.16: a turn that carries a context chip from the Preview tab names the file the dev
   * plugin tagged, and the edit has to land there — which is §11's acceptance for the inspector.
   */
  const chipped = /^Context from the preview:\n([\s\S]*?)\n\n([\s\S]*)$/.exec(text);
  if (chipped) {
    const at = /\bat ([^\s:]+):(\d+):(\d+)/.exec(chipped[1] ?? "");
    const asked = (chipped[2] ?? "").trim();
    if (at?.[1]) {
      const path = `${session.cwd}/${at[1]}`;
      await say(`Editing ${at[1]}`);
      notify({
        sessionUpdate: "tool_call",
        toolCallId: "call_preview",
        title: `Edit ${at[1]}`,
        kind: "edit",
        status: "in_progress",
        rawInput: { path },
      });
      const content = `// ${asked}\nexport const App = () => null;\n`;
      await cx.request(acp.methods.client.fs.writeTextFile, { sessionId, path, content });
      notify({
        sessionUpdate: "tool_call_update",
        toolCallId: "call_preview",
        status: "completed",
        content: [{ type: "diff", path, oldText: null, newText: content }],
      });
      await say(` — done.`);
      return;
    }
  }
  /**
   * Task 2.17: a turn that arrives with the codebase index in front of it answers with the files it
   * was handed and the question that followed them — which is §11's acceptance for `@codebase`
   * ("an @codebase question cites the right file") seen from the model's side.
   */
  if (text.startsWith("From this project's index")) {
    const cited = [...text.matchAll(/^([\w./-]+):(\d+)-(\d+)/gm)].map((one) => one[1] ?? "");
    const fence = text.lastIndexOf("```\n\n");
    const asked = fence < 0 ? text : text.slice(fence + 5);
    await say(`cited: ${[...new Set(cited)].join(", ")}\n`);
    await say(`asked: ${asked.trim()}`);
    return;
  }
  const [word] = text.split(/\s+/);
  switch (word) {
    // Two tools at once, each asking before the other was answered.
    case "both": {
      const ask = (name: string) =>
        cx.request(acp.methods.client.session.requestPermission, {
          sessionId,
          toolCall: { toolCallId: `call_${name}`, title: `Write ${name}`, kind: "edit" },
          options: [
            { kind: "allow_once", name: "Allow once", optionId: "once" },
            { kind: "reject_once", name: "Deny", optionId: "no" },
          ],
        });
      const answers = await Promise.all([ask("one"), ask("two")]);
      await say(
        answers
          .map(({ outcome }) => (outcome.outcome === "selected" ? outcome.optionId : "cancelled"))
          .join(" "),
      );
      return;
    }
    case "edit": {
      await say("Reading the project");
      await notify({
        sessionUpdate: "tool_call",
        toolCallId: "call_read",
        title: "Read README.md",
        kind: "read",
        status: "pending",
        rawInput: { path: `${session.cwd}/README.md` },
      });
      await notify({
        sessionUpdate: "tool_call_update",
        toolCallId: "call_read",
        status: "completed",
        content: [{ type: "content", content: { type: "text", text: "# Project" } }],
      });
      await notify({
        sessionUpdate: "tool_call",
        toolCallId: "call_edit",
        title: "Edit notes.txt",
        kind: "edit",
        status: "pending",
        rawInput: { path: `${session.cwd}/notes.txt` },
      });
      const permission = await cx.request(acp.methods.client.session.requestPermission, {
        sessionId,
        toolCall: { toolCallId: "call_edit", title: "Edit notes.txt", kind: "edit" },
        options: [
          { kind: "allow_once", name: "Allow once", optionId: "once" },
          { kind: "allow_always", name: "Always allow", optionId: "always" },
          { kind: "reject_once", name: "Deny", optionId: "no" },
        ],
      });
      if (permission.outcome.outcome === "cancelled") return;
      const allowed = permission.outcome.optionId !== "no";
      if (allowed) {
        const content = "written by the agent\n";
        await cx.request(acp.methods.client.fs.writeTextFile, {
          sessionId,
          path: `${session.cwd}/notes.txt`,
          content,
        });
        await notify({
          sessionUpdate: "tool_call_update",
          toolCallId: "call_edit",
          status: "completed",
          content: [
            { type: "diff", path: `${session.cwd}/notes.txt`, oldText: null, newText: content },
          ],
          rawOutput: { option: permission.outcome.optionId },
        });
        await say(" and applied the edit.");
      } else {
        await notify({
          sessionUpdate: "tool_call_update",
          toolCallId: "call_edit",
          status: "failed",
          rawOutput: { denied: true },
        });
        await say(" and skipped the edit.");
      }
      return;
    }
    case "read": {
      try {
        const file = await cx.request(acp.methods.client.fs.readTextFile, {
          sessionId,
          path: text.slice("read ".length).trim(),
        });
        await say(`file says: ${file.content.trim()}`);
      } catch (error) {
        await say(`read refused: ${error instanceof Error ? error.message : String(error)}`);
      }
      return;
    }
    case "slow": {
      for (let i = 0; i < 100 && !signal.aborted; i++) {
        await say(`tick ${i} `);
        await sleep(50);
      }
      return;
    }
    // Task 1.13: a 30-line file, then three edits far apart (three hunks), then a code block.
    case "seed": {
      const path = `${session.cwd}/notes.txt`;
      const content = `${Array.from({ length: 30 }, (_, i) => `line ${i + 1}`).join("\n")}\n`;
      await notify({
        sessionUpdate: "tool_call",
        toolCallId: "call_seed",
        title: "Write notes.txt",
        kind: "edit",
        status: "pending",
        rawInput: { path },
      });
      await cx.request(acp.methods.client.fs.writeTextFile, { sessionId, path, content });
      await notify({
        sessionUpdate: "tool_call_update",
        toolCallId: "call_seed",
        status: "completed",
        content: [{ type: "diff", path, oldText: null, newText: content }],
      });
      await say("Seeded notes.txt with 30 lines.");
      return;
    }
    case "spread": {
      const path = `${session.cwd}/notes.txt`;
      const file = await cx.request(acp.methods.client.fs.readTextFile, { sessionId, path });
      const edited = file.content
        .split("\n")
        .map((line) =>
          ["line 2", "line 15", "line 28"].includes(line) ? `${line} (edited)` : line,
        )
        .join("\n");
      await notify({
        sessionUpdate: "tool_call",
        toolCallId: "call_spread",
        title: "Edit notes.txt",
        kind: "edit",
        status: "pending",
        rawInput: { path },
      });
      await cx.request(acp.methods.client.fs.writeTextFile, { sessionId, path, content: edited });
      await notify({
        sessionUpdate: "tool_call_update",
        toolCallId: "call_spread",
        status: "completed",
        content: [{ type: "diff", path, oldText: file.content, newText: edited }],
      });
      await say("Edited lines 2, 15, and 28.");
      return;
    }
    case "snippet":
      await say(
        "Here is a note to apply:\n```txt path=snippet.txt\nhello from a code block\n```\n",
      );
      return;
    // Everything it was given, a line of it at a time.
    case "echo":
      await say(text);
      return;
    case "mode?":
      await say(session.mode);
      return;
    case "model?":
      await say(`model: ${session.model}, at ${endpoint}`);
      return;
    // A dollar a turn, told the way Claude's agent tells it: the session's total, twice.
    case "spend":
      session.cost += 1;
      for (const amount of [session.cost - 0.5, session.cost]) {
        await notify({
          sessionUpdate: "usage_update",
          used: 100,
          size: 200_000,
          cost: { amount, currency: "USD" },
        });
      }
      await say("Spent a dollar.");
      return;
    case "servers?":
      await say(`servers: ${session.mcpServers.map((server) => server.name).join(", ")}`);
      return;
    // Task 1.15: which provider variables the engine was started with — names only, never values,
    // because a key must not reach a model context or a transcript (AGENTS.md §1.6).
    case "env?": {
      const names = [
        "OPENAI_API_KEY",
        "ANTHROPIC_API_KEY",
        "OLLAMA_HOST",
        "OPENAI_BASE_URL",
      ].filter((name) => (process.env[name] ?? "") !== "");
      await say(names.length > 0 ? `env: ${names.join(", ")}` : "env: none");
      return;
    }
    // Task 2.13: the project's own environment, as the value itself — which is what makes the
    // transcript's redaction provable rather than assumed.
    case "secret?":
      await say(`DATABASE_URL=${process.env.DATABASE_URL ?? "none"}`);
      return;
    // The brain's credential, the same way: an engine gets it in its environment (spec §3.4), and
    // an agent asked for it will print it — which is what the transcript must never carry.
    case "key?":
      await say(`OPENAI_API_KEY=${process.env.OPENAI_API_KEY ?? "none"}`);
      return;
    // Whose home the agent is in (ADR-0196), and what somebody's CLI login there would give it.
    case "home?": {
      const home = process.env.HOME ?? "";
      let login = "none";
      try {
        login = readFileSync(`${home}/.codex/auth.json`, "utf8").trim();
      } catch {
        // nobody is signed in here
      }
      await say(`home: ${home}\nlogin: ${login}`);
      return;
    }
    // Task 1.17: the tools an MCP server gives the agent, used through whatever Perch injected.
    case "tools?": {
      const http = session.mcpServers.filter(
        (server): server is Extract<acp.McpServer, { type: "http" }> =>
          "type" in server && server.type === "http",
      );
      if (http.length === 0) {
        await say("mcp: none");
        return;
      }
      for (const server of http) {
        const headers = Object.fromEntries(server.headers.map((h) => [h.name, h.value]));
        const client = new Client({ name: "fake-agent", version: "1" }, { capabilities: {} });
        await client.connect(
          new StreamableHTTPClientTransport(new URL(server.url), { requestInit: { headers } }),
        );
        try {
          const listed = await client.listTools();
          await say(`mcp ${server.name} tools: ${listed.tools.map((t) => t.name).join(", ")}\n`);
          const called = await client.callTool({ name: "list_issues", arguments: { repo: "o/r" } });
          const content = Array.isArray(called.content) ? called.content : [];
          const texts = content
            .map((part) => (part && part.type === "text" ? part.text : ""))
            .filter(Boolean);
          await say(`mcp ${server.name} issues: ${texts.join(" ")}\n`);
          // What the runner actually holds, so a test can prove it is not the provider's.
          await say(`mcp ${server.name} bearer: ${headers.authorization ?? "none"}\n`);
        } finally {
          await client.close().catch(() => undefined);
        }
      }
      return;
    }
    case "fail":
      throw new Error("the model is unavailable");
    // Gone without a word, as one that has run out of memory is.
    case "crash":
      process.exit(9);
      return;
    // At it for good, and nothing it is told reaches it.
    case "deaf":
      await say("Working");
      await new Promise(() => {});
      return;
    // A tool that puts a program in the background: under nobody, in a group of its own. "late" is one
    // that runs before the runner hears of it, and an agent that started a helper of its own meanwhile.
    case "background": {
      const announce = () =>
        notify({
          sessionUpdate: "tool_call",
          toolCallId: "call_background",
          title: "sleep",
          kind: "execute",
          status: "in_progress",
          rawInput: {},
        });
      const late = text.includes("late");
      const helper = late ? spawn("sh", ["-c", "sleep 4712; true"], { stdio: "ignore" }) : null;
      if (!late) await announce();
      const shell = spawn("sh", ["-c", "sleep 4711 >/dev/null 2>&1 & echo $!"], {
        stdio: ["ignore", "pipe", "ignore"],
        detached: true,
      });
      let pid = "";
      for await (const chunk of shell.stdout) pid += String(chunk);
      if (late) await announce();
      await say(`pid ${pid.trim()}${helper ? ` ${helper.pid}` : ""}`);
      while (text.includes("and stay") && !signal.aborted) await sleep(20);
      return;
    }
    case "pid?":
      await say(`pid ${process.pid}`);
      return;
    default:
      await say("Hello from the fake agent");
      await say(` (turn ${session.turns}).`);
  }
}

const stream = acp.ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin));

acp
  .agent({ name: "perch-fake-agent" })
  .onRequest("initialize", () => ({
    protocolVersion: acp.PROTOCOL_VERSION,
    agentCapabilities: {
      loadSession: loads,
      promptCapabilities: { image: !plain },
      ...(plain || loads ? {} : { providers: {}, sessionCapabilities: { resume: {} } }),
    },
    authMethods: [],
  }))
  .onRequest("providers/list", () => ({
    providers: [{ providerId: "openai", supported: ["openai"], required: false }],
  }))
  .onRequest("providers/set", (ctx) => {
    endpoint = `${ctx.params.baseUrl} with ${ctx.params.headers?.Authorization ?? "no key"}`;
    return {};
  })
  .onRequest("authenticate", () => ({}))
  .onRequest("session/new", async (ctx) => {
    await sleep(Number(process.env.FAKE_START_MS ?? 0));
    if (store) appendFileSync(`${store}/opened`, `${process.pid}\n`);
    const sessionId = `fake-${crypto.randomUUID().slice(0, 8)}`;
    const session: Session = {
      cwd: ctx.params.cwd,
      mode: "build",
      pending: null,
      turns: 0,
      mcpServers: ctx.params.mcpServers ?? [],
      model: startedOn ?? "default",
      cost: 0,
    };
    sessions.set(sessionId, session);
    return {
      sessionId,
      configOptions: configOptions(session),
      modes: {
        currentModeId: "build",
        availableModes: [
          { id: "build", name: "Build" },
          { id: "plan", name: "Plan" },
        ],
      },
    };
  })
  .onRequest("session/set_mode", (ctx) => {
    const session = sessions.get(ctx.params.sessionId);
    if (session) session.mode = ctx.params.modeId;
    return {};
  })
  .onRequest("session/set_config_option", (ctx) => {
    const session = sessions.get(ctx.params.sessionId);
    const value = String(ctx.params.value);
    if (!session || ctx.params.configId !== "model" || !["default", ...MODELS].includes(value)) {
      throw new Error(`Invalid value for config option ${ctx.params.configId}: ${value}`);
    }
    session.model = value;
    return { configOptions: configOptions(session) };
  })
  // The conversation goes on, with the servers it is resumed with and no others.
  .onRequest("session/load", async (ctx) => {
    const { sessionId } = ctx.params;
    const session = fromStore(sessionId);
    if (!session) throw new Error(`unknown session ${sessionId}`);
    await ctx.client.notify("session/update", {
      sessionId,
      update: {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "what was said before" },
      },
    });
    return { configOptions: configOptions(session) };
  })
  .onRequest("session/resume", (ctx) => {
    const session = sessions.get(ctx.params.sessionId) ?? fromStore(ctx.params.sessionId);
    if (!session) throw new Error(`unknown session ${ctx.params.sessionId}`);
    session.mcpServers = ctx.params.mcpServers ?? [];
    return { configOptions: configOptions(session) };
  })
  .onRequest("session/prompt", async (ctx) => {
    const session = sessions.get(ctx.params.sessionId);
    if (!session) throw new Error(`unknown session ${ctx.params.sessionId}`);
    const text = ctx.params.prompt
      .map((block) =>
        block.type === "text"
          ? block.text
          : block.type === "image"
            ? ` [${block.mimeType}, ${block.data.length}]`
            : "",
      )
      .join("");
    session.pending?.abort();
    session.pending = new AbortController();
    session.turns += 1;
    if (store) writeFileSync(stored(ctx.params.sessionId), JSON.stringify(session));
    await runTurn(ctx.params.sessionId, session, text, session.pending.signal, ctx.client);
    const stopReason = session.pending.signal.aborted ? "cancelled" : "end_turn";
    session.pending = null;
    return {
      stopReason,
      usage: {
        inputTokens: text.length,
        outputTokens: 7,
        totalTokens: text.length + 7,
      },
    };
  })
  .onNotification("session/cancel", (ctx) => {
    sessions.get(ctx.params.sessionId)?.pending?.abort();
  })
  .connect(stream);

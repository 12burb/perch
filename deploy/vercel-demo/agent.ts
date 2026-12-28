/**
 * The demo's stand-in coding agent. It speaks ACP like the real ones, so the session pane, the
 * permission prompt, the diff and Restore are all Perch's own; only the thinking is scripted. It
 * makes one small, real edit to the open project, and asks before it writes.
 */
import { Readable, Writable } from "node:stream";
import * as acp from "@agentclientprotocol/sdk";

const NOTE = "\n\n_(Scripted demo agent. With your own AI key, a real one works here.)_";
type Session = { cwd: string; mode: string; stop: AbortController | null; turns: number };
/** Perch puts a session on the model it names, and refuses an agent that offers none (ADR-0204). */
const configOptions: acp.SessionConfigOption[] = [
  {
    id: "model",
    name: "Model",
    category: "model",
    type: "select",
    currentValue: "demo-model",
    options: [{ value: "demo-model", name: "Demo model (scripted)" }],
  },
];
const sessions = new Map<string, Session>();

async function round(
  id: string,
  session: Session,
  text: string,
  signal: AbortSignal,
  cx: acp.AgentContext,
) {
  const update = (one: acp.SessionNotification["update"]) =>
    cx.notify(acp.methods.client.session.update, { sessionId: id, update: one });
  const say = async (words: string) => {
    for (const piece of words.match(/[\s\S]{1,18}/g) ?? []) {
      if (signal.aborted) return;
      await update({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: piece },
      });
      await Bun.sleep(20);
    }
  };
  if (text.startsWith("Perch commit message")) {
    const file = /^\+\+\+ b\/(.+)$/m.exec(text)?.[1] ?? "the project";
    return say(`chore: update ${file}\n\nWritten by the scripted demo agent.`);
  }
  if (text.startsWith("Perch inline edit")) {
    const picked = /```[^\n]*\n([\s\S]*?)\n?```/.exec(text)?.[1] ?? "";
    return say(`\`\`\`\n// Edited by the scripted demo agent\n${picked}\n\`\`\`\n`);
  }

  const path = `${session.cwd}/src/index.ts`;
  const relative = "src/index.ts";
  if (session.mode === "plan") {
    return say(
      `Here's how I'd do it:\n\n1. Read \`${relative}\`.\n2. Add a \`/hello\` route beside \`/health\`.\n3. Ask you before saving.\n\nSwitch to Build and send it again to watch that happen.${NOTE}`,
    );
  }
  await say(`I'll read \`${relative}\` first.\n`);
  await update({
    sessionUpdate: "tool_call",
    toolCallId: `read-${session.turns}`,
    title: `Read ${relative}`,
    kind: "read",
    status: "in_progress",
    rawInput: { path },
  });
  const before = await cx.request(acp.methods.client.fs.readTextFile, { sessionId: id, path }).then(
    (file) => file.content,
    () => null,
  );
  await update({
    sessionUpdate: "tool_call_update",
    toolCallId: `read-${session.turns}`,
    status: before === null ? "failed" : "completed",
  });
  if (signal.aborted) return;

  const anchor = '    if (url.pathname === "/health")';
  let target = path;
  let title = `Edit ${relative}`;
  let after: string;
  if (before?.includes(anchor) && !before.includes('"/hello"')) {
    after = before.replace(
      anchor,
      `    if (url.pathname === "/hello") return Response.json({ hello: "from the demo agent" });\n${anchor}`,
    );
  } else {
    target = `${session.cwd}/NOTES.md`;
    title = "Edit NOTES.md";
    const old = await cx
      .request(acp.methods.client.fs.readTextFile, { sessionId: id, path: target })
      .then(
        (f) => f.content,
        () => "# Notes\n",
      );
    after = `${old.trimEnd()}\n- Asked: ${text.replace(/\s+/g, " ").trim().slice(0, 120)}\n`;
  }
  const oldText = target === path ? before : null;
  const call = `edit-${session.turns}`;
  await say(
    target === path
      ? "I can add a small `/hello` route. Shall I?\n"
      : "I'll write your request down in `NOTES.md`. Shall I?\n",
  );
  await update({
    sessionUpdate: "tool_call",
    toolCallId: call,
    title,
    kind: "edit",
    status: "pending",
    rawInput: { path: target },
  });
  const { outcome } = await cx.request(acp.methods.client.session.requestPermission, {
    sessionId: id,
    toolCall: { toolCallId: call, title, kind: "edit" },
    options: [
      { kind: "allow_once", name: "Allow once", optionId: "once" },
      { kind: "allow_always", name: "Always allow", optionId: "always" },
      { kind: "reject_once", name: "Deny", optionId: "no" },
    ],
  });
  if (outcome.outcome === "cancelled") return;
  if (outcome.optionId === "no") {
    await update({
      sessionUpdate: "tool_call_update",
      toolCallId: call,
      status: "failed",
      rawOutput: { denied: true },
    });
    return say(`Fine, I left the files alone.${NOTE}`);
  }
  await cx.request(acp.methods.client.fs.writeTextFile, {
    sessionId: id,
    path: target,
    content: after,
  });
  await update({
    sessionUpdate: "tool_call_update",
    toolCallId: call,
    status: "completed",
    content: [{ type: "diff", path: target, oldText, newText: after }],
  });
  await say(`Done. Open **Changes** to see the diff, or Restore to undo it.${NOTE}`);
}

acp
  .agent({ name: "perch-demo-agent" })
  .onRequest("initialize", () => ({
    protocolVersion: acp.PROTOCOL_VERSION,
    agentCapabilities: { loadSession: false },
    authMethods: [],
  }))
  .onRequest("authenticate", () => ({}))
  .onRequest("session/new", (ctx) => {
    const sessionId = `demo-${crypto.randomUUID().slice(0, 8)}`;
    sessions.set(sessionId, { cwd: ctx.params.cwd, mode: "build", stop: null, turns: 0 });
    return {
      sessionId,
      configOptions,
      modes: {
        currentModeId: "build",
        availableModes: [
          { id: "build", name: "Build" },
          { id: "plan", name: "Plan" },
        ],
      },
    };
  })
  .onRequest("session/set_config_option", (ctx) => {
    const { configId, value } = ctx.params;
    if (configId !== "model" || value !== "demo-model") {
      throw new Error("the demo has one scripted model");
    }
    return { configOptions };
  })
  .onRequest("session/set_mode", (ctx) => {
    const session = sessions.get(ctx.params.sessionId);
    if (session) session.mode = ctx.params.modeId;
    return {};
  })
  .onRequest("session/prompt", async (ctx) => {
    const session = sessions.get(ctx.params.sessionId);
    if (!session) throw new Error("unknown session");
    const text = ctx.params.prompt
      .map((block) => (block.type === "text" ? block.text : ""))
      .join("");
    session.stop?.abort();
    const stop = new AbortController();
    session.stop = stop;
    session.turns += 1;
    await round(ctx.params.sessionId, session, text, stop.signal, ctx.client);
    if (session.stop === stop) session.stop = null;
    return {
      stopReason: stop.signal.aborted ? "cancelled" : "end_turn",
      usage: { inputTokens: 40, outputTokens: 30, totalTokens: 70 },
    };
  })
  .onNotification("session/cancel", (ctx) => {
    sessions.get(ctx.params.sessionId)?.stop?.abort();
  })
  .connect(acp.ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin)));

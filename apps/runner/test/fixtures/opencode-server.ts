/**
 * A stand-in for `opencode serve` (task 1.10): the handful of endpoints the adapter uses, with the
 * SSE stream OpenCode's SDK reads, behaving by the prompt's first word (edit, ask, both, slow, fail,
 * stuck, mode?, extra, or a plain reply). Files are written for real under the request's directory,
 * so a test can see the edit the way a person would. The events and their order are those of the
 * pinned 1.18.30, which the same tests also run against (`opencode.test.ts`): the person's own
 * message comes back as one, a reply arrives as deltas of a part, a tool has no arguments until it
 * runs, and a refused permission ends the round.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

/** What OpenCode says a message changed: paths from the project, and a patch with no `a/` and `b/`. */
type FileDiff = {
  file: string;
  patch: string;
  additions: number;
  deletions: number;
  status: "added" | "modified" | "deleted";
};
type Session = {
  id: string;
  directory: string;
  /** What each of the person's messages changed. */
  diffs: Map<string, FileDiff[]>;
  aborted: boolean;
  waiting: Map<string, (response: string) => void>;
};

/** The models the server was set up with, by provider. */
const PROVIDERS: Record<string, string[]> = {
  openai: ["gpt-5", "gpt-test-mini"],
  fake: ["fake-model"],
};

const added = (file: string, content: string): FileDiff => {
  const lines = content.trimEnd().split("\n");
  return {
    file,
    patch: `Index: ${file}\n${"=".repeat(67)}\n--- ${file}\t\n+++ ${file}\t\n@@ -0,0 +1,${lines.length} @@\n${lines.map((line) => `+${line}\n`).join("")}`,
    additions: lines.length,
    deletions: 0,
    status: "added",
  };
};

export type FakeOpenCode = {
  url: string;
  prompts: {
    sessionID: string;
    agent?: string;
    model?: unknown;
    tools?: Record<string, boolean>;
    text: string;
  }[];
  replies: { sessionID: string; permissionID: string; response: string }[];
  close(): void;
};

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export function startFakeOpenCode(): FakeOpenCode {
  const sessions = new Map<string, Session>();
  const listeners = new Set<ReadableStreamDefaultController<Uint8Array>>();
  const encoder = new TextEncoder();
  const prompts: FakeOpenCode["prompts"] = [];
  const replies: FakeOpenCode["replies"] = [];
  let counter = 0;

  const emit = (event: Record<string, unknown>) => {
    const chunk = encoder.encode(`data: ${JSON.stringify(event)}\n\n`);
    for (const controller of listeners) {
      try {
        controller.enqueue(chunk);
      } catch {
        listeners.delete(controller);
      }
    }
  };

  const part = (
    session: Session,
    messageID: string,
    extra: Record<string, unknown>,
    id = `prt_${++counter}`,
  ) => {
    emit({
      type: "message.part.updated",
      properties: {
        sessionID: session.id,
        part: { id, sessionID: session.id, messageID, ...extra },
        time: Date.now(),
      },
    });
    return id;
  };
  const message = (session: Session, info: Record<string, unknown>) =>
    emit({
      type: "message.updated",
      properties: { sessionID: session.id, info: { ...info, sessionID: session.id } },
    });
  const status = (session: Session, value: Record<string, unknown>) =>
    emit({ type: "session.status", properties: { sessionID: session.id, status: value } });

  async function runPrompt(
    session: Session,
    text: string,
    agent: string | undefined,
  ): Promise<Record<string, unknown>> {
    // Said to nobody: the stream was not up yet, or had dropped. The answer itself still has it.
    if (text.startsWith("unheard")) {
      const id = `msg_${++counter}`;
      const part = { type: "text", text: "Hello all the same", id: `prt_${++counter}` };
      return {
        info: {
          id,
          role: "assistant",
          sessionID: session.id,
          parentID: "msg_0",
          cost: 0.01,
          tokens: { input: 10, output: 4 },
        },
        parts: [{ ...part, messageID: id, sessionID: session.id }],
      };
    }
    const userID = `msg_${++counter}`;
    message(session, { id: userID, role: "user", time: { created: Date.now() } });
    part(session, userID, { type: "text", text });
    status(session, { type: "busy" });
    const messageID = `msg_${++counter}`;
    const changed: FileDiff[] = [];
    const [word] = text.split(/\s+/);
    const tokens = { input: 10, output: 4, reasoning: 0, cache: { read: 0, write: 0 } };
    const info: Record<string, unknown> = {
      id: messageID,
      sessionID: session.id,
      role: "assistant",
      time: { created: Date.now() },
      parentID: userID,
      modelID: "fake-model",
      providerID: "fake",
      mode: agent ?? "build",
      path: { cwd: session.directory, root: session.directory },
      cost: 0.01,
      tokens,
    };
    message(session, info);
    const say = async (words: string) => {
      const id = part(session, messageID, { type: "text", text: "" });
      for (const delta of words.match(/[\s\S]{1,32}/g) ?? []) {
        emit({
          type: "message.part.delta",
          properties: { sessionID: session.id, messageID, partID: id, field: "text", delta },
        });
      }
      part(session, messageID, { type: "text", text: words }, id);
    };
    /** The end of the message's only step: what it cost, and which files moved while it ran. */
    const finish = () => {
      session.diffs.set(userID, changed);
      part(session, messageID, { type: "step-finish", reason: "stop", cost: 0.01, tokens });
      if (changed.length > 0) {
        const files = changed.map((one) => join(session.directory, one.file));
        part(session, messageID, { type: "patch", hash: "0", files });
      }
      message(session, info);
      status(session, { type: "idle" });
      emit({ type: "session.idle", properties: { sessionID: session.id } });
      return { info, parts: [] };
    };
    /** Asks for a permission the way a running tool does, and answers with what was said. */
    const asked = (id: string, file: string) =>
      new Promise<string>((resolve) => {
        session.waiting.set(id, resolve);
        emit({
          type: "permission.asked",
          properties: {
            id,
            sessionID: session.id,
            permission: "edit",
            patterns: [file],
            metadata: { filepath: join(session.directory, file) },
            always: ["*"],
            tool: { messageID, callID: "call_edit" },
          },
        });
      });
    /** The edit, asked about first when it is to be. It answers whether it was let through. */
    const edit = async (ask: boolean): Promise<boolean> => {
      const file = join(session.directory, "notes.txt");
      const input = { filePath: file, oldString: "", newString: "written by opencode\n" };
      const tool = { type: "tool", callID: "call_edit", tool: "edit" };
      const time = { start: 1, end: 2 };
      const id = part(session, messageID, {
        ...tool,
        state: { status: "pending", input: {}, raw: "" },
      });
      await sleep(5);
      part(session, messageID, { ...tool, state: { status: "running", input, time } }, id);
      if (ask && (await asked("perm-1", "notes.txt")) === "reject") {
        const error = "The user rejected permission to use this specific tool call.";
        part(session, messageID, { ...tool, state: { status: "error", input, error, time } }, id);
        return false;
      }
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, input.newString);
      const diff = added("notes.txt", input.newString);
      changed.push(diff);
      // The tool names the file whole, and does not say that it is new.
      const patch = diff.patch.replaceAll(" notes.txt", ` ${file}`);
      const filediff = { file, patch, additions: diff.additions, deletions: 0 };
      const metadata = { diagnostics: {}, diff: patch, filediff, truncated: false };
      const output = "Edit applied successfully.";
      const state = { status: "completed", input, output, title: "notes.txt", metadata, time };
      part(session, messageID, { ...tool, state }, id);
      return true;
    };
    // Perch's two picker-less prompts (tasks 1.14 and 1.20): a project whose default engine is
    // OpenCode runs ⌘K and the commit message here, so the stand-in answers them the way the ACP
    // fixture does — one message, no fences, nothing else.
    if (text.startsWith("Perch commit message")) {
      const touched = /^\+\+\+ b\/(.+)$/m.exec(text)?.[1] ?? "the project";
      const scope =
        touched
          .split("/")
          .pop()
          ?.replace(/\.[^.]+$/, "") ?? "project";
      await say(`feat(${scope}): update ${touched}\n\nWritten by fake OpenCode from the diff.`);
      return finish();
    }
    if (text.startsWith("Perch inline edit")) {
      const fenced = /```[^\n]*\n([\s\S]*?)\n?```/.exec(text);
      const selection = fenced?.[1] ?? "";
      const rewritten = /uppercase/i.test(text)
        ? selection.toUpperCase()
        : selection
            .split("\n")
            .map((line) => (line ? `// ${line}` : line))
            .join("\n");
      await say(`Here you go:\n\`\`\`\n${rewritten}\n\`\`\`\n`);
      return finish();
    }
    switch (word) {
      case "edit":
        await say("Editing");
        await edit(false);
        await say(" done.");
        break;
      case "ask":
        await say("Asking");
        // A refusal is the end of the round: OpenCode does not go on to talk about it.
        if (await edit(true)) await say(" done.");
        break;
      // Two tools at once, each asking before the other was answered.
      case "both": {
        const answers = await Promise.all([asked("perm-a", "a.txt"), asked("perm-b", "b.txt")]);
        if (!answers.includes("reject")) await say("Both.");
        break;
      }
      // A provider that will not answer: OpenCode asks again, later each time, and says only this.
      case "stuck":
        for (let attempt = 1; attempt <= 5 && !session.aborted; attempt++) {
          const next = Date.now() + 2_000;
          status(session, { type: "retry", attempt, message: "Cannot connect to API", next });
          await sleep(40);
          if (!session.aborted) status(session, { type: "busy" });
        }
        break;
      case "slow":
        for (let i = 0; i < 100 && !session.aborted; i++) {
          await say(`tick ${i} `);
          await sleep(40);
        }
        break;
      case "fail":
        emit({
          type: "session.error",
          properties: {
            sessionID: session.id,
            error: { name: "ProviderAuthError", data: { providerID: "openai", message: "no key" } },
          },
        });
        info.error = {
          name: "ProviderAuthError",
          data: { providerID: "openai", message: "no key" },
        };
        break;
      case "mode?":
        await say(agent ?? "build");
        break;
      case "extra": {
        const file = join(session.directory, "extra.txt");
        writeFileSync(file, "made on the side\n");
        changed.push(added("extra.txt", "made on the side\n"));
        await say("Changed something on the side.");
        break;
      }
      default:
        await say("Hello from");
        await say(" fake OpenCode");
    }
    if (session.aborted) {
      info.error = { name: "MessageAbortedError", data: { message: "Aborted" } };
      emit({ type: "session.error", properties: { sessionID: session.id, error: info.error } });
    }
    return finish();
  }

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 255,
    async fetch(request) {
      const url = new URL(request.url);
      // The SDK sends the directory URL-encoded in the x-opencode-directory header (or the query).
      const rawDirectory =
        url.searchParams.get("directory") ?? request.headers.get("x-opencode-directory");
      const directory = rawDirectory ? decodeURIComponent(rawDirectory) : process.cwd();
      const segments = url.pathname.split("/").filter(Boolean);
      if (url.pathname === "/event") {
        let controller!: ReadableStreamDefaultController<Uint8Array>;
        const stream = new ReadableStream<Uint8Array>({
          start(c) {
            controller = c;
            listeners.add(c);
            c.enqueue(
              encoder.encode(
                `data: ${JSON.stringify({ type: "server.connected", properties: {} })}\n\n`,
              ),
            );
          },
          cancel() {
            listeners.delete(controller);
          },
        });
        return new Response(stream, {
          headers: { "content-type": "text/event-stream", "cache-control": "no-cache" },
        });
      }
      if (url.pathname === "/config/providers") {
        const providers = Object.entries(PROVIDERS).map(([id, models]) => ({
          id,
          models: Object.fromEntries(models.map((model) => [model, { id: model }])),
        }));
        return Response.json({ providers, default: {} });
      }
      if (request.method === "POST" && url.pathname === "/session") {
        const body = (await request.json().catch(() => ({}))) as { title?: string };
        const id = `oc_${++counter}`;
        sessions.set(id, {
          id,
          directory,
          diffs: new Map(),
          aborted: false,
          waiting: new Map(),
        });
        return Response.json({
          id,
          projectID: "proj",
          directory,
          title: body.title ?? "",
          version: "1.18.30",
          time: { created: Date.now(), updated: Date.now() },
        });
      }
      if (segments[0] === "session" && segments[1]) {
        const session = sessions.get(segments[1]);
        if (!session) return Response.json({ name: "NotFoundError", data: {} }, { status: 404 });
        if (request.method === "POST" && segments[2] === "message") {
          const body = (await request.json()) as {
            parts: { type: string; text?: string }[];
            agent?: string;
            model?: unknown;
            tools?: Record<string, boolean>;
          };
          const text = body.parts.map((p) => (p.type === "text" ? (p.text ?? "") : "")).join("");
          const { agent, model, tools } = body;
          prompts.push({ sessionID: session.id, agent, model, tools, text });
          session.aborted = false;
          return Response.json(await runPrompt(session, text, body.agent));
        }
        if (request.method === "POST" && segments[2] === "permissions" && segments[3]) {
          const body = (await request.json()) as { response: string };
          replies.push({
            sessionID: session.id,
            permissionID: segments[3],
            response: body.response,
          });
          const waiting = session.waiting.get(segments[3]);
          if (waiting) {
            session.waiting.delete(segments[3]);
            const reply = { requestID: segments[3], reply: body.response };
            emit({ type: "permission.replied", properties: { sessionID: session.id, ...reply } });
            waiting(body.response);
            return Response.json(true);
          }
          return Response.json({ name: "NotFoundError", data: {} }, { status: 404 });
        }
        if (request.method === "POST" && segments[2] === "abort") {
          session.aborted = true;
          for (const waiting of session.waiting.values()) waiting("reject");
          session.waiting.clear();
          return Response.json(true);
        }
        if (request.method === "GET" && segments[2] === "diff") {
          // Of one message. The session as a whole has none to give.
          return Response.json(session.diffs.get(url.searchParams.get("messageID") ?? "") ?? []);
        }
        if (request.method === "GET" && segments.length === 2) {
          return Response.json({ id: session.id, projectID: "proj", directory, title: "" });
        }
        if (request.method === "DELETE" && segments.length === 2) {
          sessions.delete(session.id);
          return Response.json(true);
        }
      }
      return Response.json(
        { name: "NotFoundError", data: { path: url.pathname } },
        { status: 404 },
      );
    },
  });

  return {
    url: `http://127.0.0.1:${server.port}`,
    prompts,
    replies,
    close: () => {
      for (const controller of listeners) {
        try {
          controller.close();
        } catch {
          // already gone
        }
      }
      listeners.clear();
      server.stop(true);
    },
  };
}

/**
 * The cli-harness adapter (spec §3.3, §3.6 lane C; task 1.11, ADR-0077, ADR-0204): the official CLIs in
 * headless mode under the person's own login, on their own machine. Behind the `cli_harness`
 * feature flag (off by default) and only on local runners: a turn spawns the CLI in the project
 * (Codex `exec --json`, Claude Code `-p --output-format stream-json`), its JSONL stream becomes
 * EngineEvents, and the CLI's own session id resumes the conversation on the next turn. The CLIs
 * run with their own approval policies; there are no Perch permission prompts on this lane.
 */
import { type ChildProcess, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import type { EngineEvent, FileDiff, SessionMcpServer, SessionMode } from "@perch/events";
import type { Endpoint } from "./brain.ts";
import { unifiedDiff } from "./diff.ts";
import { asUser, type RunAs } from "./identity.ts";
import { note } from "./note.ts";
import { projectRelative } from "./paths.ts";
import { AGENT_SPAWN, endAgent, endPrograms, marked } from "./programs.ts";

export type CliHarnessSpec = {
  name: string;
  command: string;
  /** The providers whose brains it runs on; any when absent. */
  providers?: readonly string[];
  /**
   * Arguments for a turn; `resume` is the CLI's own session id from an earlier turn. The prompt goes
   * after `--`: one that begins with a dash (a pasted list, a flag's name) is text, not an option.
   */
  args: (turn: {
    prompt: string;
    cwd: string;
    mode: SessionMode;
    resume: string | null;
    /** The model to run on; null leaves it to the CLI's own settings. */
    model: string | null;
    /** The brain's endpoint, for a CLI that takes one as an argument. The key stays in the environment. */
    endpoint: Endpoint | null;
  }) => string[];
  /** Turns one JSONL line into events; `session` reports the CLI's session id when it appears. */
  parse: (line: Record<string, unknown>, ctx: ParseContext) => EngineEvent[];
};

export type ParseContext = {
  cwd: string;
  /** Called with the CLI's session/thread id, for the next turn's resume. */
  session: (id: string) => void;
  /** Tool calls already reported this turn (so a result can follow a call). */
  tools: Map<string, { name: string }>;
  /** What the CLI's thread has counted so far, for one that counts the thread: kept across turns. */
  readonly counted: { input: number; output: number };
  /** What the CLI last said had gone wrong, for a turn that then ends without a word. */
  trouble: string | null;
};

function text(value: unknown): string {
  if (typeof value === "string") return value;
  if (Array.isArray(value)) {
    return value
      .map((block) => {
        if (typeof block === "string") return block;
        const b = block as { type?: string; text?: string };
        return b.type === "text" && typeof b.text === "string" ? b.text : "";
      })
      .filter(Boolean)
      .join("\n");
  }
  if (value === null || value === undefined) return "";
  return JSON.stringify(value);
}

/** Codex CLI: `codex exec --json` (thread.started, item.*, turn.completed / turn.failed). */
export function parseCodex(line: Record<string, unknown>, ctx: ParseContext): EngineEvent[] {
  const type = line.type;
  if (type === "thread.started" && typeof line.thread_id === "string") {
    ctx.session(line.thread_id);
    return [];
  }
  if (type === "turn.completed") {
    // The thread's totals, a resumed one's included: a turn's share is what they grew by.
    const usage = (line.usage ?? {}) as { input_tokens?: number; output_tokens?: number };
    const now = { input: usage.input_tokens ?? 0, output: usage.output_tokens ?? 0 };
    const before = { ...ctx.counted };
    Object.assign(ctx.counted, now);
    return [
      {
        type: "usage",
        input: Math.max(0, now.input - before.input),
        output: Math.max(0, now.output - before.output),
        costUsd: 0,
      },
      { type: "done" },
    ];
  }
  if (type === "turn.failed") {
    const error = line.error as { message?: string } | undefined;
    const message = error?.message || ctx.trouble || "the CLI reported an error";
    return [{ type: "error", message }];
  }
  if (type === "error") {
    // Codex says this on the way ("Reconnecting... 2/5") and goes on; what ends a turn is
    // `turn.failed`. The first is worth a line, the rest are the same news.
    const first = ctx.trouble === null;
    ctx.trouble = typeof line.message === "string" ? line.message : "the CLI reported an error";
    return first ? note(ctx.trouble, "warning") : [];
  }
  if (type !== "item.started" && type !== "item.completed" && type !== "item.updated") return [];
  const item = line.item as
    | {
        id?: string;
        type?: string;
        text?: string;
        command?: string;
        aggregated_output?: string;
        exit_code?: number;
        status?: string;
        changes?: Array<{ path?: string; kind?: string }>;
        server?: string;
        tool?: string;
        arguments?: unknown;
        result?: unknown;
        error?: { message?: string } | string;
        message?: string;
        query?: string;
      }
    | undefined;
  if (!item || typeof item.id !== "string") return [];
  const events: EngineEvent[] = [];
  const started = type === "item.started";
  const completed = type === "item.completed";
  switch (item.type) {
    case "agent_message":
      if (completed && typeof item.text === "string" && item.text) {
        events.push({ type: "text", delta: item.text });
      }
      break;
    case "command_execution":
      if (!ctx.tools.has(item.id)) {
        ctx.tools.set(item.id, { name: "shell" });
        events.push({
          type: "tool_call",
          id: item.id,
          name: "shell",
          args: { command: item.command ?? "" },
        });
      }
      if (completed) {
        const output = (item.aggregated_output ?? "").trimEnd();
        const exit = typeof item.exit_code === "number" ? `\n(exit ${item.exit_code})` : "";
        events.push({ type: "tool_result", id: item.id, output: `${output}${exit}`.trim() });
      }
      break;
    case "file_change":
      if (completed) {
        const changes = item.changes ?? [];
        if (!ctx.tools.has(item.id)) {
          ctx.tools.set(item.id, { name: "apply_patch" });
          events.push({ type: "tool_call", id: item.id, name: "apply_patch", args: { changes } });
        }
        events.push({
          type: "tool_result",
          id: item.id,
          output: changes
            .map((c) => `${c.kind ?? "update"} ${projectRelative(ctx.cwd, c.path ?? "")}`)
            .join("\n"),
        });
      }
      break;
    case "mcp_tool_call":
      if (!ctx.tools.has(item.id)) {
        ctx.tools.set(item.id, { name: `${item.server ?? "mcp"}.${item.tool ?? "tool"}` });
        events.push({
          type: "tool_call",
          id: item.id,
          name: `${item.server ?? "mcp"}.${item.tool ?? "tool"}`,
          args: item.arguments ?? {},
        });
      }
      if (completed) {
        const failure =
          typeof item.error === "string" ? item.error : (item.error?.message ?? undefined);
        events.push({ type: "tool_result", id: item.id, output: failure ?? text(item.result) });
      }
      break;
    case "web_search":
      if (started || completed) {
        if (!ctx.tools.has(item.id)) {
          ctx.tools.set(item.id, { name: "web_search" });
          events.push({
            type: "tool_call",
            id: item.id,
            name: "web_search",
            args: { query: item.query ?? "" },
          });
        }
        if (completed) events.push({ type: "tool_result", id: item.id, output: "searched" });
      }
      break;
    // A notice, such as a model it has no data on, and not the end of anything.
    case "error":
      if (completed && item.message) events.push(...note(item.message, "warning"));
      break;
    default:
      break;
  }
  return events;
}

function claudeDiff(cwd: string, name: string, input: Record<string, unknown>): FileDiff | null {
  const filePath = typeof input.file_path === "string" ? input.file_path : null;
  if (!filePath) return null;
  const path = projectRelative(cwd, filePath);
  if (name === "Write" && typeof input.content === "string") {
    const unified = unifiedDiff(path, null, input.content);
    return { path, ...unified, status: "added" };
  }
  if (
    name === "Edit" &&
    typeof input.old_string === "string" &&
    typeof input.new_string === "string"
  ) {
    const unified = unifiedDiff(path, input.old_string, input.new_string);
    return { path, ...unified, status: "modified" };
  }
  return null;
}

/** Claude Code: `claude -p --output-format stream-json --verbose` (system, assistant, user, result). */
export function parseClaude(line: Record<string, unknown>, ctx: ParseContext): EngineEvent[] {
  if (typeof line.session_id === "string") ctx.session(line.session_id);
  const type = line.type;
  if (type === "assistant" || type === "user") {
    const message = line.message as { content?: unknown } | undefined;
    const content = Array.isArray(message?.content) ? (message?.content as unknown[]) : [];
    const events: EngineEvent[] = [];
    for (const raw of content) {
      const block = raw as {
        type?: string;
        text?: string;
        id?: string;
        name?: string;
        input?: Record<string, unknown>;
        tool_use_id?: string;
        content?: unknown;
        is_error?: boolean;
      };
      if (type === "assistant" && block.type === "text" && typeof block.text === "string") {
        if (block.text) events.push({ type: "text", delta: block.text });
      } else if (
        type === "assistant" &&
        block.type === "tool_use" &&
        typeof block.id === "string"
      ) {
        const name = block.name ?? "tool";
        const input = block.input ?? {};
        ctx.tools.set(block.id, { name });
        events.push({ type: "tool_call", id: block.id, name, args: input });
        const diff = claudeDiff(ctx.cwd, name, input);
        if (diff) {
          // The edit tools carry their change in the call; report it right away so the diff is
          // in the transcript even if the CLI's tool_result is terse.
          events.push({ type: "tool_result", id: block.id, output: "", diff: [diff] });
          ctx.tools.set(block.id, { name: `${name}:reported` });
        }
      } else if (
        type === "user" &&
        block.type === "tool_result" &&
        typeof block.tool_use_id === "string"
      ) {
        const known = ctx.tools.get(block.tool_use_id);
        if (known?.name.endsWith(":reported")) continue;
        events.push({
          type: "tool_result",
          id: block.tool_use_id,
          output: `${block.is_error ? "error: " : ""}${text(block.content)}`,
        });
      }
    }
    return events;
  }
  if (type === "result") {
    const usage = (line.usage ?? {}) as { input_tokens?: number; output_tokens?: number };
    const cost = typeof line.total_cost_usd === "number" ? line.total_cost_usd : 0;
    const events: EngineEvent[] = [
      {
        type: "usage",
        input: usage.input_tokens ?? 0,
        output: usage.output_tokens ?? 0,
        costUsd: cost,
      },
    ];
    const subtype = typeof line.subtype === "string" ? line.subtype : "success";
    if (line.is_error === true || subtype.startsWith("error")) {
      const detail = typeof line.result === "string" && line.result ? `: ${line.result}` : "";
      events.push({ type: "error", message: `${subtype}${detail}` });
    } else {
      events.push({ type: "done" });
    }
    return events;
  }
  return [];
}

/**
 * A brain's endpoint as Codex takes one: a provider of its configuration, which names the variable
 * the key is in. `OPENAI_BASE_URL` is not something it reads, and neither is a key without this.
 */
function codexEndpoint({ baseUrl, key }: Endpoint): string[] {
  const provider = [
    'name="Perch"',
    `base_url=${JSON.stringify(baseUrl)}`,
    'wire_api="responses"',
    ...(key ? ['env_key="OPENAI_API_KEY"'] : []),
  ];
  return ["-c", 'model_provider="perch"', "-c", `model_providers.perch={${provider.join(",")}}`];
}

/** The CLIs the harness knows, with their documented headless flags. */
export const CLI_HARNESS: Record<string, CliHarnessSpec> = {
  codex: {
    name: "Codex CLI",
    command: "codex",
    providers: ["openai", "custom"],
    args: ({ prompt, cwd, mode, resume, model, endpoint }) => [
      "exec",
      "--json",
      "--skip-git-repo-check",
      "-C",
      cwd,
      "--sandbox",
      mode === "plan" ? "read-only" : "workspace-write",
      ...(model ? ["--model", model] : []),
      ...(endpoint ? codexEndpoint(endpoint) : []),
      ...(resume ? ["resume", resume] : []),
      "--",
      prompt,
    ],
    parse: parseCodex,
  },
  claude: {
    name: "Claude Code",
    command: "claude",
    providers: ["anthropic"],
    args: ({ prompt, mode, resume, model }) => [
      "-p",
      "--output-format",
      "stream-json",
      "--verbose",
      "--permission-mode",
      mode === "plan" ? "plan" : "acceptEdits",
      ...(model ? ["--model", model] : []),
      ...(resume ? ["--resume", resume] : []),
      "--",
      prompt,
    ],
    parse: parseClaude,
  },
};

export type CliHarnessSessionOptions = {
  sessionId: string;
  cwd: string;
  env: Record<string, string>;
  /** Whom the CLI runs as (ADR-0171). */
  user: RunAs;
  mode: SessionMode;
  model?: string;
  endpoint?: Endpoint;
  /** What the session would have elsewhere. It is not handed over here, and the transcript says so. */
  mcpServers?: SessionMcpServer[];
  /** The CLI's own id of the conversation to go on with, when this session had one. */
  resume?: string;
  spec: CliHarnessSpec;
  emit: (event: EngineEvent) => void;
  log?: (line: string) => void;
};

/** How long a finished process gets to close its pipes before the turn stops waiting for them. */
const DRAIN_MS = 2_000;

/** What a process was when it ended. */
export type Ended = { code: number | null; signal: NodeJS.Signals | null };

type Ending = {
  on(
    event: "exit" | "close",
    handler: (code: number | null, signal: NodeJS.Signals | null) => void,
  ): unknown;
  on(event: "error", handler: (error: Error) => void): unknown;
};

/**
 * A turn is over when the process has gone **and** its output has been read to the end.
 *
 * `exit` says only the first. The last lines of a JSONL stream routinely arrive after it — on
 * Windows wide enough to lose a whole turn — and a reader that stops at `exit` emits a `done` with
 * nothing in front of it. `close` is the event that means both. The grace period is for the child
 * that left a grandchild holding the pipe: waiting forever on one of those would hang the session
 * rather than lose a line.
 */
export function finished(proc: Ending, graceMs = DRAIN_MS): Promise<Ended> {
  return new Promise<Ended>((resolve) => {
    let exited: Ended | null = null;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const settle = (answer: Ended) => {
      if (timer) clearTimeout(timer);
      timer = null;
      resolve(answer);
    };
    proc.on("close", (code, signal) => settle(exited ?? { code, signal }));
    proc.on("exit", (code, signal) => {
      exited = { code, signal };
      timer = setTimeout(() => settle(exited ?? { code, signal }), graceMs);
      timer.unref?.();
    });
    proc.on("error", () => settle({ code: null, signal: null }));
  });
}

/** One process and its stream: a turn is over when the stream said done or error, even if the process lingers. */
interface Turn {
  proc: ChildProcess;
  /** What this turn's process and all it started carry (programs.ts). */
  mark: string;
  ended: boolean;
  cancelled: boolean;
}

/** One CLI conversation: a process per turn, resumed through the CLI's own session id. */
export class CliHarnessSession {
  /**
   * The turn in flight. Every flag lives on the turn itself, so a previous process exiting late
   * (its stream already said error) can never clear the state of the turn that replaced it.
   */
  private current: Turn | null = null;
  private cliSessionId: string | null = null;
  private readonly counted = { input: 0, output: 0 };
  /** The tools this session goes without, not yet said. */
  private without: string[] = [];
  private closed = false;
  private turns = 0;
  private readonly mark = randomUUID();

  constructor(private readonly options: CliHarnessSessionOptions) {
    this.cliSessionId = options.resume ?? null;
    this.setMcpServers(options.mcpServers ?? []);
  }

  /**
   * This lane has no connections and no browser (ADR-0204): a CLI run headless has nobody to ask
   * before it uses one. What a session would have had is named once, on its next turn.
   */
  setMcpServers(servers: SessionMcpServer[]): void {
    this.without = servers.map((server) => server.name);
  }

  get busy(): boolean {
    return this.current !== null && !this.current.ended;
  }

  /** The CLI's own session id once the first turn reported it. */
  get engineSessionId(): string | null {
    return this.cliSessionId;
  }

  async runTurn(prompt: string, mode?: SessionMode): Promise<void> {
    if (this.closed) {
      this.options.emit({ type: "error", message: "the session is closed" });
      return;
    }
    if (this.busy) throw new Error("a round is already running");
    const previous = this.current;
    if (previous && previous.proc.exitCode === null) previous.proc.kill("SIGTERM");
    const { spec, cwd, emit } = this.options;
    const args = spec.args({
      prompt,
      cwd,
      mode: mode ?? this.options.mode,
      resume: this.cliSessionId,
      model: this.options.model ?? null,
      endpoint: this.options.endpoint ?? null,
    });
    const run = asUser(this.options.user, [spec.command, ...args], this.options.env, cwd);
    const [file = spec.command, ...rest] = run.argv;
    const mark = `${this.mark}.${++this.turns}.`;
    const proc = spawn(file, rest, {
      cwd,
      env: { ...run.env, ...marked(mark) },
      stdio: ["ignore", "pipe", "pipe"],
      ...AGENT_SPAWN,
    });
    const turn: Turn = { proc, mark, ended: false, cancelled: false };
    this.current = turn;
    const ctx: ParseContext = {
      cwd,
      session: (id) => {
        this.cliSessionId = id;
      },
      tools: new Map(),
      counted: this.counted,
      trouble: null,
    };
    if (this.without.length > 0) {
      const text = `${spec.name} runs on its own here, so this session has no tools from ${this.without.join(", ")}. A session on another engine has them.`;
      for (const event of note(text)) emit(event);
      this.without = [];
    }
    let buffered = "";
    const handleLine = (raw: string) => {
      const line = raw.trim();
      if (!line || turn.ended) return;
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        this.options.log?.(line);
        return;
      }
      if (!parsed || typeof parsed !== "object") return;
      for (const event of spec.parse(parsed as Record<string, unknown>, ctx)) {
        if (turn.ended) break;
        if (event.type === "done" || event.type === "error") turn.ended = true;
        emit(event);
      }
    };
    proc.stdout?.setEncoding("utf8");
    proc.stdout?.on("data", (chunk: string) => {
      buffered += chunk;
      const lines = buffered.split("\n");
      buffered = lines.pop() ?? "";
      for (const line of lines) handleLine(line);
    });
    proc.stderr?.setEncoding("utf8");
    proc.stderr?.on("data", (chunk: string) => {
      for (const line of chunk.split("\n")) if (line.trim()) this.options.log?.(line);
    });
    proc.on("error", (error) => {
      this.options.log?.(`could not start ${spec.command}: ${error.message}`);
    });
    try {
      const { code, signal } = await finished(proc);
      if (buffered.trim()) handleLine(buffered);
      if (!turn.ended) {
        turn.ended = true;
        if (turn.cancelled || code === 0) emit({ type: "done" });
        else {
          const why = ctx.trouble ? `: ${ctx.trouble}` : "";
          emit({
            type: "error",
            message: `${spec.name} exited with ${signal ?? `code ${code ?? "unknown"}`} before finishing the turn${why}`,
          });
        }
      }
    } finally {
      if (this.current === turn) this.current = null;
    }
  }

  /** No permission prompts on this lane: the CLIs apply their own approval policy. */
  answerPermission(): boolean {
    return false;
  }

  /**
   * Ends the turn in flight by ending its process; the stream then closes with `done`. A process
   * whose turn is over and which is still at it is ended too: there is no other way to stop one.
   */
  async cancel(): Promise<boolean> {
    const turn = this.current;
    if (!turn || turn.proc.exitCode !== null || turn.proc.signalCode !== null) return false;
    stop(turn);
    return true;
  }

  /** Ends the session: whatever its turns started and is still around is ended. */
  async close(now = false): Promise<void> {
    this.closed = true;
    const turn = this.current;
    if (turn) await endAgent(turn.mark, turn.proc, now);
    endPrograms(this.mark, null);
  }
}

function stop(turn: Turn): void {
  turn.cancelled = true;
  void endAgent(turn.mark, turn.proc);
}

/**
 * The ACP adapter (spec §3.3 "acp = THE contract", ADR-0013; task 1.9, ADR-0075): any registry agent
 * becomes an engine. The runner spawns the agent over stdio, speaks the Agent Client Protocol with
 * the official SDK, and maps session updates onto EngineEvents for the api: text chunks, tool calls
 * and their results (with diffs), permission requests (answered through session.permission), usage,
 * done. The agent's file reads and writes go through the client capabilities, confined to the
 * session's directory and the runner's policy.
 */
import { type ChildProcess, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { Readable, Writable } from "node:stream";
import * as acp from "@agentclientprotocol/sdk";
import type {
  EngineEvent,
  FileDiff,
  PermissionAnswer,
  ReasoningLevel,
  SessionFile,
  SessionFileKind,
  SessionMode,
} from "@perch/events";
import { type Endpoint, INSTEAD, onOwnLogin, type SessionModel } from "./brain.ts";
import { unifiedDiff } from "./diff.ts";
import { readRegularFile, writeRegularFile } from "./files.ts";
import { asUser, asUserFs, type RunAs } from "./identity.ts";
import { note } from "./note.ts";
import type { Notify } from "./notify.ts";
import { OPENCODE_ENV } from "./opencode.ts";
import { projectRelative } from "./paths.ts";
import { enforce, type RunnerPolicy } from "./policy.ts";
import {
  AGENT_SPAWN,
  endAgent,
  endPrograms,
  endToolPrograms,
  marked,
  running,
} from "./programs.ts";
import { scrubUrl } from "./projects.ts";

/** How a registry agent is launched: a binary on PATH, or an npm package through npx. */
export type AcpAgentSpec = {
  name: string;
  command?: string;
  args?: string[];
  npx?: { package: string; args?: string[] };
  env?: Record<string, string>;
  /** The providers whose brains it runs on, for one that is held to its maker's; any when absent. */
  providers?: readonly string[];
  /**
   * The variable the agent reads its model from, for one that does not offer a session config
   * option for it. An agent with neither cannot be told, and a session that names a model is
   * refused on it (ADR-0204).
   */
  modelEnv?: string;
  /**
   * What an agent is started with to be on a model it does not list: over ACP it offers its maker's
   * short list, and started on another one of a provider it speaks to it offers that one too.
   */
  startEnv?: (model: SessionModel, endpoint?: Endpoint) => Record<string, string>;
};

/**
 * The ACP registry's entries for the agents the runner image ships or can fetch (registry v1,
 * 2026-09-14). A binary on PATH wins over npx, which is what makes a session on the image start
 * without fetching anything (task 4.6); the npx pins are the fallback for a machine that has
 * nothing installed, and for the four the image ships they are the same versions as
 * `deploy/agents.json` — `apps/runner/test/agents.test.ts` holds the two in step.
 */
export const ACP_AGENTS: Record<string, AcpAgentSpec> = {
  gemini: {
    name: "Gemini CLI",
    command: "gemini",
    args: ["--acp"],
    npx: { package: "@google/gemini-cli@0.60.0", args: ["--acp"] },
    providers: ["google"],
    modelEnv: "GEMINI_MODEL",
  },
  codex: {
    name: "Codex",
    command: "codex-acp",
    npx: { package: "@agentclientprotocol/codex-acp@1.12.0" },
    providers: ["openai", "custom"],
    startEnv: ({ modelId }, endpoint): Record<string, string> =>
      endpoint ? { CODEX_CONFIG: JSON.stringify({ model: modelId }) } : {},
  },
  claude: {
    name: "Claude Agent",
    command: "claude-agent-acp",
    npx: { package: "@agentclientprotocol/claude-agent-acp@0.90.0" },
    providers: ["anthropic"],
    startEnv: (model, endpoint): Record<string, string> =>
      model.provider === "anthropic" || onOwnLogin(model, endpoint)
        ? { ANTHROPIC_MODEL: model.modelId }
        : {},
  },
  goose: { name: "goose", command: "goose", args: ["acp"] },
  opencode: { name: "OpenCode", command: "opencode", args: ["acp"], env: OPENCODE_ENV },
  qwen: {
    name: "Qwen Code",
    command: "qwen",
    args: ["--acp", "--experimental-skills"],
    npx: { package: "@qwen-code/qwen-code@0.23.3", args: ["--acp", "--experimental-skills"] },
  },
  cline: {
    name: "Cline",
    command: "cline",
    args: ["--acp"],
    npx: { package: "cline@3.0.61", args: ["--acp"] },
  },
};

/** Agents from PERCH_ACP_AGENTS (a JSON object of id → spec) on top of the built-in table. */
export function agentTable(env: NodeJS.ProcessEnv = process.env): Record<string, AcpAgentSpec> {
  const table = { ...ACP_AGENTS };
  const raw = env.PERCH_ACP_AGENTS;
  if (!raw) return table;
  try {
    const parsed = JSON.parse(raw) as Record<string, AcpAgentSpec>;
    for (const [id, spec] of Object.entries(parsed)) {
      if (spec && typeof spec === "object" && typeof spec.name === "string") table[id] = spec;
    }
  } catch {
    // a malformed PERCH_ACP_AGENTS is ignored; the built-in table stands
  }
  return table;
}

export type AgentLaunch = { file: string; args: string[] };

/** How to start the agent on this machine, or null when nothing here can. */
export function resolveAgentLaunch(spec: AcpAgentSpec): AgentLaunch | null {
  if (spec.command) {
    if (isAbsolute(spec.command) && existsSync(spec.command)) {
      return { file: spec.command, args: spec.args ?? [] };
    }
    const found = Bun.which(spec.command);
    if (found) return { file: found, args: spec.args ?? [] };
  }
  if (spec.npx) {
    const npx = Bun.which("npx");
    if (npx) return { file: npx, args: ["-y", spec.npx.package, ...(spec.npx.args ?? [])] };
  }
  return null;
}

/** Agents whose binary is on PATH right now (the runner reports them in its capabilities). */
export function installedAgents(table: Record<string, AcpAgentSpec> = ACP_AGENTS): string[] {
  return Object.entries(table)
    .filter(
      ([, spec]) =>
        spec.command &&
        (isAbsolute(spec.command) ? existsSync(spec.command) : Bun.which(spec.command)),
    )
    .map(([id]) => id);
}

/**
 * Perch's plan/build onto the agent's own modes: an id or name that says "plan", or "read-only" as
 * Codex calls it, else the rest.
 */
export function pickMode(
  wanted: SessionMode,
  available: Array<{ id: string; name: string }>,
): string | null {
  const isPlan = (m: { id: string; name: string }) => /plan|read.?only/i.test(`${m.id} ${m.name}`);
  const plan = available.find(isPlan);
  if (wanted === "plan") return plan?.id ?? null;
  const build =
    available.find((m) => /^(build|code|act|agent|default|auto|normal|edit)$/i.test(m.id)) ??
    available.find((m) => !isPlan(m));
  return build?.id ?? null;
}

/**
 * Perch's reasoning level onto an agent's own session config (task 2.18, ADR-0111).
 *
 * ACP 1.4 gives a select option the category `thought_level` for exactly this, so that is what is
 * looked for first; an agent that names the option something recognisable is taken second. The
 * level is then matched to one of the option's own values by id or name, and failing that by
 * position — first is least, last is most — because "low" and "minimal" are the same intent under
 * two names, and refusing to map them would make the control do nothing on most agents.
 */
export function pickThoughtOption(
  options: readonly acp.SessionConfigOption[] | null | undefined,
): (acp.SessionConfigOption & { type: "select" }) | null {
  const selects = (options ?? []).filter(
    (one): one is acp.SessionConfigOption & { type: "select" } => one.type === "select",
  );
  return (
    selects.find((one) => one.category === "thought_level") ??
    selects.find((one) => /reason|effort|think|thought/i.test(`${one.id} ${one.name}`)) ??
    null
  );
}

const THOUGHT_WORDS: Record<Exclude<ReasoningLevel, "auto">, RegExp> = {
  low: /^(low|minimal|none|off|fast|quick|lite)$/i,
  medium: /^(medium|default|balanced|normal|standard|auto)$/i,
  high: /^(high|max|maximum|deep|thorough|extended|hard)$/i,
};

/** What a select option offers, its groups opened up. */
function choicesOf(
  option: acp.SessionConfigOption & { type: "select" },
): Array<{ value: string; name: string }> {
  return option.options.flatMap((entry) =>
    ("options" in entry ? entry.options : [entry]).map(({ value, name }) => ({ value, name })),
  );
}

/**
 * A session's model onto an agent's own session config (ADR-0204): ACP gives a select option the
 * category `model` for it. Agents name the same model three ways, by its id (`gpt-5.1-codex`), by
 * its provider and its id (`openai/gpt-5.1-codex`) and by a name of their own (`sonnet`). The first
 * two are looked up; for the third the id is asked for as it is, because the agent is the one that
 * knows which of its names an id belongs to, and says so when it is none of them.
 */
export function pickModel(
  model: SessionModel,
  options: readonly acp.SessionConfigOption[] | null | undefined,
): { option: acp.SessionConfigOption & { type: "select" }; value: string } | null {
  const option = (options ?? []).find(
    (one): one is acp.SessionConfigOption & { type: "select" } =>
      one.type === "select" && one.category === "model",
  );
  if (!option) return null;
  const names = [model.modelId, `${model.provider}/${model.modelId}`];
  const choices = choicesOf(option);
  const found =
    choices.find((one) => names.includes(one.value)) ??
    choices.find((one) => names.includes(one.name));
  return { option, value: found?.value ?? model.modelId };
}

export function pickThoughtValue(
  level: ReasoningLevel,
  option: acp.SessionConfigOption & { type: "select" },
): string | null {
  if (level === "auto") return null;
  const flat = choicesOf(option);
  if (flat.length === 0) return null;
  const word = THOUGHT_WORDS[level];
  const named = flat.find((one) => word.test(one.value) || word.test(one.name));
  if (named) return named.value;
  // By position, so an agent with its own vocabulary still gets least, middle, most.
  const at = level === "low" ? 0 : level === "high" ? flat.length - 1 : (flat.length - 1) >> 1;
  return flat[at]?.value ?? null;
}

const MAX_OUTPUT = 64 * 1024;

function textOf(content: acp.ToolCallContent[] | null | undefined): string {
  if (!content) return "";
  const parts: string[] = [];
  for (const entry of content) {
    if (entry.type === "content" && entry.content.type === "text") parts.push(entry.content.text);
  }
  return parts.join("\n");
}

function diffsOf(
  content: acp.ToolCallContent[] | null | undefined,
  cwd: string,
): FileDiff[] | undefined {
  if (!content) return undefined;
  const diffs: FileDiff[] = [];
  for (const entry of content) {
    if (entry.type !== "diff") continue;
    const path = projectRelative(cwd, entry.path);
    const unified = unifiedDiff(path, entry.oldText, entry.newText);
    diffs.push({
      path,
      patch: unified.patch,
      additions: unified.additions,
      deletions: unified.deletions,
      status: entry.oldText == null ? "added" : "modified",
    });
  }
  return diffs.length > 0 ? diffs : undefined;
}

function clip(text: string): string {
  return text.length > MAX_OUTPUT ? `${text.slice(0, MAX_OUTPUT)}\n… (truncated)` : text;
}

/** An error's message, with the details the SDK tucks into a JSON-RPC error's data. */
export function describeError(error: unknown): string {
  if (error instanceof acp.RequestError) {
    const details = (error.data as { details?: unknown } | null)?.details;
    return typeof details === "string" && details ? `${error.message}: ${details}` : error.message;
  }
  return error instanceof Error ? error.message : String(error);
}

/** A refusal the agent can read: the client's reason travels in the error's message and data. */
function refuse(message: string): never {
  throw acp.RequestError.invalidParams({ details: message }, message);
}

/** `fn`, with what it throws answered to the agent as a refusal it can read. */
function orRefuse<T>(fn: () => T): T {
  try {
    return fn();
  } catch (error) {
    return refuse(error instanceof Error ? error.message : String(error));
  }
}

/** The largest file an agent is handed whole: past this it is a dump, and has other ways in. */
const MAX_AGENT_READ_BYTES = 32 * 1024 * 1024;

/** Answers `allow` / `always` / `deny` with the agent's closest option; cancelled when the round was. */
export function selectPermissionOption(
  options: acp.PermissionOption[],
  answer: PermissionAnswer | "cancelled",
): acp.RequestPermissionResponse {
  if (answer === "cancelled") return { outcome: { outcome: "cancelled" } };
  const preference: acp.PermissionOptionKind[] =
    answer === "allow"
      ? ["allow_once", "allow_always"]
      : answer === "always"
        ? ["allow_always", "allow_once"]
        : ["reject_once", "reject_always"];
  for (const kind of preference) {
    const option = options.find((o) => o.kind === kind);
    if (option) return { outcome: { outcome: "selected", optionId: option.optionId } };
  }
  // Nothing of the kind asked for. A denial is then a cancellation: the agent's first option could
  // well be "allow", and a person who said no must never be read as having said yes.
  const first = options[0];
  if (!first || answer === "deny") return { outcome: { outcome: "cancelled" } };
  return { outcome: { outcome: "selected", optionId: first.optionId } };
}

export type AcpSessionOptions = {
  /** Perch's session id; also what the api uses in session.* calls. */
  sessionId: string;
  projectId: string;
  /** The session's directory: the project, or one of its worktrees. */
  cwd: string;
  launch: AgentLaunch;
  env: Record<string, string>;
  /** Whom the agent runs as, and whose filesystem credentials its file requests use (ADR-0171). */
  user: RunAs;
  mode: SessionMode;
  policy: RunnerPolicy;
  /** What the agent is called, in what a person reads about it. */
  agent: string;
  /** The model the session is on; absent leaves the agent on its own choice. */
  model?: SessionModel;
  /** The brain's endpoint, for an agent that takes one over ACP and not from its environment. */
  endpoint?: Endpoint;
  mcpServers?: acp.McpServer[];
  /** The agent's own id of the conversation to go on with, when this session had one. */
  resume?: string;
  /** How long the agent has to start and open a session (default three minutes). */
  startMs?: number;
  emit: (event: EngineEvent) => void;
  notify?: Notify;
  /** stderr of the agent, one line at a time (logging). */
  onStderr?: (line: string) => void;
};

type PendingPermission = { id: string; resolve: (answer: PermissionAnswer | "cancelled") => void };

type Deferred<T> = { promise: Promise<T>; resolve: (value: T) => void; reject: (e: Error) => void };
function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (e: Error) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const LAST_WORDS = 5;
const LAST_WORDS_CHARS = 600;
const SECRET_NAME = /KEY|TOKEN|SECRET|PASS|AUTH|CREDENTIAL/i;

/** The end of what an agent wrote on stderr, fit to show: no credential it was handed, bounded. */
export function lastWordsOf(lines: string[], env: Record<string, string>): string {
  let text = lines
    .map((line) => line.trimEnd())
    .filter(Boolean)
    .slice(-LAST_WORDS)
    .join("\n");
  // Longest first, so a value that contains another is taken out whole.
  const secrets = Object.entries(env)
    .filter(([name, value]) => SECRET_NAME.test(name) && value.length >= 6)
    .sort(([, a], [, b]) => b.length - a.length);
  for (const [name, value] of secrets) text = text.split(value).join(`[redacted: ${name}]`);
  return scrubUrl(text).slice(-LAST_WORDS_CHARS);
}

/**
 * The brain's endpoint and key, for an agent that says it takes them (ACP's `providers/set`): Codex
 * reads neither from its environment, and signing it in with a key would write that into the
 * person's own home. This stays in the agent's memory.
 */
async function setEndpoint(ctx: acp.ClientContext, endpoint: Endpoint): Promise<void> {
  const { providers } = await ctx.request(acp.methods.agent.providers.list, {});
  const one = providers.find((provider) => provider.supported.includes("openai"));
  if (!one) return;
  await ctx.request(acp.methods.agent.providers.set, {
    providerId: one.providerId,
    apiType: "openai",
    baseUrl: endpoint.baseUrl,
    headers: endpoint.key ? { Authorization: `Bearer ${endpoint.key}` } : {},
  });
}

/** The model a session names is not one this agent will run on: nothing the agent's stderr explains. */
class ModelRefused extends Error {}

const LISTED_MODELS = 12;

/** An agent that has to be fetched first takes a minute or two. */
const START_MS = 180_000;

/**
 * The conversation this session had, taken up again: `session/resume`, or `session/load`, which plays
 * it once more as updates before it answers, and nobody listens for those yet. Null when the agent
 * can do neither, or no longer has it, and then it is a new one.
 */
async function reopen(
  ctx: acp.ClientContext,
  request: acp.NewSessionRequest,
  sessionId: string | undefined,
  can: acp.AgentCapabilities | undefined,
): Promise<acp.ActiveSession | null> {
  if (!sessionId) return null;
  const { resume } = can?.sessionCapabilities ?? {};
  if (!resume && !can?.loadSession) return null;
  const params = { ...request, mcpServers: request.mcpServers ?? [], sessionId };
  try {
    const answer = resume
      ? await ctx.request(acp.methods.agent.session.resume, params)
      : await ctx.request(acp.methods.agent.session.load, params);
    // The SDK reads a session's updates through what its builder makes, and that only opens new ones.
    const attaching = ctx as unknown as {
      attachSession(response: acp.NewSessionResponse): acp.ActiveSession;
    };
    return attaching.attachSession({ ...answer, sessionId });
  } catch {
    return null;
  }
}

/** One agent process speaking ACP for one Perch session. */
export class AcpSession {
  readonly agentSessionId: string;
  readonly modes: { current: string; available: Array<{ id: string; name: string }> } | null;
  private currentMode: string | null;
  /** The reasoning value already set on the agent, so a repeat turn does not ask again. */
  private currentThought: string | null = null;
  private pending: PendingPermission | null = null;
  /** Permissions are numbered per agent, and a session can have had several: this tells them apart. */
  private readonly permissionsOf = randomUUID().slice(0, 8);
  /** What was running as the round began. */
  private beforeRound: ReadonlySet<number> = new Set();
  /** What was running as its first tool was heard of, once there has been one. */
  private beforeTools: ReadonlySet<number> | null = null;
  /** The permission being asked and those behind it: a person sees one at a time. */
  private asking: Promise<unknown> = Promise.resolve();
  private permissionCounter = 0;
  private turning = false;
  /** The round was asked to stop: what is still in line to be asked is not. */
  private cancelling = false;
  private closed = false;
  /** The agent's session config as it last said it was: a model brings its own thinking levels. */
  private configOptions: acp.SessionConfigOption[];
  /** The servers it was last told of, and the ones it is to be told of before the next prompt. */
  private servers: acp.McpServer[];
  private nextServers: acp.McpServer[] | null = null;
  /** What the session has cost so far, as the agent counts it, and what of that has been reported. */
  private cost = 0;
  private reportedCost = 0;
  private readonly tools = new Map<string, { title: string; input: unknown; reported: boolean }>();
  private readonly closedSignal: Deferred<void>;

  private constructor(
    private readonly options: AcpSessionOptions,
    private readonly proc: ChildProcess,
    private readonly ctx: acp.ClientContext,
    private readonly active: acp.ActiveSession,
    /** Whether the agent can be told of other servers without losing the conversation. */
    private readonly resumes: boolean,
    /** Whether it has what was said in this session before. */
    readonly resumed: boolean,
    /** Which attachments it takes. */
    readonly takes: SessionFileKind[],
    private readonly mark: string,
    closedSignal: Deferred<void>,
  ) {
    this.agentSessionId = active.sessionId;
    const modes = active.modes;
    this.modes = modes
      ? {
          current: modes.currentModeId,
          available: modes.availableModes.map((m) => ({ id: m.id, name: m.name })),
        }
      : null;
    this.currentMode = modes?.currentModeId ?? null;
    this.configOptions = active.newSessionResponse.configOptions ?? [];
    this.servers = options.mcpServers ?? [];
    this.closedSignal = closedSignal;
  }

  /** Spawns the agent, initializes, opens the session; rejects when any of that fails. */
  static async open(options: AcpSessionOptions): Promise<AcpSession> {
    const launch = asUser(
      options.user,
      [options.launch.file, ...options.launch.args],
      options.env,
      options.cwd,
    );
    const [file = options.launch.file, ...args] = launch.argv;
    const mark = randomUUID();
    const proc = spawn(file, args, {
      cwd: options.cwd,
      env: { ...launch.env, ...marked(mark) },
      stdio: ["pipe", "pipe", "pipe"],
      ...AGENT_SPAWN,
    });
    proc.stderr?.setEncoding("utf8");
    let stderrCarry = "";
    // An agent that will not start says why on stderr, and that is the part a person can act on.
    const lastWords: string[] = [];
    const drained = deferred<void>();
    proc.on("close", () => drained.resolve());
    proc.stderr?.on("data", (chunk: string) => {
      stderrCarry += chunk;
      const lines = stderrCarry.split("\n");
      stderrCarry = lines.pop() ?? "";
      for (const line of lines) {
        if (!line.trim()) continue;
        options.onStderr?.(line);
        if (session) continue;
        lastWords.push(line.trimEnd());
        if (lastWords.length > LAST_WORDS) lastWords.shift();
      }
    });
    const ready = deferred<AcpSession>();
    const closedSignal = deferred<void>();
    let session: AcpSession | null = null;
    const exited = deferred<void>();
    proc.on("error", (error) => {
      ready.reject(new Error(`could not start ${options.launch.file}: ${error.message}`));
      exited.resolve();
    });
    proc.on("exit", (code, signal) => {
      exited.resolve();
      ready.reject(
        new Error(`the agent exited before the session opened (${signal ?? `code ${code}`})`),
      );
      session?.onExit(code, signal);
    });
    if (!proc.stdin || !proc.stdout) throw new Error("agent stdio unavailable");
    const stream = acp.ndJsonStream(
      Writable.toWeb(proc.stdin) as WritableStream<Uint8Array>,
      Readable.toWeb(proc.stdout) as ReadableStream<Uint8Array>,
    );
    const run = acp
      .client({ name: "perch-runner" })
      .onRequest(acp.methods.client.session.requestPermission, (rc) => {
        if (!session) return { outcome: { outcome: "cancelled" as const } };
        return session.onPermission(rc.params);
      })
      .onRequest(acp.methods.client.fs.readTextFile, (rc) => {
        if (!session) throw new Error("no session");
        return session.readTextFile(rc.params);
      })
      .onRequest(acp.methods.client.fs.writeTextFile, (rc) => {
        if (!session) throw new Error("no session");
        return session.writeTextFile(rc.params);
      })
      .connectWith(stream, async (ctx) => {
        const { agentCapabilities } = await ctx.request(acp.methods.agent.initialize, {
          protocolVersion: acp.PROTOCOL_VERSION,
          clientCapabilities: { fs: { readTextFile: true, writeTextFile: true }, terminal: false },
        });
        if (options.endpoint && agentCapabilities?.providers) {
          await setEndpoint(ctx, options.endpoint);
        }
        const request: acp.NewSessionRequest = {
          cwd: options.cwd,
          mcpServers: options.mcpServers ?? [],
        };
        const again = await reopen(ctx, request, options.resume, agentCapabilities);
        const active = again ?? (await ctx.buildSession(request).start());
        session = new AcpSession(
          options,
          proc,
          ctx,
          active,
          Boolean(agentCapabilities?.sessionCapabilities?.resume),
          again !== null,
          agentCapabilities?.promptCapabilities?.image ? ["text", "image"] : ["text"],
          mark,
          closedSignal,
        );
        await session.ensureModel().catch((error: unknown) => {
          ready.reject(error as Error);
          throw error;
        });
        await session.ensureMode(options.mode).catch(() => {});
        ready.resolve(session);
        await closedSignal.promise;
        active.dispose();
      });
    run.catch((error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      ready.reject(new Error(`the agent did not open a session: ${message}`));
      session?.onConnectionLost(message);
    });
    const startMs = options.startMs ?? START_MS;
    const late = setTimeout(() => {
      ready.reject(new Error(`the agent did not start within ${Math.round(startMs / 1000)} s`));
    }, startMs);
    try {
      return await ready.promise;
    } catch (error) {
      closedSignal.resolve();
      endPrograms(mark, proc);
      if (error instanceof ModelRefused) throw error;
      // The exit can arrive ahead of the last of stderr; a grandchild holding it open is not waited for.
      await Promise.race([drained.promise, new Promise((done) => setTimeout(done, 500))]);
      const said = lastWordsOf([...lastWords, stderrCarry], options.env);
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(said ? `${message}. It said:\n${said}` : message);
    } finally {
      clearTimeout(late);
    }
  }

  get busy(): boolean {
    return this.turning;
  }

  /** The agent has gone, and no turn can reach it. */
  get dead(): boolean {
    return this.closed;
  }

  get pendingPermission(): string | null {
    return this.pending?.id ?? null;
  }

  private onExit(code: number | null, signal: string | null): void {
    if (this.closed) return;
    this.onConnectionLost(`the agent exited (${signal ?? `code ${code}`})`);
  }

  private onConnectionLost(message: string): void {
    if (this.closed) return;
    this.closed = true;
    this.closedSignal.resolve();
    // Nobody is left to look after what it had running.
    endPrograms(this.mark, this.proc);
    if (this.pending) {
      this.pending.resolve("cancelled");
      this.pending = null;
    }
    if (this.turning) {
      this.turning = false;
      this.options.emit({ type: "error", message });
    }
  }

  /** Perch's plan/build onto the agent's modes; a no-op for agents without modes. */
  async ensureMode(mode: SessionMode): Promise<void> {
    if (!this.modes) return;
    const target = pickMode(mode, this.modes.available);
    if (!target || target === this.currentMode) return;
    await this.ctx.request(acp.methods.agent.session.setMode, {
      sessionId: this.agentSessionId,
      modeId: target,
    });
    this.currentMode = target;
  }

  /**
   * The session's model onto the agent, or a refusal: an agent that cannot be put on it would run
   * its own, at its own price, under the name of the one that was asked for (ADR-0204).
   */
  private async ensureModel(): Promise<void> {
    const { model, agent } = this.options;
    if (!model) return;
    const picked = pickModel(model, this.configOptions);
    if (!picked) {
      throw new ModelRefused(
        `${agent} does not let its model be chosen, so this session cannot be put on ${model.modelId}. ${INSTEAD}`,
      );
    }
    const { option, value } = picked;
    if (option.currentValue === value) return;
    try {
      const answer = await this.ctx.request(acp.methods.agent.session.setConfigOption, {
        sessionId: this.agentSessionId,
        configId: option.id,
        value,
      });
      this.configOptions = answer.configOptions ?? this.configOptions;
    } catch {
      const has = choicesOf(option).map((one) => one.value);
      const more = has.length > LISTED_MODELS ? `, and ${has.length - LISTED_MODELS} more` : "";
      throw new ModelRefused(
        `${agent} does not offer ${model.modelId}. It has ${has.slice(0, LISTED_MODELS).join(", ")}${more}. ${INSTEAD}`,
      );
    }
  }

  /** The servers from the next round on (ADR-0139): told to the agent before it is prompted. */
  setMcpServers(servers: acp.McpServer[]): void {
    this.nextServers = servers;
  }

  /**
   * ACP hands servers over when a session is opened, and again when one is resumed: the agent keeps
   * the conversation and starts over with the new list. One that cannot resume goes on with what it
   * was opened with, and the transcript says so.
   */
  private async ensureServers(): Promise<void> {
    const servers = this.nextServers;
    if (!servers) return;
    this.nextServers = null;
    // Two connections to one provider have its name: the address says which it is.
    const which = (server: acp.McpServer) =>
      "url" in server ? `${server.name} ${server.url}` : server.name;
    const had = new Set(this.servers.map(which));
    const added = servers.filter((server) => !had.has(which(server))).map((server) => server.name);
    const { agent, cwd } = this.options;
    try {
      if (!this.resumes) throw new Error(`${agent} takes its tools when a session is opened`);
      const answer = await this.ctx.request(acp.methods.agent.session.resume, {
        sessionId: this.agentSessionId,
        cwd,
        mcpServers: servers,
      });
      this.servers = servers;
      this.configOptions = answer.configOptions ?? this.configOptions;
      this.currentMode = answer.modes?.currentModeId ?? this.currentMode;
      this.currentThought = null;
    } catch (error) {
      if (added.length === 0) return;
      const text = `This session goes on without ${added.join(", ")}: ${describeError(error)}. A new session has them.`;
      for (const event of note(text)) this.options.emit(event);
      return;
    }
    await this.ensureModel();
  }

  /**
   * Perch's reasoning level onto the agent's own session config. A no-op for `auto`, and for an
   * agent that advertises nothing to set — the level is still what Perch recorded, and the docs
   * say which agents can act on it.
   */
  async ensureReasoning(level: ReasoningLevel): Promise<void> {
    if (level === "auto") return;
    const option = pickThoughtOption(this.configOptions);
    if (!option) return;
    const value = pickThoughtValue(level, option);
    if (!value || value === this.currentThought) return;
    const answer = await this.ctx.request(acp.methods.agent.session.setConfigOption, {
      sessionId: this.agentSessionId,
      configId: option.id,
      value,
    });
    this.configOptions = answer.configOptions ?? this.configOptions;
    this.currentThought = value;
  }

  /** One round: the prompt, its updates as EngineEvents, and done or error at the end. */
  async runTurn(
    text: string,
    mode?: SessionMode,
    reasoning?: ReasoningLevel,
    images: readonly SessionFile[] = [],
  ): Promise<void> {
    if (this.closed) {
      this.options.emit({ type: "error", message: "the agent is gone" });
      return;
    }
    if (this.turning) throw new Error("a round is already running");
    this.turning = true;
    this.cancelling = false;
    this.beforeTools = null;
    try {
      await this.ensureServers();
      if (mode) await this.ensureMode(mode);
      // An agent that refuses the option still answers the turn; the level is a preference.
      if (reasoning) await this.ensureReasoning(reasoning).catch(() => {});
      // An agent that has not been asked yet takes no notice of being told to stop.
      if (this.isCancelled()) {
        this.options.emit({ type: "done" });
        return;
      }
      let failure: string | null = null;
      const blocks: acp.ContentBlock[] = [
        { type: "text", text },
        ...images.map((one) => ({ type: "image" as const, data: one.data, mimeType: one.mime })),
      ];
      this.beforeRound = running(this.mark);
      const prompt = this.active.prompt(blocks).catch((error: unknown) => {
        failure = describeError(error);
        return null;
      });
      try {
        for (;;) {
          const message = await Promise.race([this.active.nextUpdate(), prompt.then(() => null)]);
          if (message === null) {
            // the prompt settled: a rejection (an update never comes), or a stop already queued
            if (failure !== null) {
              this.options.emit({ type: "error", message: failure });
              return;
            }
            continue;
          }
          if (message.kind === "stop") {
            this.onStop(message.response);
            return;
          }
          this.onUpdate(message.update);
        }
      } catch (error) {
        // the update queue rejected (the agent answered the prompt with an error, or went away)
        this.options.emit({ type: "error", message: failure ?? describeError(error) });
      }
    } finally {
      this.turning = false;
      if (this.pending) {
        this.pending.resolve("cancelled");
        this.pending = null;
      }
      // Stopped: what its tools left running in the background was for a round nobody wants.
      if (this.cancelling && this.beforeTools) {
        endToolPrograms(this.mark, { round: this.beforeRound, tools: this.beforeTools });
      }
    }
  }

  private isCancelled(): boolean {
    return this.cancelling;
  }

  private onStop(response: acp.PromptResponse): void {
    // The tokens in the answer to a prompt are that prompt's, though the type's own comments say
    // both: Claude's agent starts its count over with each, and Codex' gives the last one. What a
    // session cost is a running total, and the round's share is what it grew by.
    const usage = response.usage;
    const costUsd = this.cost - this.reportedCost;
    this.reportedCost = this.cost;
    if (usage || costUsd > 0) {
      this.options.emit({
        type: "usage",
        input: usage?.inputTokens ?? 0,
        output: usage?.outputTokens ?? 0,
        costUsd,
      });
    }
    if (response.stopReason === "refusal") {
      this.options.emit({ type: "error", message: "the agent refused the request" });
      return;
    }
    this.options.emit({ type: "done" });
  }

  private onUpdate(update: acp.SessionUpdate): void {
    switch (update.sessionUpdate) {
      case "agent_message_chunk":
        if (update.content.type === "text") {
          this.options.emit({ type: "text", delta: update.content.text });
        }
        return;
      case "tool_call": {
        this.beforeTools ??= running(this.mark);
        this.tools.set(update.toolCallId, {
          title: update.title,
          input: update.rawInput,
          reported: false,
        });
        this.options.emit({
          type: "tool_call",
          id: update.toolCallId,
          name: update.title,
          args: update.rawInput ?? (update.locations ? { locations: update.locations } : {}),
        });
        if (update.status === "completed" || update.status === "failed") {
          this.reportResult(update.toolCallId, update.status, update.content, update.rawOutput);
        }
        return;
      }
      case "tool_call_update": {
        const known = this.tools.get(update.toolCallId);
        if (known && update.title) known.title = update.title;
        if (known && update.rawInput !== undefined) known.input = update.rawInput;
        if (update.status === "completed" || update.status === "failed") {
          this.reportResult(update.toolCallId, update.status, update.content, update.rawOutput);
        }
        return;
      }
      case "current_mode_update":
        this.currentMode = update.currentModeId;
        return;
      case "usage_update":
        if (update.cost && update.cost.currency.toUpperCase() === "USD") {
          // A total that went down was started over, by an agent that started over itself.
          if (update.cost.amount < this.reportedCost) this.reportedCost = 0;
          this.cost = update.cost.amount;
        }
        return;
      default:
        return;
    }
  }

  private reportResult(
    toolCallId: string,
    status: "completed" | "failed",
    content: acp.ToolCallContent[] | null | undefined,
    rawOutput: unknown,
  ): void {
    const known = this.tools.get(toolCallId);
    if (known?.reported) return;
    if (known) known.reported = true;
    let output = textOf(content);
    if (!output && rawOutput !== undefined && rawOutput !== null) {
      output = typeof rawOutput === "string" ? rawOutput : JSON.stringify(rawOutput);
    }
    if (!output) output = status;
    const diff = diffsOf(content, this.options.cwd);
    this.options.emit({
      type: "tool_result",
      id: toolCallId,
      output: clip(output),
      ...(diff ? { diff } : {}),
    });
  }

  /**
   * An agent running tools in parallel asks for several permissions at once, and the api (like the
   * person) holds one at a time: each waits its turn, so none is left unanswered.
   */
  private onPermission(
    params: acp.RequestPermissionRequest,
  ): Promise<acp.RequestPermissionResponse> {
    const answer = this.asking.then(() => this.askPermission(params));
    this.asking = answer.catch(() => undefined);
    return answer;
  }

  private async askPermission(
    params: acp.RequestPermissionRequest,
  ): Promise<acp.RequestPermissionResponse> {
    // The tool_call notification before this request is still in the update queue: let the
    // round's loop emit it first so the transcript keeps the agent's order.
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    if (!this.turning || this.cancelling || this.closed) {
      return { outcome: { outcome: "cancelled" } };
    }
    const id = `p${++this.permissionCounter}-${this.permissionsOf}`;
    const call = params.toolCall;
    const known = call.toolCallId ? this.tools.get(call.toolCallId) : undefined;
    this.options.emit({
      type: "permission",
      id,
      tool: call.title ?? known?.title ?? call.kind ?? call.toolCallId,
      // An agent may say what it is about to do when it announces the call, and not again here.
      args: call.rawInput ?? known?.input ?? { toolCallId: call.toolCallId },
    });
    return new Promise((resolve) => {
      this.pending = {
        id,
        resolve: (answer) => resolve(selectPermissionOption(params.options, answer)),
      };
    });
  }

  /** The person's answer to the permission the agent is waiting on. */
  answerPermission(permissionId: string, answer: PermissionAnswer): boolean {
    if (!this.pending || this.pending.id !== permissionId) return false;
    const pending = this.pending;
    this.pending = null;
    pending.resolve(answer);
    return true;
  }

  /** Asks the agent to stop the round; a waiting permission counts as cancelled. */
  async cancel(): Promise<boolean> {
    if (!this.turning || this.closed) return false;
    this.cancelling = true;
    if (this.pending) {
      const pending = this.pending;
      this.pending = null;
      pending.resolve("cancelled");
    }
    await this.ctx.notify(acp.methods.agent.session.cancel, { sessionId: this.agentSessionId });
    return true;
  }

  /** Ends the agent and everything it started, also when it had gone by itself. */
  async close(now = false): Promise<void> {
    this.closed = true;
    this.closedSignal.resolve();
    if (this.pending) {
      this.pending.resolve("cancelled");
      this.pending = null;
    }
    await endAgent(this.mark, this.proc, now);
  }

  /** An absolute path the agent named, kept inside the session's directory. */
  private inside(path: string): { absolute: string; rel: string } {
    const absolute = resolve(this.options.cwd, path);
    const rel = relative(this.options.cwd, absolute);
    if (rel === "" || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
      refuse(`path is outside the session's directory: ${path}`);
    }
    return { absolute, rel: rel.split(sep).join("/") };
  }

  private readTextFile(params: acp.ReadTextFileRequest): acp.ReadTextFileResponse {
    const { absolute, rel } = this.inside(params.path);
    try {
      enforce(this.options.policy, { kind: "fs.read", project: this.options.projectId, path: rel });
    } catch (error) {
      refuse(error instanceof Error ? error.message : String(error));
    }
    // Read as the member the agent works for: a link in the tree to someone else's home, or to
    // the runner's own /proc, is theirs to be refused (ADR-0171).
    const content = asUserFs(this.options.user, () => {
      if (!existsSync(absolute)) refuse(`no such file: ${rel}`);
      const file = orRefuse(() =>
        readRegularFile(absolute, { maxBytes: MAX_AGENT_READ_BYTES, name: rel }),
      );
      if (file.size > MAX_AGENT_READ_BYTES) refuse(`${rel} is too large to read this way`);
      return file.bytes.toString("utf8");
    });
    if (params.line == null && params.limit == null) return { content };
    const lines = content.split("\n");
    const start = Math.max(0, (params.line ?? 1) - 1);
    const end = params.limit == null ? lines.length : start + params.limit;
    return { content: lines.slice(start, end).join("\n") };
  }

  private writeTextFile(params: acp.WriteTextFileRequest): acp.WriteTextFileResponse {
    const { absolute, rel } = this.inside(params.path);
    try {
      enforce(this.options.policy, {
        kind: "fs.write",
        project: this.options.projectId,
        path: rel,
      });
    } catch (error) {
      refuse(error instanceof Error ? error.message : String(error));
    }
    const existed = asUserFs(this.options.user, () => {
      const there = existsSync(absolute) && statSync(absolute).isFile();
      if (!existsSync(dirname(absolute))) refuse(`directory does not exist: ${dirname(rel)}`);
      orRefuse(() => writeRegularFile(absolute, Buffer.from(params.content, "utf8"), rel));
      return there;
    });
    this.options.notify?.({
      method: "fs.changed",
      params: {
        project: this.options.projectId,
        paths: [rel],
        kind: existed ? "change" : "create",
      },
    });
    return {};
  }
}

/**
 * The OpenCode adapter (spec §3.3 "opencode = OpenCode's extras beyond ACP"; task 1.10, ADR-0076,
 * ADR-0204): one `opencode serve` per project directory, driven through the official SDK; a Perch
 * session is an OpenCode session on it. Prompts run as the `build` or `plan` agent; the server's SSE
 * stream is mapped onto EngineEvents (text deltas, tool calls and results with their diffs,
 * permission requests answered through session.permission, usage, done). The adapter is the only
 * code touching OpenCode's API; the events are the pinned server's, whose types are the SDK's `v2`.
 */
import { type ChildProcess, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { isAbsolute, join, sep } from "node:path";
import { createOpencodeClient, type OpencodeClient } from "@opencode-ai/sdk/client";
import { createOpencodeClient as createClientV2 } from "@opencode-ai/sdk/v2/client";
import type {
  AssistantMessage,
  Event,
  EventPermissionAsked,
  Part,
  SnapshotFileDiff,
} from "@opencode-ai/sdk/v2/types";
import type {
  EngineEvent,
  FileDiff,
  PermissionAnswer,
  SessionFile,
  SessionMcpServer,
  SessionMode,
} from "@perch/events";
import { unifiedDiff } from "./diff.ts";
import { asUser, asUserFs, type RunAs, userTempDir } from "./identity.ts";
import { note } from "./note.ts";
import { projectRelative } from "./paths.ts";
import { AGENT_SPAWN, endAgent, endPrograms, marked } from "./programs.ts";
import { worktreesDir } from "./projects.ts";

export type OpenCodeOptions = {
  /** The opencode binary (default: `opencode` on PATH). */
  binary?: string;
  /** A server already running, for every directory (tests); nothing is spawned then. */
  baseUrl?: string;
  /** How long to wait for `opencode serve` to listen (default 60 s). */
  startTimeoutMs?: number;
  /** Extra environment for the server (provider credentials arrive with brains, task 1.15). */
  env?: Record<string, string>;
  log?: (line: string) => void;
};

/**
 * A server already running, named by the environment. `opencode serve` is a long-lived process
 * anyone can start themselves — on the machine, or beside the runner — and a runner told where it
 * is talks to that one instead of spawning its own per project.
 */
export function opencodeUrl(env: Record<string, string | undefined> = process.env): string | null {
  const raw = (env.PERCH_OPENCODE_URL ?? "").trim();
  if (!raw) return null;
  try {
    const url = new URL(raw);
    return url.protocol === "http:" || url.protocol === "https:" ? url.origin : null;
  } catch {
    return null;
  }
}

/**
 * What every OpenCode is started with, `serve` or `acp`. It installs a package beside a person's
 * configuration and beside a project's, and npm's audit of that runs on the thread that answers us:
 * minutes without a word, in the middle of somebody's first round. This is npm's own setting for
 * it; an agent that runs `npm audit` still gets its answer.
 */
export const OPENCODE_ENV = { npm_config_audit: "false" };

/** The binary this runner would launch, or null. */
export function opencodeBinary(options: Pick<OpenCodeOptions, "binary"> = {}): string | null {
  if (options.binary) {
    if (isAbsolute(options.binary)) return existsSync(options.binary) ? options.binary : null;
    return Bun.which(options.binary);
  }
  return Bun.which("opencode");
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      const port = typeof address === "object" && address ? address.port : 0;
      probe.close(() => (port ? resolve(port) : reject(new Error("no free port"))));
    });
    probe.on("error", reject);
  });
}

/** One SSE subscription per server, fanned out to the sessions on it. */
class ServerEvents {
  private readonly handlers = new Set<(event: Event) => void>();
  private stopped = false;
  private stop: (() => void) | null = null;

  constructor(
    private readonly client: OpencodeClient,
    private readonly log?: (line: string) => void,
  ) {}

  start(): void {
    void (async () => {
      while (!this.stopped) {
        try {
          const subscription = await this.client.event.subscribe();
          const iterator = subscription.stream[Symbol.asyncIterator]();
          this.stop = () => void iterator.return?.(undefined);
          for (;;) {
            const next = await iterator.next();
            if (next.done) break;
            for (const handler of this.handlers) handler(next.value as unknown as Event);
          }
        } catch (error) {
          if (!this.stopped) this.log?.(`event stream dropped: ${String(error)}`);
        }
        if (!this.stopped) await new Promise((r) => setTimeout(r, 500));
      }
    })();
  }

  on(handler: (event: Event) => void): () => void {
    this.handlers.add(handler);
    return () => this.handlers.delete(handler);
  }

  close(): void {
    this.stopped = true;
    this.stop?.();
    this.handlers.clear();
  }
}

type Server = {
  key: string;
  cwd: string;
  url: string;
  proc: ChildProcess | null;
  /** What it and all it started carry (programs.ts). */
  mark: string;
  client: OpencodeClient;
  /** The permissions it is waiting for an answer to, of every session on it: only `v2` lists them. */
  permissions: ReturnType<typeof createClientV2>["permission"];
  events: ServerEvents;
  sessions: Set<string>;
  /** Of one session alone, because it was handed that session's tools; it goes when the session does. */
  own: boolean;
  lastUsed: number;
};

type Model = { providerID: string; modelID: string };

/** A base URL with the version OpenCode's adapters expect on it, whether or not it was typed. */
const versioned = (base: string, version: string) =>
  `${base.replace(/\/+$/, "").replace(new RegExp(`/${version}$`), "")}/${version}`;

/**
 * What a server is told of the model its sessions run on. OpenCode has no provider called `ollama`
 * or `custom` until one is configured, it knows the models of its own list and no others, and a
 * provider's own base URL is something it takes from here. The model is named for every provider:
 * for one OpenCode knows, the entry adds nothing, and one it does not know becomes usable.
 *
 * `brain` is what the api sent for this session. The rest of the environment is the machine's, and
 * a key lying there is nobody's to send to an endpoint this brain names. The key itself stays in
 * the environment: the configuration says which variable it is in.
 */
function providerConfig(model: Model, brain: Record<string, string>): Record<string, unknown> {
  const key = (name: string) => (brain[name] ? { apiKey: `{env:${name}}` } : {});
  const provider = (entry: Record<string, unknown>) => ({
    provider: { [model.providerID]: { ...entry, models: { [model.modelID]: {} } } },
  });
  const compatible = { npm: "@ai-sdk/openai-compatible" };
  switch (model.providerID) {
    case "ollama":
      return provider({
        ...compatible,
        name: "Ollama",
        options: {
          baseURL: versioned(brain.OLLAMA_HOST || "http://127.0.0.1:11434", "v1"),
          ...key("OLLAMA_API_KEY"),
        },
      });
    case "custom": {
      const baseURL = brain.OPENAI_BASE_URL;
      if (!baseURL) {
        throw new Error(
          `${model.modelID} does not say whose model it is. On OpenCode's own login a brain names its model the way OpenCode does, provider/model; otherwise it needs a credential`,
        );
      }
      return provider({
        ...compatible,
        name: "OpenAI-compatible endpoint",
        options: { baseURL, ...key("OPENAI_API_KEY") },
      });
    }
    case "anthropic": {
      const base = brain.ANTHROPIC_BASE_URL;
      return provider(base ? { options: { baseURL: versioned(base, "v1") } } : {});
    }
    case "google": {
      const base = brain.GOOGLE_GEMINI_BASE_URL;
      return provider(base ? { options: { baseURL: versioned(base, "v1beta") } } : {});
    }
    default: {
      const baseURL = brain.OPENAI_BASE_URL;
      return provider(baseURL ? { options: { baseURL } } : {});
    }
  }
}

/** The configuration a server is started with, which it reads once. */
function serverConfig(model: Model | undefined, brain: Record<string, string>): string {
  return JSON.stringify({
    autoupdate: false,
    share: "disabled",
    ...(model ? providerConfig(model, brain) : {}),
  });
}

/** One of Perch's MCP servers as OpenCode is told of it. */
function mcpConfig(server: SessionMcpServer) {
  return "url" in server
    ? {
        type: "remote" as const,
        url: server.url,
        headers: { authorization: `Bearer ${server.token}` },
        // The bearer is the whole sign-in: a refusal is not an invitation to open a browser.
        oauth: false as const,
      }
    : {
        type: "local" as const,
        command: [server.command, ...(server.args ?? [])],
        ...(server.env ? { environment: server.env } : {}),
        // A command that fetches itself first takes longer than the five seconds OpenCode gives.
        timeout: 60_000,
      };
}

/** Whether a server this runner started is there no more. */
function isGone({ proc }: Server): boolean {
  return proc !== null && (proc.exitCode !== null || proc.signalCode !== null);
}

/**
 * Stops a server and what its sessions started, and answers once it is gone. One with a round in
 * flight does not leave on SIGTERM, and would be left behind with the key it was started with. `now`
 * is for a runner that is leaving itself, and may not be there to look again.
 */
async function stop(server: Server, now = false): Promise<void> {
  server.events.close();
  const { proc, mark } = server;
  if (!proc) return;
  if (now) endPrograms(mark, proc);
  await endAgent(mark, proc);
}

/** Starts `opencode serve` for a directory and waits for its "listening" line (as the SDK does). */
async function serve(
  binary: string,
  cwd: string,
  env: Record<string, string>,
  user: RunAs,
  timeoutMs: number,
  log?: (line: string) => void,
): Promise<{ url: string; proc: ChildProcess; mark: string }> {
  const port = await freePort();
  // The binary unpacks a library of some megabytes for every process and leaves it behind, so each
  // has a place for that which goes when it does.
  const scratch = userTempDir(user, "perch-opencode-");
  // As the member whose sessions it serves: the server is theirs alone (serverKey), and so is its uid.
  const run = asUser(
    user,
    [binary, "serve", "--hostname=127.0.0.1", `--port=${port}`],
    { ...env, ...OPENCODE_ENV, BUN_TMPDIR: scratch },
    cwd,
  );
  const [file = binary, ...args] = run.argv;
  const mark = randomUUID();
  const proc = spawn(file, args, {
    cwd,
    env: { ...run.env, ...marked(mark) },
    stdio: ["ignore", "pipe", "pipe"],
    ...AGENT_SPAWN,
  });
  const clear = () => {
    try {
      asUserFs(user, () => rmSync(scratch, { recursive: true, force: true, maxRetries: 3 }));
    } catch (error) {
      // Nobody is there to catch it, and a directory left behind is not worth the runner.
      log?.(`${scratch} could not be removed: ${String(error)}`);
    }
  };
  proc.once("exit", clear);
  proc.once("error", clear);
  const url = await new Promise<string>((resolve, reject) => {
    let output = "";
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      endPrograms(mark, proc);
      reject(new Error(`opencode serve did not start within ${timeoutMs} ms`));
    }, timeoutMs);
    const onData = (chunk: Buffer) => {
      const text = chunk.toString();
      output += text;
      for (const line of text.split("\n")) if (line.trim()) log?.(line);
      if (settled) return;
      const match = /opencode server listening.*?on\s+(https?:\/\/\S+)/.exec(output);
      if (match?.[1]) {
        settled = true;
        clearTimeout(timer);
        resolve(match[1]);
      }
    };
    proc.stdout?.on("data", onData);
    proc.stderr?.on("data", onData);
    proc.on("exit", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new Error(`opencode serve exited with code ${code}: ${output.trim()}`));
    });
    proc.on("error", (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(error);
    });
  });
  return { url, proc, mark };
}

/**
 * Which server a session belongs on: the project directory and the environment it was started
 * with. `opencode serve` reads its provider credentials from its environment once, at start, so a
 * server is only right for sessions with the same environment — the same person's HOME and
 * `PERCH_USER`, the same brain's key. Keyed by cwd alone, the second person on a project would
 * have run on the first one's credentials (AGENTS.md §1.6: personal credentials are user-scoped).
 * The configuration it is started with is in that environment, and so is the session it is for when
 * it is one session's own.
 * A server named by the environment (`PERCH_OPENCODE_URL`) is one process this runner did not
 * start and cannot give an environment to; it is keyed by directory, and its credentials are its
 * operator's — shared, as §1.6 allows for API keys and local models.
 */
export function serverKey(cwd: string, env: Record<string, string>, external: boolean): string {
  if (external) return cwd;
  const hasher = new Bun.CryptoHasher("sha256");
  for (const [key, value] of Object.entries(env).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    hasher.update(`${key}=${value}\0`);
  }
  return `${cwd}\0${hasher.digest("hex")}`;
}

/** The OpenCode servers of this runner: one per project directory and environment, started on first use. */
export class OpenCodeHost {
  private readonly servers = new Map<string, Server>();
  /** Servers on their way up, so two sessions opened together share one rather than orphan one. */
  private readonly starting = new Map<string, Promise<Server>>();
  private closed = false;

  private readonly options: OpenCodeOptions;

  constructor(options: OpenCodeOptions = {}) {
    const fromEnv = options.baseUrl ? null : opencodeUrl();
    this.options = fromEnv ? { ...options, baseUrl: fromEnv } : options;
  }

  /** Whether sessions can open here: a server to talk to, or a binary to start one. */
  available(): boolean {
    return Boolean(this.options.baseUrl || opencodeBinary(this.options));
  }

  /**
   * The server a session belongs on: one it may share, or its own. A session that was handed tools
   * has its own, because a server offers what it knows to every session on it, and those tools act
   * through one session's grants.
   */
  private async server(options: OpenCodeSessionOptions, own: boolean): Promise<Server> {
    const { cwd, user } = options;
    const env = {
      ...options.env,
      OPENCODE_CONFIG_CONTENT: serverConfig(options.model, options.brain ?? {}),
    };
    // Whom it runs as is part of what it is: two members never share a server (ADR-0171).
    const key = serverKey(
      cwd,
      {
        ...env,
        ...(user === null ? {} : { "perch:run-as": user }),
        ...(own ? { "perch:session": options.sessionId } : {}),
      },
      this.external,
    );
    const existing = this.servers.get(key) ?? this.starting.get(key);
    if (existing) return existing;
    const started = this.start(key, cwd, env, user, own).finally(() => this.starting.delete(key));
    this.starting.set(key, started);
    return started;
  }

  /** Whether the sessions are on a server somebody else started and set up. */
  private get external(): boolean {
    return Boolean(this.options.baseUrl);
  }

  private async start(
    key: string,
    cwd: string,
    env: Record<string, string>,
    user: RunAs,
    own: boolean,
  ): Promise<Server> {
    let url: string;
    let proc: ChildProcess | null = null;
    let mark = "";
    // It listens on the loopback of a machine other people have shells on, and answers as the
    // member it runs as: only this runner knows what to say to it.
    const password = crypto.randomUUID();
    if (this.options.baseUrl) {
      url = this.options.baseUrl;
    } else {
      const binary = opencodeBinary(this.options);
      if (!binary) throw new Error("OpenCode is not installed on this runner (opencode on PATH)");
      const started = await serve(
        binary,
        cwd,
        {
          ...env,
          ...(this.options.env ?? {}),
          // Both: a name the person has set for a server of their own would be asked for here.
          OPENCODE_SERVER_USERNAME: "perch",
          OPENCODE_SERVER_PASSWORD: password,
        },
        user,
        this.options.startTimeoutMs ?? 60_000,
        this.options.log,
      );
      url = started.url;
      proc = started.proc;
      mark = started.mark;
      if (this.closed) {
        endPrograms(mark, proc);
        throw new Error("the runner is shutting down");
      }
      proc.on("exit", () => {
        const current = this.servers.get(key);
        if (current?.proc === proc) {
          this.servers.delete(key);
          // What its sessions had running is nobody's now.
          void stop(current);
        }
      });
    }
    const reach = {
      baseUrl: url,
      directory: cwd,
      ...(proc ? { headers: { authorization: `Basic ${btoa(`perch:${password}`)}` } } : {}),
    };
    // Each takes what it is given and adds to it, so each gets its own.
    const client = createOpencodeClient({ ...reach });
    const events = new ServerEvents(client, this.options.log);
    events.start();
    const server: Server = {
      key,
      cwd,
      url,
      proc,
      mark,
      client,
      permissions: createClientV2({ ...reach }).permission,
      events,
      sessions: new Set(),
      own,
      lastUsed: Date.now(),
    };
    this.servers.set(key, server);
    return server;
  }

  async open(options: OpenCodeSessionOptions): Promise<OpenCodeSession> {
    const tools = options.mcpServers ?? [];
    const server = await this.server(options, tools.length > 0 && !this.external);
    if (this.external && options.model) await offers(server, options.model);
    // OpenCode keeps its sessions on disk: one from before is there on any server of this member's.
    const again = options.resume
      ? await server.client.session.get({ path: { id: options.resume } }).catch(() => null)
      : null;
    const id = again?.data?.id ?? (await this.conversation(server, options));
    server.sessions.add(id);
    server.lastUsed = Date.now();
    const session = new OpenCodeSession(options, server, id, Boolean(again?.data), {
      own: async () => {
        if (this.external) {
          throw new Error("OpenCode is a server of its own here, which other sessions are on too");
        }
        return this.server(options, true);
      },
      left: (one) => {
        if (one.own && one.sessions.size === 0) this.drop(one);
      },
    });
    if (tools.length > 0) session.setMcpServers(tools);
    return session;
  }

  private async conversation(server: Server, options: OpenCodeSessionOptions): Promise<string> {
    const created = await server.client.session.create({
      body: { title: options.title ?? `Perch ${options.sessionId.slice(0, 8)}` },
    });
    if (created.error || !created.data) {
      throw new Error(`OpenCode refused the session: ${describeError(created.error)}`);
    }
    return created.data.id;
  }

  private drop(server: Server): Promise<void> {
    if (this.servers.get(server.key) === server) this.servers.delete(server.key);
    return stop(server);
  }

  /** Where they listen on this machine. Each is somebody's agent, and no page of the project's. */
  ports(): number[] {
    return [...this.servers.values()].map(({ url }) => Number(new URL(url).port));
  }

  /** Stops servers with no session left that were idle for `idleMs`. */
  reap(idleMs: number): void {
    const cutoff = Date.now() - idleMs;
    for (const server of this.servers.values()) {
      if (server.sessions.size === 0 && server.lastUsed < cutoff) void this.drop(server);
    }
  }

  /** The servers of a project's directory and of its worktrees, which are beside it. */
  async endIn(dir: string): Promise<void> {
    const theirs = [...this.servers.values()].filter(
      ({ cwd }) => cwd === dir || cwd.startsWith(join(worktreesDir(dir), sep)),
    );
    await Promise.all(theirs.map((server) => this.drop(server)));
  }

  async closeAll(): Promise<void> {
    this.closed = true;
    const servers = [...this.servers.values()];
    this.servers.clear();
    await Promise.all(servers.map((server) => stop(server, true)));
  }
}

/**
 * Whether a server somebody else set up has this model. It cannot be told of one, and what it says
 * when a turn names a model it does not have is that something went wrong.
 */
async function offers(server: Server, model: Model): Promise<void> {
  const answer = await server.client.config.providers().catch(() => null);
  const providers = answer?.data?.providers;
  if (!providers) return;
  const provider = providers.find((one) => one.id === model.providerID);
  if (provider?.models[model.modelID]) return;
  throw new Error(
    `the OpenCode server this runner was given does not offer ${model.providerID}/${model.modelID}; whoever runs it can add it to its configuration`,
  );
}

function describeError(error: unknown): string {
  if (!error) return "unknown error";
  if (typeof error === "object") {
    const e = error as { name?: unknown; data?: { message?: unknown }; message?: unknown };
    const message = e.data?.message ?? e.message;
    if (typeof message === "string" && message) {
      return typeof e.name === "string" ? `${e.name}: ${message}` : message;
    }
    if (typeof e.name === "string") return e.name;
  }
  return typeof error === "string" ? error : JSON.stringify(error);
}

export type OpenCodeSessionOptions = {
  sessionId: string;
  cwd: string;
  env: Record<string, string>;
  /** Whom the server runs as (ADR-0171). */
  user: RunAs;
  mode: SessionMode;
  model?: Model;
  /** The part of `env` the api sent for this session: where the brain's key and base URL are. */
  brain?: Record<string, string>;
  /** Perch's MCP servers for this session (task 1.17, 3.21). */
  mcpServers?: SessionMcpServer[];
  title?: string;
  /** OpenCode's own id of the conversation to go on with, when this session had one. */
  resume?: string;
  emit: (event: EngineEvent) => void;
};

type Turn = {
  /** The messages known to be the assistant's: the person's own arrives as parts too. */
  answers: Set<string>;
  /** How much of each text part of those has been passed on. */
  texts: Map<string, number>;
  tools: Map<string, { called: boolean; reported: boolean }>;
  reportedFiles: Set<string>;
  /** Files OpenCode's own snapshots saw change, with the end of each step. */
  touched: Set<string>;
  steps: number;
  tokens: { input: number; output: number };
  cost: number;
  error: string | null;
  /** Why the round was given up on, when the adapter ended it. */
  gaveUp: string | null;
  cancelled: boolean;
  idle: boolean;
  wake: (() => void) | null;
};

/**
 * OpenCode asks a provider that will not answer five times over a minute or so, and says so only in
 * `session.status`. A person is told by the fourth, which is some fifteen seconds in; and at once
 * when the provider itself said to come back later than anybody waits.
 */
const RETRIES = 4;
const RETRY_WAIT_MS = 60_000;

/**
 * A patch of OpenCode's as Perch writes one. Its header has the machine's own path in it, or none at
 * all, and never says that a file is new.
 */
function patchOf(path: string, raw: string, status: FileDiff["status"]): string {
  const from = raw.search(/^@@ /m);
  if (from < 0) return "";
  const old = status === "added" ? "/dev/null" : `a/${path}`;
  const now = status === "deleted" ? "/dev/null" : `b/${path}`;
  return `--- ${old}\n+++ ${now}\n${raw.slice(from)}`;
}

function countOf(patch: string, sign: "+" | "-"): number {
  return patch
    .split("\n")
    .filter((line) => line.startsWith(sign) && !line.startsWith(sign.repeat(3))).length;
}

/** The change a finished tool says it made: `edit` has the patch, `write` a new file's content. */
function toolDiff(
  cwd: string,
  input: Record<string, unknown>,
  metadata: Record<string, unknown> | undefined,
): FileDiff | null {
  if (!metadata) return null;
  const raw = metadata.filediff as Partial<SnapshotFileDiff> | undefined;
  const patch = raw?.patch ?? (typeof metadata.diff === "string" ? metadata.diff : undefined);
  const file = raw?.file ?? (typeof metadata.filepath === "string" ? metadata.filepath : undefined);
  if (file === undefined) return null;
  const path = projectRelative(cwd, file);
  if (patch !== undefined) {
    // `edit` makes files too and does not say so: a patch that starts from nothing does.
    const made = metadata.exists === false || /^@@ -0,0 /m.test(patch);
    const status = raw?.status ?? (made ? "added" : "modified");
    return {
      path,
      patch: patchOf(path, patch, status),
      additions: raw?.additions ?? countOf(patch, "+"),
      deletions: raw?.deletions ?? countOf(patch, "-"),
      status,
    };
  }
  // What an overwritten file held before is not said here: the turn's own diff has it.
  if (metadata.exists !== false || typeof input.content !== "string") return null;
  return { path, ...unifiedDiff(path, null, input.content), status: "added" };
}

const RESPONSES: Record<PermissionAnswer, "once" | "always" | "reject"> = {
  allow: "once",
  always: "always",
  deny: "reject",
};

/** What a session asks of the host it was opened by. */
type Hosting = {
  /** A server of this session's own, started if there is none. */
  own: () => Promise<Server>;
  /** The session is off this server. */
  left: (server: Server) => void;
};

/** A Perch session on an OpenCode server. */
export class OpenCodeSession {
  private turn: Turn | null = null;
  private pending: { id: string; sessionID: string } | null = null;
  /** Permissions asked while one was already waiting (parallel tools): shown one at a time. */
  private readonly queued: EventPermissionAsked["properties"][] = [];
  private readonly children = new Set<string>();
  /** The MCP servers this session's OpenCode was told of, as it was told, and the telling still going on. */
  private readonly tools = new Map<string, string>();
  private handing: Promise<EngineEvent[]> = Promise.resolve([]);
  private closed = false;

  constructor(
    private readonly options: OpenCodeSessionOptions,
    private server: Server,
    readonly engineSessionId: string,
    /** Whether it has what was said in this session before. */
    readonly resumed: boolean,
    private readonly hosting: Hosting,
  ) {}

  /** The server it is on has gone, and no turn can reach it. */
  get dead(): boolean {
    return isGone(this.server);
  }

  get busy(): boolean {
    return this.turn !== null;
  }

  get pendingPermission(): string | null {
    return this.pending?.id ?? null;
  }

  private ownsEvent(sessionID: string | undefined): boolean {
    return sessionID === this.engineSessionId || (!!sessionID && this.children.has(sessionID));
  }

  /**
   * The tools this session has from its next round on (task 1.17, ADR-0139): what is new is added,
   * and what is not on the list any more is taken away. They are handed to a server of the session's
   * own, so one on a shared server moves: OpenCode keeps its sessions on disk, and the conversation
   * goes on where it was. The round waits for this and says what did not work, because an agent
   * without somebody's connections cannot say why it has none.
   */
  setMcpServers(servers: SessionMcpServer[]): void {
    this.handing = this.handing.then(async (earlier) => {
      try {
        return [...earlier, ...(await this.hand(servers))];
      } catch (error) {
        const why = error instanceof Error ? error.message : String(error);
        const names = servers.map((server) => server.name).join(", ");
        return [...earlier, ...note(`This session has no tools from ${names}: ${why}`)];
      }
    });
  }

  private async hand(servers: SessionMcpServer[]): Promise<EngineEvent[]> {
    if (this.closed || (servers.length === 0 && this.tools.size === 0)) return [];
    if (!this.server.own) {
      const before = this.server;
      const own = await this.hosting.own();
      // Closed while it came up: nobody is left to stop it for.
      if (this.closed) {
        this.hosting.left(own);
        return [];
      }
      this.server = own;
      this.server.sessions.add(this.engineSessionId);
      before.sessions.delete(this.engineSessionId);
      before.lastUsed = Date.now();
    }
    const { mcp } = this.server.client;
    const said: EngineEvent[] = [];
    const wanted = new Map<string, SessionMcpServer>();
    for (const server of servers) {
      // Two connections to one provider have its name, and OpenCode keeps one server per name.
      let name = server.name;
      for (let n = 2; wanted.has(name); n++) name = `${server.name}-${n}`;
      wanted.set(name, server);
    }
    for (const name of this.tools.keys()) {
      if (wanted.has(name)) continue;
      await mcp.disconnect({ path: { name } });
      this.tools.delete(name);
    }
    await Promise.all(
      [...wanted].map(async ([name, server]) => {
        // By what it is and not by its name: another connection may have that one now, and a bearer
        // does not last for ever.
        const config = mcpConfig(server);
        const as = JSON.stringify(config);
        if (this.tools.get(name) === as) return;
        this.tools.delete(name);
        const added = await mcp.add({ body: { name, config } });
        const status = added.data?.[name];
        if (status?.status === "connected") {
          this.tools.set(name, as);
          return;
        }
        const why = status && "error" in status ? status.error : describeError(added.error);
        said.push(...note(`The tools of ${name} are not available: ${why}`));
      }),
    );
    return said;
  }

  /** One round: the prompt as the plan or build agent; its events become EngineEvents. */
  async runTurn(
    text: string,
    mode?: SessionMode,
    images: readonly SessionFile[] = [],
  ): Promise<void> {
    if (this.closed) {
      this.options.emit({ type: "error", message: "the OpenCode server is gone" });
      return;
    }
    if (this.turn) throw new Error("a round is already running");
    const turn: Turn = {
      answers: new Set(),
      texts: new Map(),
      tools: new Map(),
      reportedFiles: new Set(),
      touched: new Set(),
      steps: 0,
      tokens: { input: 0, output: 0 },
      cost: 0,
      error: null,
      gaveUp: null,
      cancelled: false,
      idle: false,
      wake: null,
    };
    this.turn = turn;
    let off = () => {};
    try {
      // Whatever tools there are to hand over are there before the model is asked, and it is on the
      // server they are on that it is asked.
      const said = await this.handing;
      this.handing = Promise.resolve([]);
      for (const event of said) this.options.emit(event);
      if (turn.cancelled) {
        this.options.emit({ type: "done" });
        return;
      }
      this.server.lastUsed = Date.now();
      off = this.server.events.on((event) => this.onEvent(turn, event));
      const response = await this.server.client.session.prompt({
        path: { id: this.engineSessionId },
        body: {
          parts: [
            { type: "text", text },
            ...images.map((one) => ({
              type: "file" as const,
              mime: one.mime,
              filename: one.name,
              url: `data:${one.mime};base64,${one.data}`,
            })),
          ],
          agent: mode ?? this.options.mode,
          ...(this.options.model ? { model: this.options.model } : {}),
          // Its question tool waits for an answer Perch has no way to ask a person for, so the
          // agent is not offered it: what it wants to know it says, and the next turn answers.
          tools: { question: false },
        },
      });
      if (response.error) {
        this.options.emit({ type: "error", message: describeError(response.error) });
        return;
      }
      // The SSE stream may trail the HTTP answer by a moment: let session.idle land first.
      await this.settle(turn, 2_000);
      const info = response.data?.info as unknown as AssistantMessage | undefined;
      // The answer has its own parts, for what the stream did not carry: it may only just have been
      // opened, or have dropped. What it did carry is not said twice.
      if (info) turn.answers.add(info.id);
      for (const part of (response.data?.parts ?? []) as unknown as Part[]) {
        if (part.type === "text" || part.type === "tool") this.onPart(turn, part);
      }
      const extra = await this.turnDiff(turn, info);
      if (extra.length > 0) {
        const id = `diff-${Date.now().toString(36)}`;
        this.options.emit({
          type: "tool_call",
          id,
          name: "diff",
          args: { files: extra.map((d) => d.path) },
        });
        this.options.emit({
          type: "tool_result",
          id,
          output: extra.map((d) => `${d.path} +${d.additions} -${d.deletions}`).join("\n"),
          diff: extra,
        });
      }
      // Every step of a turn is a message with its own counts, and the answer is only the last one.
      const { tokens, cost } = turn.steps > 0 || !info ? turn : info;
      this.options.emit({
        type: "usage",
        input: tokens.input,
        output: tokens.output,
        costUsd: Math.max(0, cost),
      });
      const failure = info?.error;
      if (turn.gaveUp) {
        this.options.emit({ type: "error", message: turn.gaveUp });
        return;
      }
      if (failure && failure.name !== "MessageAbortedError") {
        this.options.emit({ type: "error", message: describeError(failure) });
        return;
      }
      if (turn.error && !failure) {
        this.options.emit({ type: "error", message: turn.error });
        return;
      }
      this.options.emit({ type: "done" });
    } finally {
      off();
      this.turn = null;
      this.pending = null;
      this.queued.length = 0;
    }
  }

  private settle(turn: Turn, ms: number): Promise<void> {
    if (turn.idle) return Promise.resolve();
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        turn.wake = null;
        resolve();
      }, ms);
      turn.wake = () => {
        clearTimeout(timer);
        turn.wake = null;
        resolve();
      };
    });
  }

  /**
   * What the turn changed that no tool of it reported: a file `bash` wrote, one that was written
   * over, a subagent's work. OpenCode has it under the message the person sent, and puts it there a
   * moment after the step it belongs to, so this asks until every file its steps named is in it.
   */
  private async turnDiff(turn: Turn, info: AssistantMessage | undefined): Promise<FileDiff[]> {
    if (!info || turn.touched.size === 0) return [];
    const absolute = (file: string) => (isAbsolute(file) ? file : join(info.path.root, file));
    const relative = (file: string) => projectRelative(this.options.cwd, absolute(file));
    const missing = new Set([...turn.touched].map(relative));
    let entries: SnapshotFileDiff[] = [];
    for (let tries = 0; tries < 10; tries++) {
      if (tries > 0) await new Promise((resolve) => setTimeout(resolve, 200));
      try {
        const answer = await this.server.client.session.diff({
          path: { id: this.engineSessionId },
          query: { messageID: info.parentID },
        });
        entries = (answer.data ?? []) as unknown as SnapshotFileDiff[];
      } catch {
        return [];
      }
      for (const entry of entries) if (entry.file) missing.delete(relative(entry.file));
      if (missing.size === 0) break;
    }
    return entries.flatMap((entry) => {
      if (!entry.file) return [];
      const path = relative(entry.file);
      if (turn.reportedFiles.has(path)) return [];
      const status = entry.status ?? "modified";
      return [
        {
          path,
          patch: patchOf(path, entry.patch ?? "", status),
          additions: entry.additions,
          deletions: entry.deletions,
          status,
        },
      ];
    });
  }

  private onEvent(turn: Turn, event: Event): void {
    switch (event.type) {
      case "session.created": {
        const info = event.properties.info;
        // A subagent may have its own, whose questions and costs are this session's too.
        if (this.ownsEvent(info.parentID)) this.children.add(info.id);
        return;
      }
      case "message.updated": {
        const { info } = event.properties;
        if (info.role === "assistant" && info.sessionID === this.engineSessionId) {
          turn.answers.add(info.id);
        }
        return;
      }
      case "message.part.updated": {
        const { part } = event.properties;
        if (part.sessionID === this.engineSessionId) this.onPart(turn, part);
        // What a subagent spent is this turn's; what it says is in the tool that ran it.
        else if (part.type === "step-finish" && this.children.has(part.sessionID)) {
          this.onStep(turn, part);
        }
        return;
      }
      case "message.part.delta": {
        const { partID, field, delta } = event.properties;
        const seen = turn.texts.get(partID);
        if (seen === undefined || field !== "text" || !delta) return;
        turn.texts.set(partID, seen + delta.length);
        this.options.emit({ type: "text", delta });
        return;
      }
      case "permission.asked": {
        const permission = event.properties;
        if (!this.ownsEvent(permission.sessionID)) return;
        this.onPermission(permission);
        return;
      }
      case "permission.replied": {
        // Settled on the server (a rejection takes the others with it): nothing left to ask.
        const at = this.queued.findIndex((one) => one.id === event.properties.requestID);
        if (at >= 0) this.queued.splice(at, 1);
        return;
      }
      case "session.status": {
        const { sessionID, status } = event.properties;
        if (status.type !== "retry" || !this.ownsEvent(sessionID) || turn.gaveUp !== null) return;
        if (status.attempt < RETRIES && status.next - Date.now() < RETRY_WAIT_MS) return;
        turn.gaveUp = `the model did not answer: ${status.message}`;
        void this.abort();
        return;
      }
      case "session.error": {
        if (!this.ownsEvent(event.properties.sessionID)) return;
        turn.error = describeError(event.properties.error);
        return;
      }
      case "session.idle": {
        if (event.properties.sessionID !== this.engineSessionId) return;
        turn.idle = true;
        turn.wake?.();
        return;
      }
      default:
        return;
    }
  }

  private onPart(turn: Turn, part: Part): void {
    switch (part.type) {
      case "text": {
        if (part.synthetic || !turn.answers.has(part.messageID)) return;
        const seen = turn.texts.get(part.id) ?? 0;
        const text = part.text.slice(seen);
        turn.texts.set(part.id, Math.max(seen, part.text.length));
        if (text) this.options.emit({ type: "text", delta: text });
        return;
      }
      case "tool": {
        const state = part.state;
        // Pending is before the model has finished naming its arguments: a call without them.
        if (state.status === "pending") return;
        const known = turn.tools.get(part.callID) ?? { called: false, reported: false };
        turn.tools.set(part.callID, known);
        if (!known.called) {
          known.called = true;
          this.options.emit({
            type: "tool_call",
            id: part.callID,
            name: part.tool,
            args: state.input,
          });
        }
        if ((state.status === "completed" || state.status === "error") && !known.reported) {
          known.reported = true;
          const diff = toolDiff(this.options.cwd, state.input, state.metadata);
          if (diff) turn.reportedFiles.add(diff.path);
          this.options.emit({
            type: "tool_result",
            id: part.callID,
            output: state.status === "completed" ? state.output : state.error,
            ...(diff ? { diff: [diff] } : {}),
          });
        }
        return;
      }
      case "step-finish":
        this.onStep(turn, part);
        return;
      case "patch":
        for (const file of part.files) turn.touched.add(file);
        return;
      default:
        return;
    }
  }

  private onStep(turn: Turn, part: Extract<Part, { type: "step-finish" }>): void {
    turn.steps += 1;
    turn.tokens.input += part.tokens.input;
    turn.tokens.output += part.tokens.output;
    turn.cost += part.cost;
  }

  private onPermission(permission: EventPermissionAsked["properties"]): void {
    if (this.pending && this.pending.id !== permission.id) {
      if (!this.queued.some((one) => one.id === permission.id)) this.queued.push(permission);
      return;
    }
    this.pending = { id: permission.id, sessionID: permission.sessionID };
    this.options.emit({
      type: "permission",
      id: permission.id,
      tool: permission.permission,
      args: {
        ...permission.metadata,
        ...(permission.patterns.length > 0 ? { patterns: permission.patterns } : {}),
      },
    });
  }

  /** The person's answer, forwarded to the server (once, always, or reject). */
  async answerPermission(permissionId: string, answer: PermissionAnswer): Promise<boolean> {
    if (!this.pending || this.pending.id !== permissionId) return false;
    const pending = this.pending;
    this.pending = null;
    try {
      const result = await this.server.client.postSessionIdPermissionsPermissionId({
        path: { id: pending.sessionID, permissionID: pending.id },
        body: { response: RESPONSES[answer] },
      });
      if (result.error) throw new Error(describeError(result.error));
      return true;
    } finally {
      if (answer !== "allow") await this.dropSettled();
      const next = this.queued.shift();
      if (next && this.turn) this.onPermission(next);
    }
  }

  /**
   * "Always" lets through what else it covers, and a refusal takes the session's others with it.
   * The stream says so, and may be behind the answer: a person would be asked about what is over.
   */
  private async dropSettled(): Promise<void> {
    if (this.queued.length === 0) return;
    const answer = await this.server.permissions.list().catch(() => null);
    if (!answer?.data) return;
    const waiting = new Set(answer.data.map((one) => one.id));
    this.queued.splice(0, Infinity, ...this.queued.filter((one) => waiting.has(one.id)));
  }

  /** Aborts the running round; the prompt then answers with an aborted message. */
  async cancel(): Promise<boolean> {
    if (!this.turn || this.closed) return false;
    this.turn.cancelled = true;
    await this.abort();
    return true;
  }

  private async abort(): Promise<void> {
    await this.server.client.session.abort({ path: { id: this.engineSessionId } });
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.server.sessions.delete(this.engineSessionId);
    this.server.lastUsed = Date.now();
    this.hosting.left(this.server);
  }
}

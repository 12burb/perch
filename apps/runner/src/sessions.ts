/**
 * Sessions on a runner (spec §7.6 session.create/send/permission/cancel; tasks 1.9 and 1.10,
 * ADR-0075, ADR-0076): the runner side of every engine hosted here: the ACP adapter (any registry
 * agent) and the OpenCode adapter (`opencode serve` per project); the cli-harness arrives with
 * task 1.11. A round's events go to the api as session.event notifications; session.send answers
 * as soon as the round started.
 */
import { existsSync } from "node:fs";
import { isAbsolute } from "node:path";
import {
  type EngineEvent,
  JSON_RPC_ERRORS,
  type RunnerRequestParams,
  RunnerRpcError,
  type SessionCreateResult,
  type SessionFile,
  type SessionMcpServer,
} from "@perch/events";
import {
  ACP_AGENTS,
  type AcpAgentSpec,
  AcpSession,
  type AcpSessionOptions,
  type AgentLaunch,
  agentTable,
  describeError,
  resolveAgentLaunch,
} from "./acp.ts";
import { endpointOf, modelOf, openCodeModel, refusal } from "./brain.ts";
import { CLI_HARNESS, CliHarnessSession, type CliHarnessSpec } from "./cli-harness.ts";
import { worktreeAt } from "./git.ts";
import { HERMES_AGENT, hermesEnv, hermesInstalled, resolveHermes } from "./hermes.ts";
import type { Notify } from "./notify.ts";
import { OpenCodeHost, type OpenCodeOptions } from "./opencode.ts";
import type { RunnerPolicy } from "./policy.ts";
import { projectDir } from "./projects.ts";
import { shellEnv } from "./pty.ts";
import { RoundLog, type Said } from "./round-log.ts";

/**
 * Perch's gateway as ACP describes an MCP server (task 1.17). The bearer is Perch's own, minted for
 * this session: the provider's credential stays in the api's vault and never reaches this process
 * (AGENTS.md §1.6). The token lives in the agent's argument list, not in the runner's environment,
 * so it is never inherited by anything the agent spawns.
 */
function acpMcpServers(servers: SessionMcpServer[]): AcpSessionOptions["mcpServers"] {
  return servers.map((server) =>
    "url" in server
      ? {
          type: "http" as const,
          name: server.name,
          url: server.url,
          headers: [{ name: "authorization", value: `Bearer ${server.token}` }],
        }
      : {
          // Spawned beside the agent (task 3.21): Playwright's browser has to be where the page
          // is. Nothing here carries a credential — it is a command line on this machine.
          type: "stdio" as const,
          name: server.name,
          command: server.command,
          args: server.args ?? [],
          env: Object.entries(server.env ?? {}).map(([name, value]) => ({ name, value })),
        },
  );
}

export type SessionsOptions = {
  root: string;
  policy: RunnerPolicy;
  notify?: Notify;
  /** Hosted homes (/data/homes/<user>): an agent runs with the person's HOME. */
  homes?: string;
  /** The ACP agents this runner may launch (default: the registry table plus PERCH_ACP_AGENTS). */
  agents?: Record<string, AcpAgentSpec>;
  /** The agent for a session that names none (default: PERCH_ACP_AGENT, else gemini). */
  defaultAgent?: string;
  /** Sessions with no round for this long are closed (default 30 min). */
  idleMs?: number;
  /** How long an ACP agent has to start (default three minutes: one may have to be fetched). */
  startMs?: number;
  /** OpenCode: the binary, or a running server for tests. */
  opencode?: OpenCodeOptions;
  /** The cli-harness lane: only local runners allow it (the person's own login); the CLIs it knows. */
  cliHarness?: { allowed: boolean; tools?: Record<string, CliHarnessSpec> };
  /** The environment the runner looks for engines in; the process's own unless a test says. */
  env?: NodeJS.ProcessEnv;
  log?: (line: string) => void;
};

/** What every hosted engine's session answers to the manager. */
export interface HostedSession {
  readonly busy: boolean;
  /** What it ran on has gone, and no turn can reach it: a new one has to be opened. */
  readonly dead: boolean;
  readonly engineSessionId: string | null;
  runTurn(
    text: string,
    mode?: RunnerRequestParams<"session.send">["mode"],
    reasoning?: RunnerRequestParams<"session.send">["reasoning"],
    images?: readonly SessionFile[],
  ): Promise<void>;
  /** Perch's MCP servers from the next round on (ADR-0139). */
  setMcpServers(servers: SessionMcpServer[]): void;
  answerPermission(
    permissionId: string,
    answer: RunnerRequestParams<"session.permission">["answer"],
  ): boolean | Promise<boolean>;
  cancel(): Promise<boolean>;
  /** Ends it and what it started. `now` when the runner itself is leaving. */
  close(now?: boolean): Promise<void>;
}

type CreateParams = RunnerRequestParams<"session.create">;

/** What an engine's session says goes nowhere once it is closed: another may have its id by then. */
type Voice = { on: boolean; log: RoundLog };

type Live = {
  params: CreateParams;
  session: HostedSession;
  /** What the api was told when it was opened. */
  opened: SessionCreateResult;
  voice: Voice;
  lastUsed: number;
};

/** Whether a session opened with one of these is what the other asks for. */
function isSame(a: CreateParams, b: CreateParams): boolean {
  const which = ({ engine, agent, model, worktree, env }: CreateParams) =>
    JSON.stringify([
      engine,
      agent,
      model.provider,
      model.modelId,
      worktree,
      Object.entries(env ?? {}).sort(([x], [y]) => (x < y ? -1 : 1)),
    ]);
  return which(a) === which(b);
}

/** How many closed conversations are remembered whose id only this runner knows. */
const REMEMBERED = 1_000;

/** A turn's text with what is written in its attachments, each under its name. */
function withFiles(text: string, files: readonly SessionFile[]): string {
  const written = files.filter((one) => one.kind === "text");
  return [text, ...written.map((one) => `Attached: ${one.name}\n\n${one.data}`)].join("\n\n");
}

export class SessionManager {
  private readonly sessions = new Map<string, Live>();
  /** Sessions being opened: a second call for one waits for it, and does not start a second agent. */
  private readonly opening = new Map<string, Promise<SessionCreateResult>>();
  /** A CLI says which conversation it is in only once it has had a turn, so the api cannot know. */
  private readonly conversations = new Map<string, string>();
  private readonly agents: Record<string, AcpAgentSpec>;
  private readonly defaultAgent: string;
  private readonly opencode: OpenCodeHost;
  private readonly reaper: Timer;

  constructor(private readonly options: SessionsOptions) {
    this.agents = options.agents ?? agentTable();
    this.defaultAgent = options.defaultAgent ?? process.env.PERCH_ACP_AGENT ?? "gemini";
    this.opencode = new OpenCodeHost({
      ...(options.opencode ?? {}),
      ...(options.log ? { log: (line: string) => options.log?.(`[opencode] ${line}`) } : {}),
    });
    const idleMs = options.idleMs ?? 30 * 60_000;
    this.reaper = setInterval(
      () => {
        const cutoff = Date.now() - idleMs;
        for (const [id, live] of this.sessions) {
          if (live.lastUsed < cutoff && !live.session.busy) void this.close(id);
        }
        this.opencode.reap(idleMs);
      },
      Math.max(1_000, idleMs / 2),
    );
    this.reaper.unref?.();
  }

  /** The agents this runner can launch right now (binary on PATH or npx available). */
  availableAgents(): string[] {
    return Object.entries(this.agents)
      .filter(([, spec]) => resolveAgentLaunch(spec) !== null)
      .map(([id]) => id);
  }

  /** The ports the engines' own servers listen on. */
  enginePorts(): number[] {
    return this.opencode.ports();
  }

  /**
   * The engines this runner hosts: acp always, opencode when its binary (or server) is there,
   * cli-harness on local runners (behind the api's feature flag).
   */
  engines(): string[] {
    return [
      "acp",
      ...(this.opencode.available() ? ["opencode"] : []),
      ...(hermesInstalled(this.options.env) ? ["hermes"] : []),
      ...(this.options.cliHarness?.allowed ? ["cli-harness"] : []),
    ];
  }

  /**
   * Opens a session, or goes on with the one that is open: the api forgets what it has opened when it
   * is started again or this runner's socket was gone, and the runner does not. One that cannot be
   * gone on with, because its agent has died or is still at a round the api has lost, is ended and
   * opened again, with its conversation where the engine can (ADR-0213).
   */
  create(params: CreateParams): Promise<SessionCreateResult> {
    const id = params.session_id;
    const going = this.opening.get(id);
    if (going) return going;
    const opening = this.openOrGoOn(params).finally(() => this.opening.delete(id));
    this.opening.set(id, opening);
    return opening;
  }

  private async openOrGoOn(params: CreateParams): Promise<SessionCreateResult> {
    const held = this.sessions.get(params.session_id);
    if (!held) return this.open(params);
    const { workspace_id, project, user_id } = held.params;
    if (
      workspace_id !== params.workspace_id ||
      project !== params.project ||
      user_id !== params.user_id
    ) {
      throw new RunnerRpcError(JSON_RPC_ERRORS.invalidParams, "that session is somebody else's");
    }
    const { session } = held;
    if (session.busy || session.dead || !isSame(held.params, params)) {
      await this.close(params.session_id);
      return this.open(params);
    }
    const servers = params.mcp_servers ?? [];
    if (servers.length + (held.params.mcp_servers?.length ?? 0) > 0) session.setMcpServers(servers);
    held.params = params;
    held.lastUsed = Date.now();
    const { engineSessionId } = session;
    return {
      ...held.opened,
      ...(engineSessionId ? { engine_session_id: engineSessionId } : {}),
      resumed: true,
    };
  }

  private async open(params: CreateParams): Promise<SessionCreateResult> {
    if (params.engine === "opencode") return this.createOpenCode(params);
    if (params.engine === "cli-harness") return this.createCliHarness(params);
    // Hermes speaks ACP itself (task 3.8), so it is the same client with its own launcher and the
    // model it was asked for; everything after this line is shared with any registry agent.
    if (params.engine === "hermes") return this.createHermes(params);
    if (params.engine !== "acp") {
      throw new RunnerRpcError(
        JSON_RPC_ERRORS.invalidParams,
        `engine ${params.engine} is not available on this runner (${this.engines().join(", ")})`,
      );
    }
    // The program to run is `agent`; a brain's provider ("openai", "ollama") names a model, not an
    // agent, so it no longer selects one (ADR-0081).
    const agentId = params.agent ?? this.defaultAgent;
    const spec = this.agents[agentId];
    if (!spec) {
      throw new RunnerRpcError(
        JSON_RPC_ERRORS.invalidParams,
        `unknown ACP agent ${agentId} (known: ${Object.keys(this.agents).join(", ")})`,
      );
    }
    const launch = resolveAgentLaunch(spec);
    if (!launch) {
      throw new RunnerRpcError(
        JSON_RPC_ERRORS.internal,
        `${spec.name} is not installed on this runner (needs ${spec.command ?? spec.npx?.package ?? "a command"} on PATH${spec.npx ? " or npx" : ""})`,
      );
    }
    const model = modelOf(params, agentId);
    const endpoint = endpointOf(params);
    const refused = refusal(spec, model, endpoint);
    if (refused) throw new RunnerRpcError(JSON_RPC_ERRORS.invalidParams, refused);
    return await this.openAcp(
      params,
      { id: agentId, name: spec.name },
      launch,
      {
        ...spec.env,
        ...(model && spec.modelEnv ? { [spec.modelEnv]: model.modelId } : {}),
        ...(model ? spec.startEnv?.(model, endpoint) : {}),
      },
      {
        ...(model && !spec.modelEnv ? { model } : {}),
        ...(endpoint ? { endpoint } : {}),
      },
    );
  }

  /**
   * Hermes Agent (spec §3.3 `hermes`; task 3.8). The launcher is Hermes' own ACP server and the
   * model travels as `HERMES_INFERENCE_MODEL`; its provider configuration and any subscription it
   * signed in with live in the user's home volume and are never read here (§3.6 Lane B).
   */
  private async createHermes(
    params: RunnerRequestParams<"session.create">,
  ): Promise<SessionCreateResult> {
    const launch = resolveHermes(this.options.env);
    if (!launch) {
      throw new RunnerRpcError(
        JSON_RPC_ERRORS.internal,
        "Hermes Agent is not installed on this runner (needs `hermes` or `hermes-acp` on PATH)",
      );
    }
    return await this.openAcp(params, HERMES_AGENT, launch, hermesEnv(params.model));
  }

  /** One ACP session, however the agent behind it was chosen. */
  private async openAcp(
    params: RunnerRequestParams<"session.create">,
    agent: { id: string; name: string },
    launch: AgentLaunch,
    extraEnv: Record<string, string>,
    /** What the agent is told over ACP; a model its environment already names is not in it. */
    told: Pick<AcpSessionOptions, "model" | "endpoint"> = {},
  ): Promise<SessionCreateResult> {
    const agentId = agent.id;
    const cwd = this.cwdOf(params);
    const env = { ...this.envOf(params), ...extraEnv };
    const sessionId = params.session_id;
    const voice: Voice = { on: true, log: new RoundLog() };
    const acp = await AcpSession.open({
      sessionId,
      projectId: params.project,
      cwd,
      launch,
      env,
      user: params.user_id,
      mode: params.mode,
      policy: this.options.policy,
      agent: agent.name,
      ...told,
      ...(params.mcp_servers?.length ? { mcpServers: acpMcpServers(params.mcp_servers) } : {}),
      ...(params.resume ? { resume: params.resume } : {}),
      ...(this.options.startMs ? { startMs: this.options.startMs } : {}),
      emit: (event) => this.emitEvent(sessionId, voice, event),
      ...(this.options.notify ? { notify: this.options.notify } : {}),
      onStderr: (line) => this.options.log?.(`[${agentId} ${sessionId.slice(0, 8)}] ${line}`),
    });
    const session: HostedSession = {
      get busy() {
        return acp.busy;
      },
      get dead() {
        return acp.dead;
      },
      engineSessionId: acp.agentSessionId,
      runTurn: (text, mode, reasoning, images) => acp.runTurn(text, mode, reasoning, images),
      setMcpServers: (servers) => acp.setMcpServers(acpMcpServers(servers) ?? []),
      answerPermission: (id, answer) => acp.answerPermission(id, answer),
      cancel: () => acp.cancel(),
      close: (now) => acp.close(now),
    };
    return this.opened(params, session, voice, {
      ...(acp.agentSessionId ? { engine_session_id: acp.agentSessionId } : {}),
      agent: { id: agentId, name: agent.name },
      ...(acp.modes ? { modes: acp.modes } : {}),
      resumed: acp.resumed,
      takes: acp.takes,
    });
  }

  private opened(
    params: CreateParams,
    session: HostedSession,
    voice: Voice,
    opened: SessionCreateResult,
  ): SessionCreateResult {
    this.sessions.set(params.session_id, {
      params,
      session,
      opened,
      voice,
      lastUsed: Date.now(),
    });
    return opened;
  }

  private async createOpenCode(
    params: RunnerRequestParams<"session.create">,
  ): Promise<SessionCreateResult> {
    if (!this.opencode.available()) {
      throw new RunnerRpcError(
        JSON_RPC_ERRORS.internal,
        "OpenCode is not installed on this runner (needs opencode on PATH, or PERCH_OPENCODE_URL)",
      );
    }
    const cwd = this.cwdOf(params);
    const env = this.envOf(params);
    const sessionId = params.session_id;
    const model = openCodeModel(params);
    const voice: Voice = { on: true, log: new RoundLog() };
    let session: Awaited<ReturnType<OpenCodeHost["open"]>>;
    try {
      session = await this.opencode.open({
        sessionId,
        cwd,
        env,
        user: params.user_id,
        mode: params.mode,
        ...(model ? { model } : {}),
        ...(params.env ? { brain: params.env } : {}),
        ...(params.mcp_servers?.length ? { mcpServers: params.mcp_servers } : {}),
        ...(params.resume ? { resume: params.resume } : {}),
        emit: (event) => this.emitEvent(sessionId, voice, event),
      });
    } catch (error) {
      throw new RunnerRpcError(
        JSON_RPC_ERRORS.internal,
        error instanceof Error ? error.message : String(error),
      );
    }
    const hosted: HostedSession = {
      get busy() {
        return session.busy;
      },
      get dead() {
        return session.dead;
      },
      engineSessionId: session.engineSessionId,
      runTurn: (text, mode, _reasoning, images) => session.runTurn(text, mode, images),
      setMcpServers: (servers) => session.setMcpServers(servers),
      answerPermission: (id, answer) => session.answerPermission(id, answer),
      cancel: () => session.cancel(),
      close: () => session.close(),
    };
    return this.opened(params, hosted, voice, {
      engine_session_id: session.engineSessionId,
      agent: { id: "opencode", name: "OpenCode" },
      modes: {
        current: params.mode,
        available: [
          { id: "build", name: "Build" },
          { id: "plan", name: "Plan" },
        ],
      },
      resumed: session.resumed,
      takes: ["text", "image"],
    });
  }

  private async createCliHarness(
    params: RunnerRequestParams<"session.create">,
  ): Promise<SessionCreateResult> {
    if (!this.options.cliHarness?.allowed) {
      throw new RunnerRpcError(
        JSON_RPC_ERRORS.invalidParams,
        "the cli-harness engine runs only on a local runner, under its owner's own login",
      );
    }
    const tools = this.options.cliHarness.tools ?? CLI_HARNESS;
    const known = Object.keys(tools);
    // Which CLI is the whole choice here, so it is named rather than guessed — unless this runner
    // has only one, in which case there is nothing to guess (ADR-0081).
    const cliId = params.agent ?? (known.length === 1 ? known[0] : null);
    if (!cliId) {
      throw new RunnerRpcError(
        JSON_RPC_ERRORS.invalidParams,
        `name the CLI to run (${known.join(", ")})`,
      );
    }
    const spec = tools[cliId];
    if (!spec) {
      throw new RunnerRpcError(
        JSON_RPC_ERRORS.invalidParams,
        `unknown CLI ${cliId} (known: ${known.join(", ")})`,
      );
    }
    const binary = isAbsolute(spec.command)
      ? existsSync(spec.command)
        ? spec.command
        : null
      : Bun.which(spec.command);
    if (!binary) {
      throw new RunnerRpcError(
        JSON_RPC_ERRORS.internal,
        `${spec.name} is not installed on this machine (needs ${spec.command} on PATH)`,
      );
    }
    const cwd = this.cwdOf(params);
    const sessionId = params.session_id;
    const model = modelOf(params, cliId);
    const endpoint = endpointOf(params);
    const refused = refusal(spec, model, endpoint);
    if (refused) throw new RunnerRpcError(JSON_RPC_ERRORS.invalidParams, refused);
    const voice: Voice = { on: true, log: new RoundLog() };
    const resume = params.resume ?? this.conversations.get(sessionId);
    const session = new CliHarnessSession({
      sessionId,
      cwd,
      env: this.envOf(params),
      user: params.user_id,
      mode: params.mode,
      ...(model ? { model: model.modelId } : {}),
      ...(endpoint ? { endpoint } : {}),
      mcpServers: params.mcp_servers ?? [],
      ...(resume ? { resume } : {}),
      spec: { ...spec, command: binary },
      emit: (event) => this.emitEvent(sessionId, voice, event),
      log: (line) => this.options.log?.(`[${cliId} ${sessionId.slice(0, 8)}] ${line}`),
    });
    const hosted: HostedSession = {
      get busy() {
        return session.busy;
      },
      // A process per turn: there is always another one to be had.
      dead: false,
      get engineSessionId() {
        return session.engineSessionId;
      },
      runTurn: (text, mode) => session.runTurn(text, mode),
      setMcpServers: (servers) => session.setMcpServers(servers),
      answerPermission: () => session.answerPermission(),
      cancel: () => session.cancel(),
      close: (now) => session.close(now),
    };
    return this.opened(params, hosted, voice, {
      agent: { id: cliId, name: spec.name },
      modes: {
        current: params.mode,
        available: [
          { id: "build", name: "Build" },
          { id: "plan", name: "Plan" },
        ],
      },
      resumed: resume !== undefined,
      takes: ["text"],
    });
  }

  private cwdOf(params: RunnerRequestParams<"session.create">): string {
    const dir = projectDir(this.options.root, params.workspace_id, params.project);
    // The worktree's directory is `worktree.create`'s to name, not this one's: a branch is not a
    // path, and joining one on gives `…/perch/aviary-4/acp-fake` where the worktree is really at
    // `…/perch-aviary-4-acp-fake` — a session that never found its own checkout (task 3.14).
    const cwd = params.worktree
      ? worktreeAt(this.options.root, params.workspace_id, params.project, params.worktree)
      : dir;
    if (!cwd || !existsSync(cwd)) {
      throw new RunnerRpcError(
        JSON_RPC_ERRORS.invalidParams,
        params.worktree
          ? `worktree ${params.worktree} does not exist`
          : "the project is not on this runner",
      );
    }
    return cwd;
  }

  private envOf(params: RunnerRequestParams<"session.create">): Record<string, string> {
    return {
      ...shellEnv(
        this.options.homes ? { homes: this.options.homes } : {},
        params.user_id,
        process.env,
      ),
      ...(params.env ?? {}),
    };
  }

  private emitEvent(sessionId: string, voice: Voice, event: EngineEvent): void {
    if (!voice.on) return;
    const n = voice.log.add(event);
    this.options.notify?.({ method: "session.event", params: { session_id: sessionId, event, n } });
  }

  private live(sessionId: string): Live {
    const live = this.sessions.get(sessionId);
    if (!live) {
      throw new RunnerRpcError(JSON_RPC_ERRORS.unknownSession, `unknown session ${sessionId}`);
    }
    return live;
  }

  /** Starts a round; its events arrive as notifications, ending with done or error. */
  async send(params: RunnerRequestParams<"session.send">): Promise<{ started: boolean }> {
    // One whose agent has died is no session: the api opens it again, and sends the turn to that.
    if (this.sessions.get(params.session_id)?.session.dead) await this.close(params.session_id);
    const live = this.live(params.session_id);
    if (live.session.busy) {
      throw new RunnerRpcError(JSON_RPC_ERRORS.internal, "a round is already running");
    }
    live.lastUsed = Date.now();
    live.voice.log = new RoundLog();
    if (params.mcp_servers) live.session.setMcpServers(params.mcp_servers);
    const files = params.turn.files ?? [];
    void live.session
      .runTurn(
        withFiles(params.turn.text, files),
        params.mode,
        params.reasoning,
        files.filter((one) => one.kind === "image"),
      )
      .catch((error: unknown) => {
        const message = describeError(error);
        this.emitEvent(params.session_id, live.voice, { type: "error", message });
      })
      .finally(() => {
        live.lastUsed = Date.now();
      });
    return { started: true };
  }

  async permission(
    params: RunnerRequestParams<"session.permission">,
  ): Promise<{ answered: boolean }> {
    const live = this.live(params.session_id);
    if (!(await live.session.answerPermission(params.permission_id, params.answer))) {
      throw new RunnerRpcError(
        JSON_RPC_ERRORS.invalidParams,
        `no permission ${params.permission_id} is waiting`,
      );
    }
    return { answered: true };
  }

  async cancel(params: RunnerRequestParams<"session.cancel">): Promise<{ cancelled: boolean }> {
    const live = this.live(params.session_id);
    return { cancelled: await live.session.cancel() };
  }

  /** What the running round, or the last one, has said since. */
  events(params: RunnerRequestParams<"session.events">): { events: Said[] } {
    return { events: this.live(params.session_id).voice.log.after(params.after) };
  }

  has(sessionId: string): boolean {
    return this.sessions.has(sessionId);
  }

  /** The sessions open here: what the heartbeat says is going on. */
  ids(): string[] {
    return [...this.sessions.keys()];
  }

  async close(sessionId: string, now = false): Promise<boolean> {
    // One that is still being opened is ended once it is there.
    if (!this.sessions.has(sessionId)) await this.opening.get(sessionId)?.catch(() => undefined);
    const live = this.sessions.get(sessionId);
    if (!live) return false;
    this.sessions.delete(sessionId);
    live.voice.on = false;
    if (live.params.engine === "cli-harness" && live.session.engineSessionId) {
      this.conversations.set(sessionId, live.session.engineSessionId);
      const [oldest] = this.conversations.keys();
      if (oldest && this.conversations.size > REMEMBERED) this.conversations.delete(oldest);
    }
    await live.session.close(now);
    return true;
  }

  /** Every session in a project, and the servers that were started in it for them. */
  async endProject(project: string, dir: string): Promise<void> {
    const theirs = [...this.sessions].filter(([, live]) => live.params.project === project);
    await Promise.all(theirs.map(([id]) => this.close(id)));
    await this.opencode.endIn(dir);
  }

  async closeAll(): Promise<void> {
    clearInterval(this.reaper);
    // First, and before anything is waited for: a runner that is stopping does not wait for this.
    const servers = this.opencode.closeAll();
    await Promise.all([...this.sessions.keys()].map((id) => this.close(id, true)));
    await servers;
  }
}

export { ACP_AGENTS };

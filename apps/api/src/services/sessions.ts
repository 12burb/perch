/**
 * Sessions (spec §3.3, §5.1; task 1.8, ADR-0074): the api opens a session on an engine, sends
 * turns, persists every EngineEvent to session_events with a monotonic seq, and republishes each
 * one on the bus (topic session:<id>; the milestones also reach ws:<workspace>). One round runs per
 * session at a time; a permission request parks the round in needs_you until someone answers; an
 * engine that goes silent mid-round is cancelled after `silenceMs`.
 *
 * A session's states and the moves between them are `session-state.ts`, and `move` is what makes
 * them. A round ends in one place, `end`, whoever ended it: its engine, somebody who pressed Stop,
 * the watchdog, or a runner that did not come back (ADR-0213).
 */

import { context, type Span, trace } from "@opentelemetry/api";
import type { Bus, Unsubscribe } from "@perch/bus";
import type {
  Bot,
  CodingSession,
  CodingSessionKind,
  Db,
  Project,
  SessionCheckpoint,
  SessionReasoning,
} from "@perch/db";
import {
  type Engine,
  EngineError,
  type EngineRegistry,
  type EngineTurn,
  type SendOptions,
} from "@perch/engines";
import {
  type EngineEvent,
  type FileDiff,
  gitApplyResultSchema,
  gitDiffResultSchema,
  type ModelRef,
  type PermissionAnswer,
  parseHunks,
  type RunnerLink,
  RunnerRpcError,
  type SessionEvent,
  type SessionFile,
  type SessionFileKind,
  type SessionMcpServer,
  type SessionMode,
  selectHunks,
  sessionCheckpointResultSchema,
  sessionRestoreResultSchema,
  type UserTurn,
  worktreeCreateResultSchema,
  worktreeRemoveResultSchema,
} from "@perch/events";
import { proposedCode } from "@perch/events/code-blocks";
import { type Redaction, redact, redactDeep, redactStream } from "@perch/policy";
import type { Vault } from "@perch/vault";
import type { Logger } from "pino";
import type { ActorContext } from "../auth/authorize.ts";
import { PerchError } from "../errors.ts";
import type { Flags } from "../flags.ts";
import { getChannel } from "../repos/channels.ts";
import {
  addCost,
  appendEvent,
  copyCheckpoints,
  copyEvents,
  findInlineSession,
  getCheckpoint,
  getSession,
  insertSession,
  listCheckpoints,
  listEvents,
  listSessions,
  moveSession,
  sessionsIn,
  updateSession,
  upsertCheckpoint,
} from "../repos/sessions.ts";
import { isInProcess, type RunnerRegistry } from "../runners/registry.ts";
import type { SessionMove } from "../session-state.ts";
import { ids, tracer } from "../telemetry/tracing.ts";
import type { BrainsService } from "./brains.ts";
import { type KeptWork, keepWork, leftBy } from "./keep-work.ts";
import { type McpGateway, TOOL_TOKEN_MS } from "./mcp.ts";
import type { PolicyService } from "./policy.ts";
import { envBesideCredentials, secretsOf } from "./project-env.ts";
import { getProject, projectRunnerLink, type RunnerLinkOptions } from "./projects.ts";
import { runnerCall, runnerError } from "./runners.ts";
import { filesOfTurn } from "./session-files.ts";
import { requireSessionOwner, runsAs } from "./session-owner.ts";

export type SessionDeps = {
  db: Db;
  bus: Bus;
  registry: RunnerRegistry;
  engines: EngineRegistry;
  flags: Flags;
  /** Model profiles and the credentials behind them (task 1.15). */
  brains: BrainsService;
  /** The MCP gateway (task 1.17): what a session may reach, and the tokens it reaches with. */
  mcp: McpGateway;
  /** Which models may run here (task 2.11; ADR-0196), and what may be committed (ADR-0202). */
  policy: Pick<PolicyService, "enforce" | "secretsIn" | "violated">;
  /** Where a project's own environment is sealed (task 2.13). */
  vault: Vault;
  /** Where uploads are, for the files a turn carries (ADR-0213). */
  filesDir: string;
  /**
   * What is running in this workspace, so a session can be given eyes on it (task 3.21), and the
   * command that does the looking. Both absent means an agent works blind, as it did before.
   */
  previews?: {
    servingPort: (project: Project, userId: string) => number | undefined;
  };
  playwrightMcp?: string | undefined;
  log: Logger;
};

export type SessionServiceOptions = {
  /** A round with no event for this long is cancelled (default 10 minutes); a waiting permission does not count. */
  silenceMs?: number;
  /** An inline edit (task 1.14) waits this long for the agent (default 60 s); a person is waiting. */
  inlineMs?: number;
  /** A round whose runner has been gone for this long is ended (default 2 minutes). */
  awayMs?: number;
  /** A permission nobody answers ends its round after this long (default 3 days: a weekend is two). */
  permissionMs?: number;
};

/** "Whatever the engine uses" until model profiles (brains, task 1.15) pick one. */
export const ENGINE_DEFAULT_MODEL: ModelRef = { provider: "engine", modelId: "default" };

/**
 * Engines whose agent has a sign-in of its own: without a key from the brain it is on that, and whose
 * account the model then runs on is nothing Perch can see.
 */
const SIGNS_ITSELF_IN: ReadonlySet<string> = new Set(["acp", "cli-harness"]);

/** What a turn on a session that is over is told. */
const ENDED = () => PerchError.conflict("the session has ended; fork it to go on");

/** A model as the policy names it. */
const refOf = (model: ModelRef) => `${model.provider}/${model.modelId}`;

/** One answer on one hunk of the diff under review (task 1.13). */
export type DiffDecision = {
  path: string;
  /** 0-based hunk index within the file's patch. */
  hunk: number;
  /** The hunk's `@@` header as the client saw it; a mismatch means the diff moved on (409). */
  header?: string;
  action: "accept" | "reject";
};

export type SessionDiff = {
  /** The turn reviewed, or null for the whole session. */
  turn: number | null;
  /** The checkpoint the diff starts from and the one it ends at (null: the working tree now). */
  fromTurn: number;
  toTurn: number | null;
  files: FileDiff[];
  /** Whether other files changed too, which are too large to be shown with these (ADR-0216). */
  truncated: boolean;
};

export type CreateSessionInput = {
  project: Project;
  userId: string;
  engine?: string;
  /** Which program the engine runs: an ACP agent id, a CLI id (ADR-0081). The runner's default otherwise. */
  agent?: string;
  model?: ModelRef;
  mode?: SessionMode;
  title?: string | null;
  /** agent (the default) or the editor's inline lane. */
  kind?: CodingSessionKind;
  /** The brain to run on (task 1.15); without one, the workspace's default for code, then the engine's own. */
  modelProfileId?: string;
  /** How hard to think (task 2.18); `auto` — the agent's own choice — otherwise. */
  reasoning?: SessionReasoning;
  /** The chat this session answers in, when an agent bot opened it from one (task 3.7). */
  channelId?: string | undefined;
  threadRootId?: string | null | undefined;
  botId?: string | undefined;
  /** The work item this session is doing, when the board started it (task 3.13). */
  workItemId?: string | undefined;
  /**
   * Nobody is waiting at a keyboard for this one, so it settles when its round goes quiet rather
   * than holding a runner open (ADR-0133). A session started from a work item is unattended
   * whether or not it says so; a race entrant says so (task 3.16).
   */
  unattended?: boolean | undefined;
  /**
   * Work in a git worktree of this name rather than in the project checkout (spec §6
   * `coding_sessions.worktree`; task 3.14). The branch is made from the project's default branch
   * if it is not already there, and two sessions on two worktrees never see each other's files.
   */
  worktree?: string | undefined;
  by: ActorContext;
};

/** What ⌘K asks for (task 1.14): an instruction about one selection in one file. */
export type InlineEditInput = {
  project: Project;
  userId: string;
  path: string;
  selection: string;
  instruction: string;
  language?: string;
  /** Overrides the engine the lane opens on; without it the runner's engines decide. */
  engine?: string;
  by: ActorContext;
};

/**
 * The turn an inline edit sends. The first line is a marker so an engine (and the tests' agent)
 * can tell this apart from a person talking; the reply is meant to be the replacement and nothing
 * else, because the editor puts it straight into the buffer.
 */
/**
 * What a commit message draft asks for (task 1.20). The first line is the same marker the inline
 * lane's other prompts use, so an engine (and the tests' agent) can tell it from a person talking,
 * and the answer is meant to be the message and nothing else.
 */
export function commitMessagePrompt(diff: string): string {
  const trimmed = diff.length > 60_000 ? `${diff.slice(0, 60_000)}\n… (diff truncated)` : diff;
  return [
    "Perch commit message",
    "Write the commit message for this diff. A conventional-commit subject under 72 characters,",
    "then a blank line, then a short body only if the diff needs one. No fences, no preamble.",
    "",
    "```diff",
    trimmed,
    "```",
  ].join("\n");
}

/** The agent's answer as a commit message: no fences, no preamble line, a bounded subject. */
export function cleanCommitMessage(text: string): string {
  const fenced = /```[^\n]*\n([\s\S]*?)\n?```/.exec(text);
  const body = (fenced?.[1] ?? text).trim();
  const lines = body.split("\n");
  const first = (lines[0] ?? "").trim();
  // An agent that opens with "Here is the commit message:" gets that line dropped.
  const start = /message:?$/i.test(first) && lines.length > 1 ? 1 : 0;
  const kept = lines
    .slice(start)
    .join("\n")
    .trim()
    .replace(/\n{3,}/g, "\n\n");
  const [subject = "", ...rest] = kept.split("\n");
  const capped = subject.length > 100 ? `${subject.slice(0, 99)}…` : subject;
  return [capped, ...rest].join("\n").trim();
}

export function inlineEditPrompt(input: {
  path: string;
  selection: string;
  instruction: string;
  language?: string;
}): string {
  const fence = input.language ?? "";
  return [
    "Perch inline edit.",
    `File: ${input.path}`,
    "Rewrite the selected lines as instructed. Reply with the rewritten lines only, in one fenced",
    "code block, with no explanation and no surrounding lines. Do not edit any file yourself.",
    "",
    `Instruction: ${input.instruction}`,
    "",
    "Selection:",
    `\`\`\`${fence}`,
    input.selection,
    "```",
  ].join("\n");
}

/** How a round came to its end. Only the first of them is an agent that was done. */
type Outcome = { kind: "finished" } | { kind: "stopped" } | { kind: "failed"; message: string };

type Round = {
  engine: Engine;
  /** Who sent the turn: a runner checks its owner against them (ADR-0196). */
  userId: string;
  /** The connection its runner is reached by; the id stays when the runner comes back on another. */
  runnerId: string;
  timer: Timer | null;
  /** The second timer: the one that ends a round its engine would not end when it was told to. */
  giveUp: Timer | null;
  /** The third: its runner has gone, and has this long to come back. */
  away: Timer | null;
  /** Why its engine was told to stop, when it was: what the round then ends as, whatever it says. */
  ending: Outcome | null;
  /** The engine has had its say. What follows is Perch's: the commit, the tests, a push. */
  over: boolean;
  /** Heard by what follows a round (`RoundEndHook`): somebody wants no more of it. */
  stop: AbortController;
  /** Ends the round here, once its engine has had its time to. */
  abandon: () => Promise<void>;
};

/** An engine this process has opened a session on. */
type Opened = { engine: Engine; runnerId: string; takes: SessionFileKind[] };

/**
 * What has a session to itself just now. Taken before anything is waited for, so that of two that
 * come together one is told no (ADR-0165): a restore under a running turn would put files back that
 * the agent has just written, and a turn under a restore would begin in the middle of one.
 */
type Claim = { what: "turn" | "restore" | "decisions" | "fork"; stop: AbortController };

const CLAIMED: Record<Claim["what"], string> = {
  turn: "a round is already running; wait until it ends, or stop it",
  restore: "the project is being put back to an earlier turn; wait until that is done",
  decisions: "hunks of its diff are being taken back; wait until that is done",
  fork: "it is being forked just now; try again in a moment",
};

type PendingPermission = { id: string; tool: string; seq: number };

/**
 * How long a cancelled round is given to end itself before the session service ends it (task 4.10).
 * A healthy engine answers a cancel in milliseconds; this is the window for one that hangs, or whose
 * runner is gone, where nothing is ever going to answer.
 */
const GIVE_UP_MS = 5_000;

/** Why a session nobody watches ended without being done. */
const STOPPED = "stopped before it was done";

const FORGOTTEN =
  "The agent was started again, and what was said before this is not in its memory. The files are as they were.";

/** `work`, or nothing once `ms` have gone by: for what may be waited for, and not for ever. */
function atMost(ms: number, work: Promise<unknown>): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    work.then(() => resolve(), reject).finally(() => clearTimeout(timer));
  });
}

/** `work`, unless the claim is stopped first: the work goes on then, and nobody waits for it. */
function unless({ stop }: Claim, work: Promise<unknown>): Promise<void> {
  return new Promise((resolve, reject) => {
    if (stop.signal.aborted) resolve();
    stop.signal.addEventListener("abort", () => resolve(), { once: true });
    work.then(() => resolve(), reject);
  });
}

/** Asked again after something was waited for: somebody may have pressed Stop meanwhile. */
function isStopped(round: Round): boolean {
  return round.ending?.kind === "stopped";
}

/** The same of whatever else may have ended it: its engine is not to be sent anything more. */
function isCalledOff(round: Round): boolean {
  return round.over || round.ending !== null;
}

/** No timer of a round's goes off any more. */
function quiet(round: Round): void {
  for (const timer of [round.timer, round.giveUp, round.away]) if (timer) clearTimeout(timer);
  round.timer = null;
  round.giveUp = null;
  round.away = null;
}

function minutes(ms: number): string {
  const whole = Math.round(ms / 60_000);
  if (whole < 1) return `${Math.round(ms / 1000)} seconds`;
  return whole === 1 ? "a minute" : `${whole} minutes`;
}

function isUnknownSession(error: unknown): boolean {
  return error instanceof EngineError && error.code === "unknown_session";
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Whether a tool may run with nobody watching (task 2.18, ADR-0111). A name matches literally or
 * through one trailing `*`; the list is the project's own `.perch/project.json`, so this is the
 * repository saying what it trusts, not Perch deciding for it. The policy engine still applies to
 * whatever the tool then does.
 */
export function unattended(names: readonly string[] | undefined, tool: string): boolean {
  if (!names || names.length === 0) return false;
  const want = tool.trim().toLowerCase();
  if (!want) return false;
  return names.some((raw) => {
    const name = raw.trim().toLowerCase();
    if (!name) return false;
    if (name === "*") return true;
    return name.endsWith("*") ? want.startsWith(name.slice(0, -1)) : want === name;
  });
}

/**
 * Where a session's files are, for the calls that snapshot, diff, patch or restore them: its own
 * worktree when it has one (task 3.14), the project directory otherwise. Without it a restore on a
 * worktree session put the project checkout, and whatever somebody was writing there, back in time.
 */
function inWorktree(session: CodingSession): { worktree?: string } {
  return session.worktree ? { worktree: session.worktree } : {};
}

/**
 * What tells one list of a session's MCP servers from another. A connection put in the place of one
 * that was removed may have its name, so a gateway one is its address; the bearers are new every time and do not count, but
 * they run out, so a session that is still worked in is told again before that.
 */
function whichServers(servers: readonly SessionMcpServer[]): string {
  const which = servers.map((server) => ("url" in server ? server.url : server.name)).sort();
  const signed = servers.some((server) => "token" in server);
  const age = signed ? Math.floor(Date.now() / (TOOL_TOKEN_MS / 2)) : 0;
  return JSON.stringify([age, ...which]);
}

/** An engine's refusal as the §7.8 error it means to the caller. */
export function engineFailure(error: unknown): PerchError {
  if (error instanceof PerchError) return error;
  if (error instanceof RunnerRpcError) return runnerError(error);
  if (error instanceof EngineError) {
    switch (error.code) {
      case "busy":
        return PerchError.conflict(error.message);
      case "unknown_engine":
        return PerchError.validation(error.message);
      case "unknown_session":
      case "unknown_permission":
        return PerchError.notFound(error.message);
      default:
        return new PerchError("upstream_failed", error.message);
    }
  }
  return new PerchError("upstream_failed", error instanceof Error ? error.message : String(error));
}

/**
 * One engine event, as trace (task 3.22). A tool call opens a span and its result closes it, so
 * what a trace shows is the tool's own duration rather than the round's; usage lands on the round,
 * which is where "what did this cost" is asked.
 */
function traceEvent(round: Span, tools: Map<string, Span>, event: SessionEvent): void {
  if (event.type === "tool_call") {
    // Hung off the round explicitly rather than off the active context: the context only carries
    // the round where a context manager is installed, and a tool beside its round says nothing.
    const under = trace.setSpan(context.active(), round);
    tools.set(
      event.id,
      tracer().startSpan(`tool.${event.name}`, { attributes: { "perch.tool": event.name } }, under),
    );
    return;
  }
  if (event.type === "tool_result") {
    const open = tools.get(event.id);
    if (!open) return;
    if (event.diff?.length) open.setAttribute("perch.files_changed", event.diff.length);
    open.end();
    tools.delete(event.id);
    return;
  }
  if (event.type === "permission") {
    round.addEvent("permission", { "perch.tool": event.tool });
    return;
  }
  if (event.type === "usage") {
    round.setAttributes({
      "perch.input_tokens": event.input,
      "perch.output_tokens": event.output,
      "perch.cost_usd": event.costUsd,
    });
    return;
  }
  if (event.type === "error") round.addEvent("error", { "perch.message": event.message });
}

/**
 * What follows a round that was done (task 3.18). It answers `true` when the session is not to be
 * settled, or with what is to happen once the round has let go of the session: another turn can be
 * sent then, and not before. `stop` is somebody who wants no more of it.
 */
export type RoundEndHook = (
  session: CodingSession,
  stop: AbortSignal,
) => Promise<boolean | (() => void)>;

/** Hears what became of the work in a session's worktree, each time it was looked at (ADR-0202). */
export type KeptWorkHook = (session: CodingSession, kept: KeptWork) => Promise<void>;

export class SessionService {
  private readonly rounds = new Map<string, Round>();
  /** Set by the testing loop at boot (task 3.18); nothing happens between rounds without it. */
  private roundEnd: RoundEndHook | null = null;
  /** Set by the board at boot, which says on the item when work is only in its worktree. */
  private workKept: KeptWorkHook | null = null;
  /** What is going on in each worktree, which is one thing at a time (`oneAtATime`). */
  private readonly byWorktree = new Map<string, Promise<unknown>>();
  private readonly pending = new Map<string, PendingPermission>();
  private readonly claims = new Map<string, Claim>();
  /** The ⌘K lanes in use, by project and person: claimed before the lane's session is looked up. */
  private readonly lanes = new Set<string>();
  /** Sessions this process has opened on their engine (engines forget across api restarts). */
  private readonly known = new Map<string, Opened>();
  /** Sessions being opened on theirs, which goes on when whoever asked for it has gone. */
  private readonly opening = new Map<string, Promise<Engine>>();
  /** Sessions whose agent has just been started again without the conversation, and has yet to say so. */
  private readonly forgotten = new Set<string>();
  /** Which MCP servers each session was last told of, and ones it has yet to be (ADR-0204). */
  private readonly told = new Map<string, string>();
  private readonly untold = new Map<string, SessionMcpServer[]>();
  /** What must not turn up in each session's transcript (task 2.13). */
  private readonly secrets = new Map<string, Redaction[]>();
  /** The end of a reply that could still turn out to be one of those (ADR-0196). */
  private readonly held = new Map<string, string>();
  private readonly silenceMs: number;
  private readonly inlineMs: number;
  private readonly awayMs: number;
  private readonly permissionMs: number;

  constructor(
    private readonly deps: SessionDeps,
    options: SessionServiceOptions = {},
  ) {
    this.silenceMs = options.silenceMs ?? 10 * 60_000;
    this.inlineMs = options.inlineMs ?? 60_000;
    this.awayMs = options.awayMs ?? 2 * 60_000;
    this.permissionMs = options.permissionMs ?? 3 * 24 * 60 * 60_000;
  }

  get engines(): EngineRegistry {
    return this.deps.engines;
  }

  get(id: string): Promise<CodingSession | null> {
    return getSession(this.deps.db, id);
  }

  list(workspaceId: string, projectId: string): Promise<CodingSession[]> {
    return listSessions(this.deps.db, workspaceId, projectId);
  }

  /** A session's transcript after a seq (the replay endpoint and a reconnecting client). */
  async events(sessionId: string, afterSeq = 0, limit = 500) {
    const rows = await listEvents(this.deps.db, sessionId, afterSeq, limit);
    return rows.map((row) => ({ seq: row.seq, ts: row.ts, event: row.event as SessionEvent }));
  }

  /** Whether a round is being set up, running, or waiting on a permission for the session right now. */
  running(sessionId: string): boolean {
    return this.claims.get(sessionId)?.what === "turn" || this.rounds.has(sessionId);
  }

  /** The session for one thing alone, or the 409 that says what has it. The caller lets go of it. */
  private claim(session: CodingSession, what: Claim["what"], busy = CLAIMED.turn): Claim {
    const held = this.claims.get(session.id);
    if (held || this.rounds.has(session.id)) {
      const why = held && held.what !== "turn" ? CLAIMED[held.what] : busy;
      throw PerchError.conflict(why, { status: session.status });
    }
    const claim = { what, stop: new AbortController() };
    this.claims.set(session.id, claim);
    return claim;
  }

  /**
   * A runner outlives the api, and so does a round on it. One that an earlier api left was marked
   * interrupted (ADR-0177): nobody follows it, or can answer what it asks, and one that waits for an
   * answer would keep its runner's container up for good (ADR-0205). So a runner that registers is told
   * to stop the rounds this process has none of.
   */
  watchRunners(): Unsubscribe {
    const { bus, registry } = this.deps;
    // Told by the registry itself and not on the bus: a runner that is back sends what its agents
    // say at once, and somebody has to be listening by then.
    const stopWatching = registry.watch({
      attached: (link) => this.runnerBack(link),
      detached: (id) => this.runnerGone(id),
    });
    const off = bus.subscribe("runner.registered", (event) => {
      const link = registry.get(event.payload.runnerId)?.link;
      if (!link) return;
      // Its first heartbeat follows at once, and names the sessions it has.
      const off = link.onNotification((said) => {
        if (said.method !== "runner.heartbeat") return;
        off();
        void this.stopUnfollowed(link, said.params.sessions).catch((error: unknown) => {
          this.deps.log.warn({ err: error, runnerId: link.id }, "old rounds were not looked up");
        });
      });
    });
    return () => {
      stopWatching();
      off();
    };
  }

  /**
   * A session without a round has nothing to stop, and stays open on its runner like the others. One
   * that ended while its runner was away has an agent there that nobody will ask anything again.
   */
  private async stopUnfollowed(link: RunnerLink, sessionIds: readonly string[]): Promise<void> {
    for (const id of sessionIds) {
      const session = await this.get(id);
      if (!session || this.rounds.has(id) || this.claims.has(id)) continue;
      const at = { workspace_id: session.workspaceId, user_id: session.userId, session_id: id };
      const method = session.status === "ended" ? "session.close" : "session.cancel";
      await link.call(method, at).catch((error: unknown) => {
        this.deps.log.warn({ err: error, sessionId: id }, "an old round was not stopped");
      });
    }
  }

  /**
   * A runner's connection dropped. The agents on it go on, and it may be back in a second: what they
   * said is asked for then. A round, one that waits for an answer included, is not kept open for a
   * machine that has gone.
   */
  private runnerGone(runnerId: string): void {
    for (const [id, round] of this.rounds) {
      if (round.runnerId !== runnerId || round.over || round.away) continue;
      round.away = setTimeout(() => {
        this.deps.log.warn({ sessionId: id, runnerId }, "a round's runner did not come back");
        round.ending ??= {
          kind: "failed",
          message: `the runner was disconnected for ${minutes(this.awayMs)}, so the round was given up on`,
        };
        void round.abandon();
      }, this.awayMs);
      round.away.unref?.();
    }
  }

  /** It is back, on a connection of its own: whatever is open on it goes on there. */
  private runnerBack(link: RunnerLink): void {
    for (const [id, opened] of this.known) {
      if (opened.runnerId !== link.id) continue;
      const next = this.deps.engines.resolve(opened.engine.id, { link });
      if (next === opened.engine || !opened.engine.handOver?.(id, next)) continue;
      const round = this.rounds.get(id);
      if (round && round.engine === opened.engine) round.engine = next;
      opened.engine = next;
    }
    for (const round of this.rounds.values()) {
      if (round.runnerId !== link.id || !round.away) continue;
      clearTimeout(round.away);
      round.away = null;
    }
  }

  /** The permission waiting for an answer, when one is. */
  pendingPermission(sessionId: string): PendingPermission | null {
    return this.pending.get(sessionId) ?? null;
  }

  async create(input: CreateSessionInput): Promise<CodingSession> {
    const engineId = input.engine ?? input.project.defaultEngine;
    if (!this.deps.engines.has(engineId)) {
      throw PerchError.validation(`engine ${engineId} is not available`, {
        engine: engineId,
        available: this.deps.engines.ids(),
      });
    }
    // The cli-harness lane (spec §3.3) stays behind its flag until the CLIs' terms are confirmed.
    if (engineId === "cli-harness" && !(await this.deps.flags.isOn("cli_harness"))) {
      throw PerchError.validation("engine cli-harness is behind the cli_harness feature flag", {
        engine: engineId,
        flag: "cli_harness",
      });
    }
    // Which model, and whether it may run here, before anything is made for it.
    const model = await this.modelFor(input);
    await this.allowModel({ ...input, engine: engineId, model }, input.by);
    const link = await projectRunnerLink(this.deps, input.project, input.userId);
    // A worktree of its own, before the row exists: a session that cannot get one has not started
    // (task 3.14). A project that is not a repository has none to give, and says so.
    const session = await this.insert(link, input.project, runsAs(input, link), input.worktree, {
      workspaceId: input.project.workspaceId,
      projectId: input.project.id,
      runnerId: UUID.test(link.id) ? link.id : null,
      userId: input.userId,
      engine: engineId,
      ...(input.agent ? { agent: input.agent } : {}),
      model,
      mode: input.mode ?? "build",
      ...(input.reasoning ? { reasoning: input.reasoning } : {}),
      title: input.title ?? null,
      ...(input.kind ? { kind: input.kind } : {}),
      // Where its cards go, when a mention in a chat is what opened it (task 3.7).
      ...(input.channelId ? { channelId: input.channelId } : {}),
      ...(input.threadRootId ? { threadRootId: input.threadRootId } : {}),
      ...(input.botId ? { botId: input.botId } : {}),
      ...(input.workItemId ? { workItemId: input.workItemId } : {}),
      unattended: input.unattended ?? input.workItemId !== undefined,
    });
    await this.grantConnections(session, link);
    await this.deps.bus.publish(
      "session.created",
      {
        workspaceId: session.workspaceId,
        sessionId: session.id,
        projectId: session.projectId,
        userId: session.userId,
        engine: engineId,
      },
      { ...input.by, topics: this.wide(session) },
    );
    return session;
  }

  /**
   * A session a bot opened over the Bot API (spec §7.3 `sessions.open`; task 2.19). It is the bot's
   * owner's session — a bot is not a person and has no runner of its own — and the row says which
   * bot it is for, which is what keeps it out of its owner's home on a hosted runner (ADR-0196).
   * It runs on the brain the bot was given, as one opened from a chat does.
   */
  async openForBot(
    bot: Pick<Bot, "id" | "ownerId" | "workspaceId" | "spec">,
    project: Project,
    input: { engine?: string; prompt?: string },
  ): Promise<{ id: string; status: string }> {
    const by: ActorContext = { actor: { type: "bot", id: bot.id }, meta: {} };
    const brain = await this.deps.brains.namedBy(bot);
    const session = await this.create({
      project,
      userId: bot.ownerId,
      botId: bot.id,
      ...(brain ? { modelProfileId: brain.id } : {}),
      ...(input.engine ? { engine: input.engine } : {}),
      title: `Opened by a bot`,
      // What it was given to do is the whole of it: nobody is at a keyboard to end the session, and
      // its ending is what the bot waits for. One without a prompt is left for its owner to use.
      unattended: input.prompt !== undefined,
      by,
    });
    if (!input.prompt) return { id: session.id, status: session.status };
    try {
      const sent = await this.sendTurn(session, bot.ownerId, { text: input.prompt }, { by });
      return { id: sent.session.id, status: sent.session.status };
    } catch (error) {
      if (!(error instanceof PerchError)) throw error;
      const fresh = await this.get(session.id);
      return { id: session.id, status: fresh?.status ?? "error" };
    }
  }

  /** A new title. */
  async rename(session: CodingSession, title: string | null): Promise<CodingSession> {
    return (await updateSession(this.deps.db, session.id, { title })) ?? session;
  }

  /** How hard this session thinks from the next round on (task 2.18): its owner's to say. */
  async setReasoning(
    session: CodingSession,
    userId: string,
    reasoning: SessionReasoning,
  ): Promise<CodingSession> {
    requireSessionOwner(session, userId);
    return (await updateSession(this.deps.db, session.id, { reasoning })) ?? session;
  }

  /**
   * A fork (task 1.12, ADR-0078): a new session on the same project, engine, model, and mode with
   * the transcript so far copied in, so the conversation branches from here. The engine's own
   * memory starts fresh on the fork until adapters fork natively. It is the forker's in every way:
   * their runner access, their home, their connections, and a brain they may use (ADR-0196).
   */
  async fork(session: CodingSession, userId: string, by: ActorContext): Promise<CodingSession> {
    this.claim(
      session,
      "fork",
      "a round is running, and a session is forked between rounds; anybody here may stop it, or wait until it ends",
    );
    try {
      return await this.forked(session, userId, by);
    } finally {
      this.claims.delete(session.id);
    }
  }

  private async forked(
    session: CodingSession,
    userId: string,
    by: ActorContext,
  ): Promise<CodingSession> {
    const project = await getProject(this.deps.db, session.workspaceId, session.projectId);
    if (!project) throw PerchError.notFound("project");
    const model = await this.brainForFork(session, userId);
    await this.allowModel({ project, userId, engine: session.engine, model }, by);
    const link = await projectRunnerLink(this.deps, project, userId);
    // It works where the session it copies worked: the checkpoints it inherits are of that
    // directory, and restoring one anywhere else would write it over somebody else's files.
    const fork = await this.insert(link, project, userId, session.worktree, {
      workspaceId: session.workspaceId,
      projectId: session.projectId,
      runnerId: UUID.test(link.id) ? link.id : null,
      userId,
      engine: session.engine,
      agent: session.agent,
      model,
      mode: session.mode,
      reasoning: session.reasoning,
      title: session.title ? `${session.title} (fork)` : null,
      forkedFromId: session.id,
      turns: session.turns,
    });
    await copyEvents(this.deps.db, session.id, fork.id);
    // The checkpoints come along: same project, same commits, so the fork can restore its
    // inherited turns and its next turn checkpoints as turn N+1 (ADR-0079).
    await copyCheckpoints(this.deps.db, session.id, fork.id);
    const fresh = (await getSession(this.deps.db, fork.id)) ?? fork;
    await this.grantConnections(fresh, link);
    await this.deps.bus.publish(
      "session.created",
      {
        workspaceId: fresh.workspaceId,
        sessionId: fresh.id,
        projectId: fresh.projectId,
        userId,
        engine: fresh.engine,
      },
      { ...by, topics: this.wide(fresh) },
    );
    return fresh;
  }

  /**
   * Starts a round: the turn is recorded, the engine answers in the background. Only the session's
   * owner may: the engine runs with their logins, so anybody else forks (ADR-0196).
   *
   * `options.context` is material the engine should read before the turn — today the `@codebase`
   * block (task 2.17, ADR-0110). It never reaches the transcript: what a person sees themselves
   * having said is what they typed.
   *
   * `options.reasoning` is how hard to think for this round (task 2.18); without one the session's
   * own level stands.
   */
  async sendTurn(
    session: CodingSession,
    userId: string,
    turn: UserTurn,
    options: {
      mode?: SessionMode;
      by: ActorContext;
      context?: string;
      reasoning?: SessionReasoning;
    },
  ): Promise<{ seq: number; session: CodingSession }> {
    requireSessionOwner(session, userId);
    if (session.status === "ended") throw ENDED();
    // The slot is claimed before the first await: two turns arriving together both used to pass
    // this check, start two rounds, and leave the survivor untracked (ADR-0165).
    const claim = this.claim(session, "turn");
    let seq: number;
    let updated: CodingSession;
    let round: Round;
    let files: SessionFile[] = [];
    const mode = options.mode ?? session.mode;
    try {
      // As it is now: whoever holds this row may have read it before the session ended.
      const now = (await this.get(session.id)) ?? session;
      if (now.status === "ended") throw ENDED();
      session = now;
      // Asked on every turn: a rule written since the session was opened holds for it too. A
      // refusal leaves the session as it was, so the turn can be sent again once it is allowed.
      await this.allowTurn(session, options.by);
      const said = () => this.recordTurn(session, turn, mode, userId, options.by);
      try {
        await unless(claim, this.engineFor(session, userId));
      } catch (error) {
        // The engine could not be reached or opened: the transcript says so, after what was asked of
        // it, and so does the caller.
        const failure = engineFailure(error);
        await said();
        await this.record(session, { type: "error", message: failure.message }, options.by);
        await this.move(session, "failed", failure.message, options.by);
        throw failure;
      }
      const opened = this.known.get(session.id);
      if (!claim.stop.signal.aborted && opened) {
        files = await this.filesFor(session, turn, opened.takes);
        await unless(claim, this.checkpoint(session, userId, session.turns + 1, options.by));
      }
      seq = await said();
      // Stopped while its agent was being started. That goes on, and is there for the next turn.
      if (claim.stop.signal.aborted || !opened) {
        await this.record(session, { type: "done", stopped: true }, options.by);
        updated = await this.move(session, "stopped", null, options.by);
        if (session.unattended) updated = await this.move(session, "ended", STOPPED, options.by);
        return { seq, session: updated };
      }
      // On the books before the status says so: whatever ends the session from here on finds a round
      // to stop, and this finds that it did (`wasEnded`).
      round = this.newRound(opened, userId);
      round.abandon = () => this.giveUp(session, round);
      this.rounds.set(session.id, round);
      try {
        updated = await this.move(session, "turn", null, options.by);
      } catch (error) {
        this.rounds.delete(session.id);
        throw error;
      }
      if (this.rounds.get(session.id) !== round) updated = (await this.get(session.id)) ?? updated;
      if (updated.status === "ended") {
        this.rounds.delete(session.id);
        await this.forget(session.id);
        throw ENDED();
      }
    } finally {
      this.claims.delete(session.id);
    }
    const input: EngineTurn = {
      ...turn,
      ...(options.context ? { text: `${options.context}\n\n${turn.text}` } : {}),
      ...(files.length > 0 ? { files } : {}),
    };
    const reasoning = options.reasoning ?? session.reasoning;
    void this.runRound(session, round, input, mode, reasoning).catch(async (error: unknown) => {
      this.deps.log.error({ err: error, sessionId: session.id }, "session round crashed");
      // Only a failure before the round's own try/catch can land here (the prelude that reads the
      // project); the round it never began is ended, rather than left "running" for ever.
      await this.end(session, round, { kind: "failed", message: "the round could not start" });
    });
    return { seq, session: updated };
  }

  private newRound(opened: Opened, userId: string): Round {
    return {
      engine: opened.engine,
      userId,
      runnerId: opened.runnerId,
      timer: null,
      giveUp: null,
      away: null,
      ending: null,
      over: false,
      stop: new AbortController(),
      abandon: async () => {},
    };
  }

  /** What somebody asked, on the transcript. Every turn that is there counts, whatever came of it. */
  private async recordTurn(
    session: CodingSession,
    turn: UserTurn,
    mode: SessionMode,
    userId: string,
    by: ActorContext,
  ): Promise<number> {
    const { seq } = await this.record(
      session,
      {
        type: "turn",
        text: turn.text,
        ...(turn.attachments?.length ? { attachments: turn.attachments } : {}),
        mode,
        userId,
      },
      by,
    );
    await updateSession(this.deps.db, session.id, { turns: session.turns + 1 });
    return seq;
  }

  private filesFor(
    session: CodingSession,
    turn: UserTurn,
    takes: readonly SessionFileKind[],
  ): Promise<SessionFile[]> {
    return filesOfTurn(this.deps, {
      workspaceId: session.workspaceId,
      userId: session.userId,
      ids: turn.attachments ?? [],
      takes,
    });
  }

  /**
   * What runs when a round goes quiet, before auto-settle decides (task 3.18). It answers whether
   * something is going to send another turn — the testing loop, when the project's tests failed
   * and the agent has attempts left — because a session that has already ended cannot be told
   * anything.
   */
  onRoundEnd(hook: RoundEndHook): void {
    this.roundEnd = hook;
  }

  /** What hears about the work in a worktree, once it has been committed or has not (ADR-0202). */
  onWorkKept(hook: KeptWorkHook): void {
    this.workKept = hook;
  }

  /** Says what Perch is at with what a round wrote: the session is not free for a turn meanwhile. */
  async busyWith(session: CodingSession, what: string): Promise<void> {
    await this.move(session, "after", what);
  }

  /** Stop and ask a person, with the reason on the row where the inbox and the card read it. */
  async park(session: CodingSession, why: string): Promise<CodingSession> {
    return this.move(session, "parked", why);
  }

  /** End a session nothing is going to send another turn to (task 3.18's failure path). */
  async settle(session: CodingSession, said: string | null = null): Promise<void> {
    const fresh = await getSession(this.deps.db, session.id);
    if (!fresh) return;
    const over = fresh.status === "running" && this.rounds.get(fresh.id)?.over === true;
    if (over || fresh.status === "idle") await this.move(fresh, "ended", said);
  }

  /**
   * End a session that has no round whose end would do it: one that failed, once another has taken
   * over what it was doing, or one that waits for a person who has closed its item instead.
   */
  async finish(session: CodingSession): Promise<void> {
    const fresh = await getSession(this.deps.db, session.id);
    if (fresh && !this.rounds.has(fresh.id)) await this.move(fresh, "ended");
  }

  /**
   * The person whose answer this session's prompts wait for, or null when anybody in the thread it
   * was opened from may answer: a bot's session on a hosted runner runs as the bot, so an answer
   * there acts with nobody's logins (ADR-0196). A runner that cannot be asked leaves it with the
   * owner.
   */
  async waitsFor(session: CodingSession): Promise<string | null> {
    if (!session.botId || !session.channelId) return session.userId;
    try {
      const { link } = await this.linkFor(session, session.userId, { start: false });
      return runsAs(session, link) === session.userId ? session.userId : null;
    } catch {
      return session.userId;
    }
  }

  /**
   * Answers the permission a round is parked on. `inThread` is an answer given on the card in the
   * chat a bot's session was opened from, by somebody who may write there; every other door — the
   * pane, the inbox, an api token — is the owner's.
   */
  async respondPermission(
    session: CodingSession,
    permissionId: string,
    answer: PermissionAnswer,
    userId: string,
    by: ActorContext,
    options: { inThread?: boolean } = {},
  ): Promise<CodingSession> {
    if (!options.inThread || (await this.waitsFor(session)) !== null) {
      requireSessionOwner(session, userId);
    }
    const pending = this.pending.get(session.id);
    const round = this.rounds.get(session.id);
    if (!pending || pending.id !== permissionId || !round) throw PerchError.notFound("permission");
    // Back to running before the engine moves on, so the round's own updates always land later.
    this.pending.delete(session.id);
    const running = await this.move(session, "answered", null, by);
    try {
      await round.engine.respondPermission(session.id, permissionId, answer, userId);
    } catch (error) {
      // Stopped meanwhile, or given up on: then there is nothing left to ask.
      if (!round.ending && !round.over) {
        this.pending.set(session.id, pending);
        await this.move(session, "asked", null, by);
      }
      throw engineFailure(error);
    }
    this.armSilence(session, round);
    await this.deps.bus.publish(
      "session.permission_answered",
      { workspaceId: session.workspaceId, sessionId: session.id, permissionId, answer, userId },
      { ...by, topics: this.wide(session) },
    );
    return running;
  }

  /**
   * Stops what the session is at: its round, the agent being started for one, or the tests that
   * follow it. It is `stopped` within seconds, whatever its engine does about it. Any member may:
   * stopping an agent gives nobody anything of its owner's.
   */
  async cancel(session: CodingSession): Promise<{ cancelled: boolean }> {
    // The round first: once there is one, nobody asks the claim it was made under any more.
    const round = this.rounds.get(session.id);
    if (round) {
      await this.interrupt(session, round, { kind: "stopped" });
      return { cancelled: true };
    }
    const claim = this.claims.get(session.id);
    if (claim?.what !== "turn") return { cancelled: false };
    claim.stop.abort();
    return { cancelled: true };
  }

  /**
   * Tells a round's engine to stop, and says what the round is then to end as. An engine that hangs,
   * or cannot be told because its runner has gone, is not waited for longer than `GIVE_UP_MS`.
   */
  private async interrupt(session: CodingSession, round: Round, why: Outcome): Promise<void> {
    if (round.ending?.kind !== "stopped") round.ending = why;
    // A permission the round was stopped on is moot once it is cancelled (the engine answers it
    // no). Left in place it held an unattended session at `idle` for ever: auto-settle waits for
    // nobody to owe an answer (A-sm-24).
    this.pending.delete(session.id);
    if (round.timer) clearTimeout(round.timer);
    round.timer = null;
    round.stop.abort();
    if (round.over) return;
    round.giveUp ??= setTimeout(() => void round.abandon(), GIVE_UP_MS);
    try {
      await atMost(GIVE_UP_MS, round.engine.cancel(session.id));
    } catch (error) {
      this.deps.log.warn({ err: error, sessionId: session.id }, "cancel did not reach the engine");
      await round.abandon();
    }
  }

  /**
   * A session whose row was ended from outside its own rounds, because the bot it was for is gone
   * (`deleteBot`, ADR-0196). The round it may be in is off the books before its engine is told to
   * stop, so nothing it still says is the session's; then the transcript says why, and everybody
   * watching hears that it ended.
   */
  async wasEnded(session: CodingSession, why: string, by: ActorContext): Promise<void> {
    const round = this.rounds.get(session.id);
    this.rounds.delete(session.id);
    this.claims.get(session.id)?.stop.abort();
    if (round) {
      round.ending = { kind: "stopped" };
      round.over = true;
      quiet(round);
      round.stop.abort();
      await atMost(GIVE_UP_MS, round.engine.cancel(session.id)).catch((error: unknown) => {
        this.deps.log.warn(
          { err: error, sessionId: session.id },
          "cancel did not reach the engine",
        );
      });
    }
    await this.record(session, { type: "error", message: why }, by);
    await this.forget(session.id);
    await this.announce(session, "ended", by);
  }

  /** What Perch did with a session's work once its round was over, beside what the agent did. */
  async did(session: CodingSession, name: string, output: string): Promise<void> {
    const id = `perch-${crypto.randomUUID()}`;
    await this.record(session, { type: "tool_call", id, name, args: {} });
    await this.record(session, { type: "tool_result", id, output });
  }

  /**
   * The same, when it could not be done: the transcript and the row say why, and the session is
   * left where its owner can say what to do about it.
   */
  async fellShort(session: CodingSession, why: string): Promise<void> {
    await this.record(session, { type: "error", message: why });
    await this.move(session, "failed", why);
  }

  checkpoints(session: CodingSession): Promise<SessionCheckpoint[]> {
    return listCheckpoints(this.deps.db, session.id);
  }

  /**
   * The diff of one turn (its checkpoint to the next one, or to the tree as it is now) or of the
   * whole session (the first checkpoint to now). Without a checkpoint there is nothing to show.
   */
  async diff(session: CodingSession, userId: string, turn: number | null): Promise<SessionDiff> {
    const checkpoints = await listCheckpoints(this.deps.db, session.id);
    const base = turn === null ? checkpoints[0] : checkpoints.find((c) => c.turn === turn);
    if (!base) {
      if (turn === null)
        return { turn: null, fromTurn: 0, toTurn: null, files: [], truncated: false };
      throw PerchError.notFound("checkpoint", { turn });
    }
    const next = turn === null ? undefined : checkpoints.find((c) => c.turn > turn);
    const { link } = await this.linkFor(session, userId);
    const raw = await runnerCall(link, "git.diff", {
      workspace_id: session.workspaceId,
      user_id: userId,
      project: session.projectId,
      ref: base.gitRef,
      ...(next ? { to: next.gitRef } : {}),
      ...inWorktree(session),
      cut: true,
    });
    const result = gitDiffResultSchema.parse(raw);
    return {
      turn,
      fromTurn: base.turn,
      toTurn: next?.turn ?? null,
      files: result.patches,
      truncated: result.truncated ?? false,
    };
  }

  /**
   * Answers on hunks: an accept is a review decision (the edit is already in the tree), a reject
   * reverse-applies that hunk on the runner. Rejects go out as one patch, so all land or none.
   */
  async applyDecisions(
    session: CodingSession,
    userId: string,
    turn: number | null,
    decisions: DiffDecision[],
    by: ActorContext,
  ): Promise<{ files: string[] }> {
    requireSessionOwner(session, userId);
    this.claim(
      session,
      "decisions",
      "stop the running round, or wait until it ends, before changing its diff",
    );
    try {
      return await this.takeBack(session, userId, turn, decisions, by);
    } finally {
      this.claims.delete(session.id);
    }
  }

  private async takeBack(
    session: CodingSession,
    userId: string,
    turn: number | null,
    decisions: DiffDecision[],
    by: ActorContext,
  ): Promise<{ files: string[] }> {
    const rejects = decisions.filter((d) => d.action === "reject");
    if (rejects.length === 0) return { files: [] };
    const current = await this.diff(session, userId, turn);
    const chosen = new Map<string, { patch: string; hunks: number[] }>();
    for (const decision of rejects) {
      const file = current.files.find((f) => f.path === decision.path);
      if (!file) {
        throw PerchError.conflict(`no changes in ${decision.path} any more`, {
          path: decision.path,
        });
      }
      const hunk = parseHunks(file.patch).hunks[decision.hunk];
      if (!hunk || (decision.header !== undefined && decision.header !== hunk.header)) {
        throw PerchError.conflict(`the diff of ${decision.path} changed; reload it`, {
          path: decision.path,
          hunk: decision.hunk,
        });
      }
      const entry = chosen.get(decision.path) ?? { patch: file.patch, hunks: [] };
      entry.hunks.push(decision.hunk);
      chosen.set(decision.path, entry);
    }
    const patch = [...chosen.values()].map((e) => selectHunks(e.patch, e.hunks)).join("");
    const { link } = await this.linkFor(session, userId);
    const raw = await runnerCall(link, "git.apply", {
      workspace_id: session.workspaceId,
      user_id: userId,
      project: session.projectId,
      patch,
      reverse: true,
      ...inWorktree(session),
    });
    const { files } = gitApplyResultSchema.parse(raw);
    await this.deps.bus.publish(
      "diff.applied",
      {
        workspaceId: session.workspaceId,
        sessionId: session.id,
        ...(turn !== null ? { turn } : {}),
        files,
      },
      { ...by, topics: this.wide(session) },
    );
    return { files };
  }

  /** The project goes back to before `turn`; the transcript records it (spec §7.7 checkpoint.restored). */
  async restore(
    session: CodingSession,
    userId: string,
    turn: number,
    by: ActorContext,
  ): Promise<{ turn: number; gitRef: string; files: string[] }> {
    requireSessionOwner(session, userId);
    this.claim(
      session,
      "restore",
      "stop the running round, or wait until it ends, before restoring",
    );
    try {
      return await this.putBack(session, userId, turn, by);
    } finally {
      this.claims.delete(session.id);
    }
  }

  private async putBack(
    session: CodingSession,
    userId: string,
    turn: number,
    by: ActorContext,
  ): Promise<{ turn: number; gitRef: string; files: string[] }> {
    const row = await getCheckpoint(this.deps.db, session.id, turn);
    if (!row) throw PerchError.notFound("checkpoint", { turn });
    const { link } = await this.linkFor(session, userId);
    const raw = await runnerCall(link, "session.restore", {
      workspace_id: session.workspaceId,
      user_id: userId,
      session_id: session.id,
      turn,
      project: session.projectId,
      // The commit itself: a fork's checkpoints were taken under the session it copied, so the
      // runner must not have to find them by a ref named after this session (ADR-0079).
      git_ref: row.gitRef,
      ...inWorktree(session),
    });
    const { git_ref, files } = sessionRestoreResultSchema.parse(raw);
    await this.record(session, { type: "restore", turn, gitRef: git_ref, userId }, by);
    return { turn, gitRef: git_ref, files };
  }

  /**
   * ⌘K in the editor (task 1.14): one round on this person's inline session for the project, whose
   * reply is the replacement for a selection. The agent never writes the file — the editor does,
   * once the person accepts — so a permission it asks for mid-round is refused and the round goes
   * on. An empty reply is not an error: the editor says there was nothing to put there.
   */
  async inlineEdit(input: InlineEditInput): Promise<{ replacement: string; sessionId: string }> {
    const { text, sessionId } = await this.inlineRound(input, inlineEditPrompt(input));
    return { replacement: proposedCode(text), sessionId };
  }

  /**
   * A commit message drafted from a diff (spec §5.1 "AI commit message"; task 1.20). The same lane
   * as ⌘K: one prompt, one answer, nobody watching — so it never opens a session pane and never
   * asks for a permission.
   */
  async commitMessage(input: {
    project: Project;
    userId: string;
    diff: string;
    engine?: string;
    by: ActorContext;
  }): Promise<{ message: string; sessionId: string }> {
    const { text, sessionId } = await this.inlineRound(input, commitMessagePrompt(input.diff));
    return { message: cleanCommitMessage(text), sessionId };
  }

  /** One round on the project's inline session: the prompt in, the agent's whole answer out. */
  private async inlineRound(
    input: { project: Project; userId: string; engine?: string; by: ActorContext },
    prompt: string,
  ): Promise<{ text: string; sessionId: string }> {
    // Claimed by whose lane it is and not by its session, which there may not be yet: two first uses
    // together each made one.
    const lane = `${input.project.id} ${input.userId}`;
    if (this.lanes.has(lane)) {
      throw PerchError.conflict("an inline edit is already running on this project");
    }
    this.lanes.add(lane);
    try {
      return await this.inLane(await this.inlineSession(input), input, prompt);
    } finally {
      this.lanes.delete(lane);
    }
  }

  /**
   * A person is waiting for this one, so it is not waited for as a round in the pane is: not for
   * longer than `inlineMs` without a word, the agent's start included, nor than twice that in all.
   */
  private async inLane(
    session: CodingSession,
    input: { userId: string; by: ActorContext },
    prompt: string,
  ): Promise<{ text: string; sessionId: string }> {
    const claim = this.claim(session, "turn", "an inline edit is already running on this project");
    const latest = Date.now() + 2 * this.inlineMs;
    const slow = new PerchError("upstream_failed", "the agent did not answer in time");
    let round: Round;
    let gone: Promise<void>;
    try {
      const waiting = setTimeout(() => claim.stop.abort(), this.inlineMs);
      try {
        await this.allowTurn(session, input.by);
        await unless(claim, this.engineFor(session, input.userId));
      } catch (error) {
        const failure = engineFailure(error);
        // What the policy says no to has not failed: the lane is as it was.
        if (failure.code !== "policy_violation") {
          await this.move(session, "failed", failure.message, input.by);
        }
        throw failure;
      } finally {
        clearTimeout(waiting);
      }
      const opened = this.known.get(session.id);
      if (claim.stop.signal.aborted || !opened) {
        await this.move(session, "failed", slow.message, input.by);
        throw slow;
      }
      const turn = { text: prompt };
      await this.recordTurn(session, turn, session.mode, input.userId, input.by);
      round = this.newRound(opened, input.userId);
      const mine = round;
      gone = new Promise((resolve) => {
        mine.abandon = async () => {
          resolve();
          await this.letGoOf(session.id);
        };
      });
      this.rounds.set(session.id, round);
      await this.move(session, "turn", null, input.by);
    } finally {
      this.claims.delete(session.id);
    }
    const arm = () => {
      if (round.ending) return;
      if (round.timer) clearTimeout(round.timer);
      round.timer = setTimeout(
        () => {
          this.deps.log.warn({ sessionId: session.id }, "inline edit took too long; cancelling");
          void this.interrupt(session, round, { kind: "failed", message: slow.message });
        },
        Math.max(0, Math.min(this.inlineMs, latest - Date.now())),
      );
      round.timer.unref?.();
    };
    let text = "";
    const reading = async () => {
      const options = { mode: session.mode, userId: input.userId };
      for await (const event of this.play(session, round, { text: prompt }, options)) {
        if (this.rounds.get(session.id) !== round || event.type === "done") return;
        if (event.type === "error") throw new PerchError("upstream_failed", event.message);
        if (event.type === "text") {
          await this.hear(session, event.delta);
          text += event.delta;
        } else {
          await this.record(session, event);
        }
        if (event.type === "permission") {
          // Nobody is watching this round, and the edit belongs in the buffer, not on disk.
          await round.engine.respondPermission(session.id, event.id, "deny", input.userId);
        } else if (event.type === "usage" && event.costUsd > 0) {
          await addCost(this.deps.db, session.id, event.costUsd);
        }
        arm();
      }
    };
    try {
      arm();
      await Promise.race([reading(), gone]);
      if (round.ending) throw slow;
      await this.record(session, { type: "done" });
      await this.move(session, "finished", null, input.by);
      return { text, sessionId: session.id };
    } catch (error) {
      const failure = round.ending ? slow : engineFailure(error);
      await this.record(session, { type: "error", message: failure.message }, input.by);
      await this.move(session, "failed", failure.message, input.by);
      throw failure;
    } finally {
      quiet(round);
      round.over = true;
      if (this.rounds.get(session.id) === round) this.rounds.delete(session.id);
    }
  }

  /** The project's inline session for this person, opened the first time ⌘K is used. */
  private async inlineSession(input: {
    project: Project;
    userId: string;
    engine?: string;
    by: ActorContext;
  }): Promise<CodingSession> {
    const existing = await findInlineSession(this.deps.db, input.project.id, input.userId);
    if (existing) return existing;
    return this.create({
      project: input.project,
      userId: input.userId,
      kind: "inline",
      title: "Inline edits",
      ...(input.engine ? { engine: input.engine } : { engine: await this.inlineEngine(input) }),
      by: input.by,
    });
  }

  /**
   * ⌘K has no engine picker, so the inline lane opens on one the project's runner actually has:
   * the project's default when the runner reports it (or reports none), else the first it does.
   */
  private async inlineEngine(input: { project: Project; userId: string }): Promise<string> {
    const fallback = input.project.defaultEngine;
    try {
      const link = await projectRunnerLink(this.deps, input.project, input.userId);
      const engines = link.info.capabilities.engines;
      if (!Array.isArray(engines) || engines.length === 0) return fallback;
      const available = engines.filter((id): id is string => typeof id === "string");
      if (available.includes(fallback)) return fallback;
      return available.find((id) => this.deps.engines.has(id)) ?? fallback;
    } catch {
      // The runner is not there; create() will say so in the language of the api.
      return fallback;
    }
  }

  close(): void {
    for (const round of this.rounds.values()) quiet(round);
  }

  private wide(session: CodingSession): string[] {
    // An inline session carries someone's selection through its turns, so it stays off the
    // workspace topic: the editor is the only audience (ADR-0080).
    return session.kind === "inline"
      ? [`session:${session.id}`]
      : [`session:${session.id}`, `ws:${session.workspaceId}`];
  }

  /**
   * Which brain a new session runs on (task 1.15): the profile the caller named, else the
   * workspace's default for code, else whatever the engine is configured with.
   */
  private async brainFor(input: CreateSessionInput): Promise<ModelRef> {
    const workspaceId = input.project.workspaceId;
    const named = input.modelProfileId
      ? await this.deps.brains.profileFor(workspaceId, input.modelProfileId)
      : null;
    if (input.modelProfileId && !named) throw PerchError.notFound("model profile");
    const profile = named ?? (await this.deps.brains.defaultFor(workspaceId, "code"));
    if (!profile) return ENGINE_DEFAULT_MODEL;
    return { provider: profile.provider, modelId: profile.modelId, profileId: profile.id };
  }

  /**
   * The model a new session was asked to run on. One that names a brain beside it has to be that
   * brain's: the brain's key is what the engine gets, so a model said to be something else would
   * be asked about under the wrong name.
   */
  private async modelFor(input: CreateSessionInput): Promise<ModelRef> {
    if (!input.model) return this.brainFor(input);
    const { profileId, provider, modelId } = input.model;
    if (!profileId) return input.model;
    const profile = await this.deps.brains.profileFor(input.project.workspaceId, profileId);
    if (!profile) throw PerchError.notFound("model profile");
    if (profile.provider !== provider || profile.modelId !== modelId) {
      throw PerchError.validation(
        `${profile.name} runs ${profile.provider}/${profile.modelId}, not ${provider}/${modelId}`,
        { field: "model" },
      );
    }
    return input.model;
  }

  /**
   * Whether this model may run here (spec §5.7 "per-channel and per-project model allow-lists";
   * ADR-0196): on this project, and in the channel the session answers in when it has one. A
   * refusal is the policy's 451 and one `policy.violation`. A session on the engine's own choice is
   * `engine/default`: Perch does not know what that is, and an allow-list that does not name it
   * says no. An agent with a sign-in of its own, on a brain that hands it no key, is asked about as
   * both, and the brain's name on the list is not a word for the second.
   */
  private async allowModel(
    input: {
      project: Project;
      engine: string;
      model: ModelRef;
      userId: string;
      botId?: string | null | undefined;
      channelId?: string | null | undefined;
    },
    by: ActorContext,
  ): Promise<void> {
    const { project, model } = input;
    const profile = model.profileId
      ? await this.deps.brains.profileFor(project.workspaceId, model.profileId)
      : null;
    const channel = input.channelId ? await getChannel(this.deps.db, input.channelId) : null;
    const asked = new Map([[refOf(model), profile?.name]]);
    const ownLogin = refOf(ENGINE_DEFAULT_MODEL);
    if (
      SIGNS_ITSELF_IN.has(input.engine) &&
      !asked.has(ownLogin) &&
      !(profile && (await this.deps.brains.handsKey(profile)))
    ) {
      asked.set(ownLogin, undefined);
    }
    for (const [ref, brain] of asked) {
      await this.deps.policy.enforce(
        {
          workspaceId: project.workspaceId,
          project,
          subject: input.botId
            ? { type: "bot", id: input.botId }
            : { type: "user", id: input.userId },
        },
        {
          kind: "model",
          ref,
          project: project.key,
          ...(brain ? { profile: brain } : {}),
          ...(channel?.name ? { channel: channel.name, channelId: channel.id } : {}),
        },
        by,
      );
    }
  }

  /** The same, for one more turn on a session that is already open. */
  private async allowTurn(session: CodingSession, by: ActorContext): Promise<void> {
    const project = await getProject(this.deps.db, session.workspaceId, session.projectId);
    if (!project) throw PerchError.notFound("project");
    const model = {
      provider: session.modelProvider,
      modelId: session.modelId,
      ...(session.modelProfileId ? { profileId: session.modelProfileId } : {}),
    };
    const { engine, userId, botId, channelId } = session;
    await this.allowModel({ project, engine, model, userId, botId, channelId }, by);
  }

  /**
   * The brain a fork runs on: the session's, unless its key is one person's and they are not the
   * one forking. A session cannot change its brain, so carrying that one over would make a fork
   * that never takes a turn; it gets what a new session of theirs would.
   */
  private async brainForFork(session: CodingSession, userId: string): Promise<ModelRef> {
    const { brains } = this.deps;
    const own = session.modelProfileId
      ? await brains.profileFor(session.workspaceId, session.modelProfileId)
      : null;
    if (own && !(await brains.usable(own, userId))) {
      const shared = await brains.defaultFor(session.workspaceId, "code");
      if (!shared || !(await brains.usable(shared, userId))) return ENGINE_DEFAULT_MODEL;
      return { provider: shared.provider, modelId: shared.modelId, profileId: shared.id };
    }
    return {
      provider: session.modelProvider,
      modelId: session.modelId,
      ...(session.modelProfileId ? { profileId: session.modelProfileId } : {}),
    };
  }

  /** `{env}` for the engine when the session runs on a brain with a credential; `{}` otherwise. */
  /**
   * The MCP servers this session may reach (spec §7.5; task 1.17), as it is now: asked on every
   * turn. A failure here costs the session its tools, not its turn: an agent that cannot list a
   * provider's issues is still an agent. It answers null then, which is not the same as none. The
   * inline lane has none: nobody watches it, and it is asked for words.
   */
  private async mcpServers(
    session: CodingSession,
    link: RunnerLink,
  ): Promise<SessionMcpServer[] | null> {
    if (session.kind === "inline") return [];
    try {
      const servers = await this.deps.mcp.serversFor({
        workspaceId: session.workspaceId,
        userId: runsAs(session, link),
        sessionId: session.id,
        local: isInProcess(link),
      });
      return [...servers, ...(await this.eyes(session))];
    } catch (error) {
      this.deps.log.warn({ err: error, sessionId: session.id }, "mcp servers unavailable");
      return null;
    }
  }

  /** What an open session is to be told of with its next turn, handed out once. */
  private newServers(sessionId: string): { mcpServers?: SessionMcpServer[] } {
    const mcpServers = this.untold.get(sessionId);
    this.untold.delete(sessionId);
    return mcpServers ? { mcpServers } : {};
  }

  /**
   * The agent's eyes (spec §5.6 "@playwright/mcp in the runner attached to sessions when a preview
   * is open"; task 3.21, ADR-0139). A browser has to be where the page is, so this one is spawned
   * on the runner rather than served over HTTP.
   *
   * Only while the project's own preview is actually serving — the port `.perch/project.json`
   * names, with something on it. Any-port-is-up would be wrong twice over: a runner has other
   * things listening, and Perch would not know which of them is the page. A browser attached to a
   * session with nothing to look at is a process and a context window spent on nothing, and an
   * agent offered tools that cannot work is an agent that will try them.
   */
  private async eyes(session: CodingSession): Promise<SessionMcpServer[]> {
    const command = this.deps.playwrightMcp?.trim();
    if (!command || !this.deps.previews) return [];
    const project = await getProject(this.deps.db, session.workspaceId, session.projectId);
    if (!project) return [];
    // A configured port that nothing is serving yet is the Start button, and not a page.
    if (this.deps.previews.servingPort(project, session.userId) === undefined) return [];
    const [head, ...args] = command.split(/\s+/).filter(Boolean);
    if (!head) return [];
    return [{ name: "playwright", command: head, ...(args.length > 0 ? { args } : {}) }];
  }

  /**
   * Grants a fresh session its owner's own connections (ADR-0083); never fatal to the session. One
   * that runs as a bot gets none of a person's: what the bot was granted is what it has (ADR-0196).
   */
  private async grantConnections(session: CodingSession, link: RunnerLink): Promise<void> {
    if (runsAs(session, link) !== session.userId) return;
    try {
      await this.deps.mcp.grantSession({
        workspaceId: session.workspaceId,
        userId: session.userId,
        sessionId: session.id,
      });
    } catch (error) {
      this.deps.log.warn(
        { err: error, sessionId: session.id },
        "session connection grants skipped",
      );
    }
  }

  private async engineEnv(
    session: CodingSession,
    userId: string,
  ): Promise<{ env?: Record<string, string> }> {
    // The project's own environment first (spec §5.7 "injected into runner, previews, sessions"),
    // then the model's credential, which a project variable must not be able to stand in for, or
    // send anywhere else (ADR-0196).
    const project = await getProject(this.deps.db, session.workspaceId, session.projectId);
    const own = project
      ? await envBesideCredentials({ db: this.deps.db, vault: this.deps.vault }, project)
      : {};
    const profile = session.modelProfileId
      ? await this.deps.brains.profileFor(session.workspaceId, session.modelProfileId)
      : null;
    if (profile) await this.deps.brains.standing(profile);
    if (profile && userId !== session.userId && !(await this.deps.brains.usable(profile, userId))) {
      throw PerchError.validation(
        `a bot's session runs as the bot on a hosted runner, and the key behind ${profile.name} is one person's. The bot's owner can name a brain on a workspace key in its spec (brain.profile), or an admin can make one the default for code.`,
        { profile: profile.name },
      );
    }
    const credential = profile ? await this.deps.brains.engineEnv(profile, userId) : {};
    const env = { ...own, ...credential };
    return Object.keys(env).length > 0 ? { env } : {};
  }

  /**
   * What must not turn up in this session's transcript (spec §5.7 "never into a model context";
   * task 2.13): the project's own secrets, and everything else that went into the engine's
   * environment — the brain's credential above all (AGENTS.md §1.6: an API key never reaches a
   * model context, and an agent asked to print its environment would put it in one). Read when
   * the engine is made, which is before any event can arrive, and again when it has to be made
   * again: it is then given the environment as it is now, and what it had before still counts.
   */
  private async secretsFor(
    session: CodingSession,
    injected: Record<string, string> = {},
  ): Promise<Redaction[]> {
    const found = this.secrets.get(session.id);
    if (found && this.known.has(session.id)) return found;
    const project = await getProject(this.deps.db, session.workspaceId, session.projectId);
    const secrets = project
      ? await secretsOf({ db: this.deps.db, vault: this.deps.vault }, project)
      : [];
    // By value: a project may have a key of its own under the name of the brain's (ADR-0103), and
    // then both are secrets.
    const known = new Set(secrets.map((one) => one.value));
    for (const [key, value] of Object.entries(injected)) {
      if (value && !known.has(value)) secrets.push({ key, value });
    }
    const current = new Set(secrets.map((one) => one.value));
    secrets.push(...(found ?? []).filter((one) => !current.has(one.value)));
    this.secrets.set(session.id, secrets);
    return secrets;
  }

  /**
   * A session's row, and before it the worktree it is to work in, when it has one. Both in one turn
   * of that worktree's, so that whoever is taking the directory away has either finished, and it is
   * made again, or sees that somebody has it.
   */
  private insert(
    link: RunnerLink,
    project: Project,
    userId: string,
    branch: string | null | undefined,
    values: Parameters<typeof insertSession>[1],
  ): Promise<CodingSession> {
    if (!branch) return insertSession(this.deps.db, values);
    return this.oneAtATime(project.id, branch, async () => {
      const made = await this.worktree(link, project, userId, branch);
      return insertSession(this.deps.db, {
        ...values,
        worktree: made.branch,
        branch: made.branch,
      });
    });
  }

  /**
   * One thing at a time in each worktree: two looks at one are two `git commit`s in one directory,
   * and one while it is being removed would say of work that is safe that it may be lost.
   */
  private async oneAtATime<T>(
    projectId: string,
    branch: string,
    run: () => Promise<T>,
  ): Promise<T> {
    const key = `${projectId} ${branch}`;
    const mine = (this.byWorktree.get(key) ?? Promise.resolve()).then(run);
    const over = mine.catch(() => undefined);
    this.byWorktree.set(key, over);
    try {
      return await mine;
    } finally {
      if (this.byWorktree.get(key) === over) this.byWorktree.delete(key);
    }
  }

  /**
   * A git worktree for one session (spec §7.6 `worktree.create`; task 3.14). The runner puts it
   * beside the project at `<project>.worktrees/<branch>`, on a branch made from the default one,
   * so two agents on the same repository are editing two different directories.
   */
  private async worktree(
    link: RunnerLink,
    project: Project,
    userId: string,
    branch: string,
  ): Promise<{ path: string; branch: string }> {
    try {
      const raw = await runnerCall(link, "worktree.create", {
        workspace_id: project.workspaceId,
        user_id: userId,
        project: project.id,
        branch,
        base: project.defaultBranch,
      });
      return worktreeCreateResultSchema.parse(raw);
    } catch (error) {
      throw runnerError(error);
    }
  }

  /** Commits what is in a session's worktree and on no branch (ADR-0202), and says how that went. */
  async keepWork(session: CodingSession): Promise<KeptWork> {
    const branch = session.worktree;
    if (!branch) return { kind: "nothing" };
    return this.oneAtATime(session.projectId, branch, () => this.look(session, branch));
  }

  private async look(session: CodingSession, branch: string): Promise<KeptWork> {
    let kept: KeptWork;
    try {
      const { project, link } = await this.linkFor(session, session.userId);
      kept = await keepWork(this.deps, { session, project, link });
    } catch (error) {
      // The runner is away, or the project is being set up: nothing was looked at, so nothing is
      // known about what is there.
      this.deps.log.warn({ err: error, sessionId: session.id }, "a worktree was not looked at");
      kept = leftBy(error, session.projectId, branch);
    }
    await this.workKept?.(session, kept);
    return kept;
  }

  /**
   * Give a worktree back once nobody is working in it (task 3.14). What is only in it is committed
   * first; when that cannot be done the directory is kept, and the runner refuses to remove it
   * anyway (ADR-0202). Answers whether it went.
   */
  async dropWorktree(session: CodingSession, userId: string): Promise<boolean> {
    const branch = session.worktree;
    if (!branch) return false;
    const there = () => sessionsIn(this.deps.db, session.projectId, branch);
    const known = new Set((await there()).map((one) => one.id));
    return this.oneAtATime(session.projectId, branch, async () => {
      // Opened again and handed to somebody while this waited for its turn: it is theirs now.
      if ((await there()).some((one) => !known.has(one.id))) return false;
      if ((await this.look(session, branch)).kind === "left") return false;
      try {
        const { project, link } = await this.linkFor(session, userId);
        const raw = await runnerCall(link, "worktree.remove", {
          workspace_id: project.workspaceId,
          user_id: userId,
          project: project.id,
          branch,
        });
        return worktreeRemoveResultSchema.parse(raw).removed;
      } catch (error) {
        this.deps.log.warn(
          { err: error, sessionId: session.id, worktree: branch },
          "a worktree could not be removed",
        );
        await this.workKept?.(session, leftBy(error, session.projectId, branch));
        return false;
      }
    });
  }

  private async linkFor(
    session: CodingSession,
    userId: string,
    options: RunnerLinkOptions = {},
  ): Promise<{ project: Project; link: RunnerLink }> {
    const project = await getProject(this.deps.db, session.workspaceId, session.projectId);
    if (!project) throw PerchError.notFound("project");
    return { project, link: await projectRunnerLink(this.deps, project, userId, options) };
  }

  /**
   * Before a turn runs: the working tree as it is, so the turn has a diff and a restore point
   * (task 1.13). Best effort: a project that is not a repository still takes turns.
   */
  private async checkpoint(
    session: CodingSession,
    userId: string,
    turn: number,
    by: ActorContext,
  ): Promise<void> {
    try {
      const { link } = await this.linkFor(session, userId);
      const raw = await runnerCall(link, "session.checkpoint", {
        workspace_id: session.workspaceId,
        user_id: runsAs(session, link),
        session_id: session.id,
        turn,
        project: session.projectId,
        ...inWorktree(session),
      });
      const { git_ref } = sessionCheckpointResultSchema.parse(raw);
      await upsertCheckpoint(this.deps.db, { sessionId: session.id, turn, gitRef: git_ref });
      await this.deps.bus.publish(
        "checkpoint.created",
        { workspaceId: session.workspaceId, sessionId: session.id, turn, gitRef: git_ref },
        { ...by, topics: this.wide(session) },
      );
    } catch (error) {
      this.deps.log.warn({ err: error, sessionId: session.id, turn }, "checkpoint skipped");
    }
  }

  /**
   * The session's engine, with the session open on it. Opening one can take minutes, and goes on when
   * whoever asked has stopped waiting; the next one to ask waits for the same.
   */
  private async engineFor(session: CodingSession, userId: string): Promise<Engine> {
    const going = this.opening.get(session.id);
    if (going) return going;
    const opening = this.openOn(session, userId).finally(() => this.opening.delete(session.id));
    this.opening.set(session.id, opening);
    return opening;
  }

  private async openOn(session: CodingSession, userId: string): Promise<Engine> {
    const { link } = await this.linkFor(session, userId);
    const as = runsAs(session, link);
    let engine: Engine;
    try {
      engine = this.deps.engines.resolve(session.engine, { link });
    } catch (error) {
      throw engineFailure(error);
    }
    // Open on another connection, that did not hand it on: the project's runner was set up again as
    // a new one, and what the session had is on a machine nobody asks any more.
    const held = this.known.get(session.id);
    if (held && held.engine !== engine) await this.letGoOf(session.id);
    // The credential goes into the engine's environment and nowhere else (AGENTS.md §1.6) — and
    // so it is on the list of what the transcript may not carry, before the engine can say a word.
    const injected = await this.engineEnv(session, as);
    const secrets = await this.secretsFor(session, injected.env ?? {});
    // Tools, without tokens: each server is Perch's gateway, each bearer Perch's own.
    const servers = await this.mcpServers(session, link);
    const which = whichServers(servers ?? []);
    const open = this.known.has(session.id);
    const changed = open ? servers !== null && which !== this.told.get(session.id) : true;
    if (changed) {
      // Whoever reads a bearer in the transcript could act through this session's connections, so
      // they are on the same list.
      for (const server of servers ?? []) {
        if ("token" in server) secrets.push({ key: "PERCH_GATEWAY_TOKEN", value: server.token });
      }
    }
    if (open && changed) this.untold.set(session.id, servers ?? []);
    if (!open) {
      this.untold.delete(session.id);
      // As it is now: the round before this one may have been the first to have one.
      const before = await this.get(session.id);
      const resume = before?.engineSessionId;
      let takes: SessionFileKind[] = [];
      try {
        const created = await engine.createSession({
          sessionId: session.id,
          workspaceId: session.workspaceId,
          projectId: session.projectId,
          userId: as,
          ...(session.agent ? { agent: session.agent } : {}),
          model: {
            provider: session.modelProvider,
            modelId: session.modelId,
            ...(session.modelProfileId ? { profileId: session.modelProfileId } : {}),
          },
          mode: session.mode,
          // Its own checkout, when it has one (task 3.14).
          ...(session.worktree ? { worktree: session.worktree } : {}),
          ...injected,
          ...(servers?.length ? { mcpServers: servers } : {}),
          ...(resume ? { resume } : {}),
        });
        takes = created.takes ?? [];
        if (created.engineSessionId && created.engineSessionId !== resume) {
          await updateSession(this.deps.db, session.id, {
            engineSessionId: created.engineSessionId,
          });
        }
        // A fork's first turn is not one of these: its agent starts afresh, and it is known to.
        const had = resume ?? (session.forkedFromId ? null : "a conversation");
        if (created.resumed === false && had && (before?.turns ?? 0) > 0) {
          this.forgotten.add(session.id);
        }
      } catch (error) {
        throw engineFailure(error);
      }
      this.known.set(session.id, { engine, runnerId: link.id, takes });
      // Ended while it was being opened: nobody is going to send it anything.
      if ((await this.get(session.id))?.status === "ended") {
        await this.forget(session.id);
        throw ENDED();
      }
    }
    if (changed) this.told.set(session.id, which);
    return engine;
  }

  private armSilence(session: CodingSession, round: Round): void {
    if (round.ending || round.over) return;
    if (round.timer) clearTimeout(round.timer);
    round.timer = setTimeout(() => {
      round.timer = null;
      if (this.pending.has(session.id)) return;
      this.deps.log.warn({ sessionId: session.id }, "session round went silent; cancelling");
      void this.interrupt(session, round, {
        kind: "failed",
        message: `the agent said nothing for ${minutes(this.silenceMs)}, so its round was ended`,
      });
    }, this.silenceMs);
    round.timer.unref?.();
  }

  /** A round that waits for a person waits for days, and not for ever: it holds a runner. */
  private armPermission(session: CodingSession, round: Round): void {
    if (round.timer) clearTimeout(round.timer);
    round.timer = setTimeout(() => {
      const days = Math.max(1, Math.round(this.permissionMs / (24 * 60 * 60_000)));
      void this.interrupt(session, round, {
        kind: "failed",
        message: `nobody answered what the agent asked for ${days === 1 ? "a day" : `${days} days`}, so its round was ended`,
      });
    }, this.permissionMs);
    round.timer.unref?.();
  }

  /**
   * Ends a round nothing else is going to end: its engine was told to stop and has not, or cannot be
   * told. The engine is let go of with it, so that its agent goes and the next turn starts another.
   */
  private async giveUp(session: CodingSession, round: Round): Promise<void> {
    // It may have finished on its own while the grace ran; the round itself is the arbiter.
    if (round.over || this.rounds.get(session.id) !== round) return;
    this.deps.log.warn({ sessionId: session.id }, "session round abandoned");
    const gone = this.letGoOf(session.id);
    await this.end(session, round, {
      kind: "failed",
      message: "the agent stopped answering and its runner could not be reached",
    });
    await gone;
  }

  /**
   * A round is over, and this is the one place where one ends (ADR-0213). `outcome` is what its
   * engine says; when the engine had been told to stop, the round ends as what it was told for. A
   * `done` that answers a Stop is a stopped round, and one that answers the watchdog a failed one.
   */
  private async end(session: CodingSession, round: Round, outcome: Outcome): Promise<void> {
    if (round.over || this.rounds.get(session.id) !== round) return;
    round.over = true;
    // The engine has had its say. What follows is Perch's own work, and is not its silence.
    quiet(round);
    this.pending.delete(session.id);
    let next: (() => void) | null = null;
    try {
      next = await this.afterwards(session, round, round.ending ?? outcome);
    } catch (error) {
      this.deps.log.error({ err: error, sessionId: session.id }, "a round's end was not handled");
      const message = error instanceof Error ? error.message : String(error);
      await this.move(session, "failed", message).catch(() => session);
    } finally {
      if (this.rounds.get(session.id) === round) {
        this.rounds.delete(session.id);
        this.pending.delete(session.id);
      }
    }
    // Once the slot is free: what is sent is a turn like any other.
    if (next && round.ending === null) next();
  }

  /** What a round's end is for the session, and what Perch does with what the round wrote. */
  private async afterwards(
    session: CodingSession,
    round: Round,
    outcome: Outcome,
  ): Promise<(() => void) | null> {
    if (outcome.kind === "finished") {
      await this.record(session, { type: "done" });
      // It stays `running` until Perch is done with it too, and takes no turn before that. One whose
      // agent was done without the answer it had asked for goes on from `needs_you` too.
      const now = await getSession(this.deps.db, session.id);
      if (now?.status === "needs_you") await this.move(session, "after");
    } else if (outcome.kind === "stopped") {
      await this.record(session, { type: "done", stopped: true });
      await this.move(session, "stopped");
    } else {
      await this.record(session, { type: "error", message: outcome.message });
      await this.move(session, "failed", outcome.message);
    }
    await this.keepRound(session);
    // The project's own tests on what this round wrote, with a failure fed back as the next turn
    // (task 3.18), and the push of a review's answer. Before auto-settle, because a session that has
    // ended cannot be told anything — and only for a round that was done: an agent that errored has a
    // different problem from a failing test, and one that was stopped is not to be sent back to work.
    let held: boolean | (() => void) = false;
    const after = await getSession(this.deps.db, session.id);
    if (outcome.kind === "finished" && !round.ending && after?.status === "running") {
      try {
        held = (await this.roundEnd?.(after, round.stop.signal)) ?? false;
      } catch (error) {
        this.deps.log.warn({ err: error, sessionId: session.id }, "the round-end hook failed");
      }
    }
    // Stopped during all that. Said of a round that had failed too: whoever stopped it is done with
    // it, and a session nobody watches ends then.
    const stopped = outcome.kind === "stopped" || isStopped(round);
    if (stopped) {
      if (outcome.kind !== "stopped") await this.move(session, "stopped");
    } else if (outcome.kind === "finished") {
      const now = await getSession(this.deps.db, session.id);
      if (now?.status === "running") await this.move(session, "finished");
    }
    // Auto-settle: a background run that finished with nothing waiting on a person lets its
    // session go, so a runner is not held open by a conversation nobody is having.
    //
    // An unattended session always settles (ADR-0133). A session the board opened belongs to
    // the card rather than to a person at a keyboard, and its ending is what moves the card to
    // review — a session that never ends is a card that never moves. A race entrant is the same
    // thing: its ending is what gets it measured and compared (task 3.16).
    if (stopped) {
      if (session.unattended) await this.move(session, "ended", STOPPED);
    } else if (outcome.kind === "finished" && !held) {
      const project = await getProject(this.deps.db, session.workspaceId, session.projectId);
      if (session.unattended || project?.config.background?.autoSettle) await this.settle(session);
    }
    return typeof held === "function" ? held : null;
  }

  /**
   * One round on the engine: its events. When the engine turns out not to have the session — its
   * agent died or was closed for being idle, or its runner was started again — the session is opened
   * once more and the turn sent to that, so what somebody typed after lunch is not lost. A round that
   * was ended before its turn had gone is sent nothing: its engine had nothing to stop.
   */
  private async *play(
    session: CodingSession,
    round: Round,
    turn: EngineTurn,
    options: SendOptions,
  ): AsyncGenerator<EngineEvent> {
    for (let again = false; !isCalledOff(round); again = true) {
      if (this.forgotten.delete(session.id) && session.kind !== "inline") {
        const id = `note-${crypto.randomUUID()}`;
        yield { type: "tool_call", id, name: "note", args: FORGOTTEN };
        yield { type: "tool_result", id, output: FORGOTTEN };
      }
      if (isCalledOff(round)) return;
      let said = false;
      try {
        const sent = { ...options, ...this.newServers(session.id) };
        for await (const event of round.engine.send(session.id, turn, sent)) {
          said = true;
          yield event;
        }
        return;
      } catch (error) {
        if (!isUnknownSession(error)) throw error;
        this.known.delete(session.id);
        if (said || again || round.ending) throw error;
      }
      round.engine = await this.engineFor(session, round.userId);
    }
  }

  private async runRound(
    session: CodingSession,
    round: Round,
    turn: EngineTurn,
    mode: SessionMode,
    reasoning: SessionReasoning,
  ): Promise<void> {
    // The project's background policy (task 2.18, ADR-0111): which tools may run with nobody
    // watching.
    const project = await getProject(this.deps.db, session.workspaceId, session.projectId);
    const background = project?.config.background ?? {};
    const tools = new Map<string, Span>();
    // One trace per round (task 3.22): the model call is this span, and every tool it asks for
    // and every runner RPC underneath lands inside it — active, so a runner call three layers
    // down needs to know nothing about the round it is part of.
    await tracer().startActiveSpan(
      "session.round",
      {
        attributes: {
          "perch.engine": session.engine,
          "perch.turn": session.turns + 1,
          "perch.mode": mode,
          ...ids({
            workspaceId: session.workspaceId,
            projectId: session.projectId,
            sessionId: session.id,
            userId: session.userId,
            ...(session.workItemId ? { workItemId: session.workItemId } : {}),
          }),
        },
      },
      async (round_) => {
        try {
          const outcome = await this.follow(
            session,
            round,
            background.unattended,
            (event) => traceEvent(round_, tools, event),
            this.play(session, round, turn, {
              userId: round.userId,
              mode,
              ...(reasoning === "auto" ? {} : { reasoning }),
            }),
          );
          await this.end(session, round, outcome);
        } finally {
          // A tool the engine never finished is still a span that has to end.
          for (const open of tools.values()) open.end();
          round_.end();
        }
      },
    );
  }

  /** Reads a round's events to its end, and answers how its engine says it went. */
  private async follow(
    session: CodingSession,
    round: Round,
    allowed: readonly string[] | undefined,
    trace: (event: SessionEvent) => void,
    events: AsyncIterable<EngineEvent>,
  ): Promise<Outcome> {
    // Ended from this side meanwhile: the session has moved on, and what this round says is not its.
    const isOver = () => round.over || this.rounds.get(session.id) !== round;
    try {
      this.armSilence(session, round);
      for await (const event of events) {
        if (isOver()) break;
        if (event.type === "done") break;
        if (event.type === "error") {
          trace(event);
          return { kind: "failed", message: event.message };
        }
        if (event.type === "text") {
          await this.hear(session, event.delta);
          this.armSilence(session, round);
          continue;
        }
        const { seq, event: written } = await this.record(session, event);
        if (isOver()) break;
        // A trace is exported, so it gets what the transcript got.
        trace(written);
        if (event.type === "permission" && !round.ending) {
          if (unattended(allowed, event.tool)) {
            // Answered by the project's own policy, and the transcript says so rather than
            // pretending a person pressed Allow.
            await this.record(session, {
              type: "tool_result",
              id: event.id,
              output: `allowed without asking: ${event.tool} is unattended in this project`,
            });
            await round.engine
              .respondPermission(session.id, event.id, "allow", round.userId)
              .catch(() => {});
            // So is everybody who was just told that it was being asked. Nobody's id: nobody was.
            const { workspaceId, id: sessionId } = session;
            await this.deps.bus.publish(
              "session.permission_answered",
              { workspaceId, sessionId, permissionId: event.id, answer: "allow" },
              { actor: { type: "system" }, meta: {}, topics: this.wide(session) },
            );
          } else {
            this.pending.set(session.id, { id: event.id, tool: event.tool, seq });
            this.armPermission(session, round);
            await this.move(session, "asked");
            continue;
          }
        }
        this.armSilence(session, round);
        if (event.type === "usage" && event.costUsd > 0) {
          await addCost(this.deps.db, session.id, event.costUsd);
        }
      }
      return { kind: "finished" };
    } catch (error) {
      this.deps.log.warn({ err: error, sessionId: session.id }, "session round failed");
      return { kind: "failed", message: error instanceof Error ? error.message : String(error) };
    }
  }

  /**
   * A round of an item's session is over, however it went: what it wrote goes on the item's branch,
   * before the project's tests leave things of their own beside it, and before the session ends and
   * somebody lands or closes the item on the strength of that.
   */
  private async keepRound(session: CodingSession): Promise<void> {
    if (!session.workItemId || !session.worktree) return;
    try {
      await this.keepWork(session);
    } catch (error) {
      this.deps.log.error({ err: error, sessionId: session.id }, "what a round wrote was not kept");
    }
  }

  /**
   * Makes a move of the session's life, and says so on the bus. A move that is not one from where the
   * session is by now is not made: an ended session is not brought back by a round, or a turn, that
   * was on its way when it ended. Answers with the row as it is.
   */
  private async move(
    session: CodingSession,
    move: SessionMove,
    message: string | null = null,
    by?: ActorContext,
  ): Promise<CodingSession> {
    // Read by the card in a channel, a notification and the Bot API: no more of a secret in it
    // than in the transcript.
    const said = message === null ? null : redact(message, this.secrets.get(session.id) ?? []);
    const updated = await moveSession(this.deps.db, session.id, move, said);
    if (!updated) return (await getSession(this.deps.db, session.id)) ?? session;
    // Before anybody hears it: what the agent had running is gone by the time its directory goes.
    if (updated.status === "ended") await this.forget(session.id);
    await this.announce(session, updated.status, by);
    return updated;
  }

  /**
   * Nothing more will arrive for it: its engine's session, its redaction list (which holds the secret
   * values) and any permission nobody answered are let go of.
   */
  private async forget(sessionId: string): Promise<void> {
    this.pending.delete(sessionId);
    this.told.delete(sessionId);
    this.untold.delete(sessionId);
    this.forgotten.delete(sessionId);
    await this.letGoOf(sessionId);
    this.secrets.delete(sessionId);
    this.held.delete(sessionId);
  }

  /**
   * Ends the session's agent, with what it started. The next turn, when there is one, opens it again.
   * A runner that is away does it when it is back, or by itself half an hour later.
   */
  private async letGoOf(sessionId: string): Promise<void> {
    const opened = this.known.get(sessionId);
    this.known.delete(sessionId);
    if (!opened?.engine.close) return;
    try {
      await atMost(GIVE_UP_MS, opened.engine.close(sessionId));
    } catch (error) {
      this.deps.log.warn({ err: error, sessionId }, "an agent was not told that it is done");
    }
  }

  private async announce(
    session: CodingSession,
    status: CodingSession["status"],
    by?: ActorContext,
  ): Promise<void> {
    await this.deps.bus.publish(
      "session.status",
      { workspaceId: session.workspaceId, sessionId: session.id, status },
      { ...(by ?? {}), topics: this.wide(session) },
    );
  }

  /**
   * A piece of what the agent is saying. A value split over two pieces is in neither, so the end of
   * the text that could still be the start of one waits for the next piece (ADR-0196).
   */
  private async hear(session: CodingSession, delta: string): Promise<void> {
    const secrets = this.secrets.get(session.id) ?? [];
    const { text, held } = redactStream(this.held.get(session.id) ?? "", delta, secrets);
    if (held) this.held.set(session.id, held);
    else this.held.delete(session.id);
    if (text) await this.store(session, { type: "text", delta: text });
  }

  /** What was waiting for a next piece, now that something else came instead. */
  private async letGo(session: CodingSession): Promise<void> {
    const held = this.held.get(session.id);
    if (!held) return;
    this.held.delete(session.id);
    const text = redact(held, this.secrets.get(session.id) ?? []);
    await this.store(session, { type: "text", delta: text });
  }

  /**
   * Everything a session records except the agent's own words, which arrive in pieces and go
   * through `hear`: those come first when some are still waiting, so the order is what was said.
   */
  private async record<E extends Exclude<SessionEvent, { type: "text" }>>(
    session: CodingSession,
    raw: E,
    by?: ActorContext,
  ): Promise<{ seq: number; ts: Date; event: E }> {
    // Taken before anything is waited for: the list goes when the session ends.
    const secrets = this.secrets.get(session.id) ?? [];
    await this.letGo(session);
    // A project's own secrets never land in the record: what is written says which name it was
    // (task 2.13). The engine still runs with the real values; only the transcript is cleaned.
    const event = redactDeep(raw, secrets);
    return { ...(await this.store(session, event, by)), event };
  }

  /** Persists an event at the next seq and republishes it (spec §3.3). */
  private async store(
    session: CodingSession,
    event: SessionEvent,
    by?: ActorContext,
  ): Promise<{ seq: number; ts: Date }> {
    const stored = await appendEvent(this.deps.db, session.id, event);
    const base = { workspaceId: session.workspaceId, sessionId: session.id, seq: stored.seq };
    const wide = { ...(by ?? {}), topics: this.wide(session) };
    const narrow = { ...(by ?? {}), topics: [`session:${session.id}`] };
    const bus = this.deps.bus;
    switch (event.type) {
      case "turn":
        await bus.publish(
          "session.turn",
          { ...base, userId: event.userId, preview: event.text.slice(0, 200) },
          wide,
        );
        break;
      case "text":
        await bus.publish("session.delta", { ...base, delta: event.delta }, narrow);
        break;
      case "tool_call":
        await bus.publish(
          "session.tool_call",
          { ...base, callId: event.id, name: event.name },
          narrow,
        );
        break;
      case "tool_result":
        await bus.publish(
          "session.tool_result",
          {
            ...base,
            callId: event.id,
            ...(event.diff ? { changedFiles: event.diff.map((d) => d.path) } : {}),
          },
          narrow,
        );
        break;
      case "permission":
        await bus.publish(
          "session.permission_requested",
          { ...base, permissionId: event.id, tool: event.tool },
          wide,
        );
        break;
      case "usage":
        await bus.publish(
          "session.usage",
          { ...base, inputTokens: event.input, outputTokens: event.output, costUsd: event.costUsd },
          narrow,
        );
        break;
      case "done":
        await bus.publish(
          "session.done",
          { ...base, ...(event.stopped ? { stopped: true as const } : {}) },
          wide,
        );
        break;
      case "error":
        await bus.publish("session.error", { ...base, message: event.message }, wide);
        break;
      case "restore":
        await bus.publish(
          "checkpoint.restored",
          {
            workspaceId: session.workspaceId,
            sessionId: session.id,
            turn: event.turn,
            gitRef: event.gitRef,
          },
          wide,
        );
        break;
    }
    return stored;
  }
}

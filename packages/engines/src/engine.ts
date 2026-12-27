/**
 * The Engine interface (spec §3.3): what every adapter implements (acp, opencode, cli-harness,
 * native, hermes) and what the api's session service drives. An engine answers a turn with an
 * AsyncIterable of EngineEvents; the api persists each one to session_events with a monotonic seq
 * and republishes it on session:<id> (task 1.8, ADR-0074).
 */
import type {
  EngineEvent,
  ModelRef,
  PermissionAnswer,
  ReasoningLevel,
  SessionFile,
  SessionFileKind,
  SessionMcpServer,
  SessionMode,
  UserTurn,
} from "@perch/events";

export type EngineCapabilities = {
  code: boolean;
  tools: boolean;
  subagents: boolean;
  streaming: boolean;
};

export type CreateSessionParams = {
  /** The api's session id (coding_sessions.id); engines key their state by it. */
  sessionId: string;
  workspaceId: string;
  projectId?: string;
  userId: string;
  model: ModelRef;
  /** Which program runs the engine (an ACP agent, a CLI); absent means the runner's default. */
  agent?: string;
  systemPrompt?: string;
  mode: SessionMode;
  /** The worktree the session runs in, when it has one of its own (spec §5.7). */
  worktree?: string;
  /**
   * Environment for the engine's process: the project's own, plus the brain's provider key and
   * base URL when the session runs on one (spec §3.4 — engines get native provider credentials).
   * It goes to the process and nowhere else: never a transcript, an event, or a log line.
   */
  env?: Record<string, string>;
  /**
   * MCP servers to put in front of the agent (spec §7.5; task 1.17). Each is Perch's gateway with
   * a token Perch minted for this session, so the agent gets a provider's tools without ever
   * holding a provider's credential (AGENTS.md §1.6).
   */
  mcpServers?: SessionMcpServer[];
  /** The engine's own id of the conversation this session had, to go on with where it can. */
  resume?: string;
};

export type EngineSession = {
  id: string;
  /** The engine's own id for the session (an ACP session id, an OpenCode session id). */
  engineSessionId?: string;
  /** Whether it has what was said in this session before; absent when the engine does not say. */
  resumed?: boolean;
  /** The kinds of attachment a turn may carry; none when the engine does not say. */
  takes?: SessionFileKind[];
};

/** A turn as an engine is sent it: with what its attachments hold, where it takes them. */
export type EngineTurn = UserTurn & { files?: SessionFile[] };

export type SendOptions = {
  /**
   * Who is sending this turn. A runner on somebody's own machine checks it against that person, so
   * it is the acting person and never "whoever the session belongs to" (ADR-0196).
   */
  userId: string;
  mode?: SessionMode;
  /** How hard to think for this round (task 2.18); an engine that cannot say so ignores it. */
  reasoning?: ReasoningLevel;
  /**
   * The session's MCP servers from this round on, when they are not what `createSession` or an
   * earlier round was given: a preview that came up since, a connection somebody granted or took
   * away (ADR-0139, ADR-0204).
   */
  mcpServers?: SessionMcpServer[];
};

export interface Engine {
  /** acp, opencode, cli-harness, native, hermes, cli, native-code, or a test engine's name. */
  readonly id: string;
  readonly capabilities: EngineCapabilities;
  createSession(params: CreateSessionParams): Promise<EngineSession>;
  /** One round: the events end with `done` or `error`. */
  send(sessionId: string, input: EngineTurn, options: SendOptions): AsyncIterable<EngineEvent>;
  /** `userId` is who answered, for the same check as a turn's sender. */
  respondPermission(
    sessionId: string,
    permissionId: string,
    answer: PermissionAnswer,
    userId: string,
  ): Promise<void>;
  cancel(sessionId: string): Promise<void>;
  /**
   * The session is over, or its round has been given up on: a round still going ends without another
   * word, its agent ends, and nothing of it is kept.
   */
  close?(sessionId: string): Promise<void>;
  /**
   * An open session, with the round it may be in, goes on with the same engine at the other end of
   * its runner's new connection. False when it cannot.
   */
  handOver?(sessionId: string, next: Engine): boolean;
}

export type EngineErrorCode =
  | "unknown_engine"
  | "unknown_session"
  | "unknown_permission"
  | "busy"
  | "unavailable";

export class EngineError extends Error {
  constructor(
    message: string,
    readonly code: EngineErrorCode = "unavailable",
  ) {
    super(message);
    this.name = "EngineError";
  }
}

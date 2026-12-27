/**
 * A scripted engine for tests and demos (task 1.8): each round answers with the events a script
 * returns (by default an echo of the turn, a usage line, and done); a `permission` event pauses
 * the round until respondPermission answers it; cancel ends the round with done.
 */
import type { EngineEvent, PermissionAnswer, SessionFileKind, SessionMode } from "@perch/events";
import {
  type CreateSessionParams,
  type Engine,
  type EngineCapabilities,
  EngineError,
  type EngineSession,
  type EngineTurn,
  type SendOptions,
} from "./engine.ts";

export type FakeTurnContext = {
  sessionId: string;
  round: number;
  mode: SessionMode;
  params: CreateSessionParams;
};
/** What the fake answers a turn with; the round ends at the first done or error, or after the last event. */
export type FakeScript = (turn: EngineTurn, context: FakeTurnContext) => EngineEvent[];

export type FakeEngineOptions = {
  id?: string;
  script?: FakeScript;
  /** A pause before each event (ms), so a caller can observe a round in flight. */
  delayMs?: number;
  /** Which attachments it takes; none unless a test says. */
  takes?: SessionFileKind[];
  capabilities?: Partial<EngineCapabilities>;
};

type FakeSession = {
  params: CreateSessionParams;
  round: number;
  running: boolean;
  cancelled: boolean;
  waiting: { id: string; resolve: (answer: PermissionAnswer) => void } | null;
  answers: { id: string; answer: PermissionAnswer }[];
};

/** The default script: the turn echoed word by word, a usage line, done. */
export function echoScript(turn: EngineTurn, context: FakeTurnContext): EngineEvent[] {
  const words = `Echo (${context.mode}): ${turn.text}`.split(" ");
  return [
    ...words.map((word, i): EngineEvent => ({ type: "text", delta: i === 0 ? word : ` ${word}` })),
    { type: "usage", input: turn.text.length, output: words.length, costUsd: 0 },
    { type: "done" },
  ];
}

const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export class FakeEngine implements Engine {
  readonly id: string;
  readonly capabilities: EngineCapabilities;
  private readonly sessions = new Map<string, FakeSession>();
  private readonly closed = new Set<string>();

  constructor(private readonly options: FakeEngineOptions = {}) {
    this.id = options.id ?? "fake";
    this.capabilities = {
      code: true,
      tools: true,
      subagents: false,
      streaming: true,
      ...options.capabilities,
    };
  }

  async createSession(params: CreateSessionParams): Promise<EngineSession> {
    const engineSessionId = `fake-${params.sessionId.slice(0, 8)}`;
    // It has everything it was ever told, so a conversation it is to go on with is always there.
    const resumed = params.resume === engineSessionId;
    const before = resumed ? this.sessions.get(params.sessionId) : undefined;
    this.closed.delete(params.sessionId);
    this.sessions.set(params.sessionId, {
      params,
      round: before?.round ?? 0,
      running: false,
      cancelled: false,
      waiting: null,
      answers: before?.answers ?? [],
    });
    const { takes } = this.options;
    return {
      id: params.sessionId,
      engineSessionId,
      ...(params.resume ? { resumed } : {}),
      ...(takes ? { takes } : {}),
    };
  }

  private session(sessionId: string): FakeSession {
    const session = this.sessions.get(sessionId);
    if (!session) throw new EngineError(`unknown session ${sessionId}`, "unknown_session");
    return session;
  }

  /** A session that can take a turn: not one that was closed. */
  private open(sessionId: string): FakeSession {
    if (!this.closed.has(sessionId)) return this.session(sessionId);
    throw new EngineError(`unknown session ${sessionId}`, "unknown_session");
  }

  /** The answers a session's permissions got, in order (tests), also once it is closed. */
  answers(sessionId: string): { id: string; answer: PermissionAnswer }[] {
    return [...this.session(sessionId).answers];
  }

  /** How many rounds a session ran (tests). */
  rounds(sessionId: string): number {
    return this.session(sessionId).round;
  }

  async *send(
    sessionId: string,
    input: EngineTurn,
    options?: Partial<SendOptions>,
  ): AsyncIterable<EngineEvent> {
    const session = this.open(sessionId);
    if (session.running) throw new EngineError("a round is already running", "busy");
    session.running = true;
    session.cancelled = false;
    session.round += 1;
    const mode = options?.mode ?? session.params.mode;
    // As a real one is: on the servers it was last given.
    if (options?.mcpServers) {
      session.params = { ...session.params, mcpServers: options.mcpServers };
    }
    try {
      const script = this.options.script ?? echoScript;
      const events = script(input, {
        sessionId,
        round: session.round,
        mode,
        params: session.params,
      });
      for (const event of events) {
        if (session.cancelled) {
          yield { type: "done" };
          return;
        }
        if (this.options.delayMs) await pause(this.options.delayMs);
        if (event.type === "permission") {
          yield event;
          const answer = await new Promise<PermissionAnswer>((resolve) => {
            session.waiting = { id: event.id, resolve };
          });
          session.waiting = null;
          session.answers.push({ id: event.id, answer });
          continue;
        }
        yield event;
        if (event.type === "done" || event.type === "error") return;
      }
      yield { type: "done" };
    } finally {
      session.running = false;
      session.waiting = null;
    }
  }

  async respondPermission(
    sessionId: string,
    permissionId: string,
    answer: PermissionAnswer,
  ): Promise<void> {
    const session = this.open(sessionId);
    if (!session.waiting || session.waiting.id !== permissionId) {
      throw new EngineError(`no permission ${permissionId} is waiting`, "unknown_permission");
    }
    session.waiting.resolve(answer);
  }

  async cancel(sessionId: string): Promise<void> {
    const session = this.open(sessionId);
    session.cancelled = true;
    session.waiting?.resolve("deny");
  }

  async close(sessionId: string): Promise<void> {
    if (this.sessions.has(sessionId) && !this.closed.has(sessionId)) await this.cancel(sessionId);
    this.closed.add(sessionId);
  }
}

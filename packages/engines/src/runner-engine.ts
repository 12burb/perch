/**
 * An engine hosted on a runner (spec §7.6 session.* methods; task 1.8): the api-side half of every
 * adapter that runs in the runner image or on a local runner (acp, opencode, cli-harness from task
 * 1.9 on). Calls map one to one onto the runner protocol; the runner's session.event notifications
 * for a session become the AsyncIterable a round answers with.
 *
 * One of these is bound to one connection, and a runner has several in its life. A round that is
 * going when the connection drops is handed to the next one's (`handOver`), which asks the runner
 * for what was said in between (ADR-0213).
 */
import {
  type EngineEvent,
  JSON_RPC_ERRORS,
  type PermissionAnswer,
  type RunnerLink,
  sessionCreateResultSchema,
  sessionEventsResultSchema,
} from "@perch/events";
import {
  type CreateSessionParams,
  type Engine,
  type EngineCapabilities,
  EngineError,
  type EngineSession,
  type EngineTurn,
  type SendOptions,
} from "./engine.ts";

export type RunnerEngineOptions = {
  id: string;
  link: RunnerLink;
  capabilities?: Partial<EngineCapabilities>;
};

type Numbered = { n: number; event: EngineEvent };

type Live = {
  params: CreateSessionParams;
  projectId: string;
  queue: EngineEvent[];
  wake: (() => void) | null;
  running: boolean;
  /** Its round ends here, whatever the runner still says. */
  closed: boolean;
  /** The number of the last event of this round, and what came while the ones before it were asked for. */
  last: number;
  ahead: Numbered[] | null;
};

export type RunnerEngine = Engine & {
  /** Takes over what `handOver` of an earlier connection's engine gives it. */
  adopt(sessionId: string, live: Live): void;
  dispose(): void;
};

/**
 * How long a session may take to open. The runner gives an agent three minutes to start, one that has
 * to be fetched first included; a call that gave up before that would leave it a session of nobody's.
 */
const OPEN_MS = 210_000;

/** What a runner that has no such session answers; one from before ADR-0213 says it in words. */
function isUnknown(error: unknown): boolean {
  const { code, message } = (error ?? {}) as { code?: unknown; message?: unknown };
  if (code === JSON_RPC_ERRORS.unknownSession) return true;
  return code === JSON_RPC_ERRORS.invalidParams && /^unknown session /.test(String(message));
}

const LOST = "part of what the agent said was lost while its runner was disconnected";

/** A line of Perch's own in the transcript, which has no kind for one but a tool card (ADR-0204). */
function note(text: string): EngineEvent[] {
  const id = `note-${crypto.randomUUID()}`;
  return [
    { type: "tool_call", id, name: "note", args: text },
    { type: "tool_result", id, output: text },
  ];
}

function hear(live: Live, events: EngineEvent[]): void {
  live.queue.push(...events);
  live.wake?.();
}

function take(live: Live, event: EngineEvent, n: number | undefined): void {
  if (n !== undefined) {
    if (live.ahead) {
      live.ahead.push({ n, event });
      return;
    }
    // The end of a round before this one, which was still on its way when this one was sent.
    if (live.last === 0 && n !== 1) return;
    if (n <= live.last) return;
    live.last = n;
  }
  hear(live, [event]);
}

export function runnerEngine(options: RunnerEngineOptions): RunnerEngine {
  const { id, link } = options;
  const sessions = new Map<string, Live>();
  const unsubscribe = link.onNotification((notification) => {
    if (notification.method !== "session.event") return;
    const { session_id, event, n } = notification.params;
    const live = sessions.get(session_id);
    if (live) take(live, event, n);
  });
  const live = (sessionId: string): Live => {
    const session = sessions.get(sessionId);
    if (!session) throw new EngineError(`unknown session ${sessionId}`, "unknown_session");
    return session;
  };
  // Who a call is made as. A local runner compares it with its owner, so a turn and an answer carry
  // the person behind them (ADR-0196). Opening a session and stopping its round are the session's
  // own: any member may press Stop, on a runner that would refuse them everything else.
  const ctx = (session: Live, userId: string = session.params.userId) => ({
    workspace_id: session.params.workspaceId,
    user_id: userId,
  });
  /** `call`, with the runner's not having the session told apart from everything else that can fail. */
  const reach = async <T>(sessionId: string, call: () => Promise<T>): Promise<T> => {
    try {
      return await call();
    } catch (error) {
      if (!isUnknown(error)) throw error;
      sessions.delete(sessionId);
      throw new EngineError(`unknown session ${sessionId}`, "unknown_session");
    }
  };

  /** What a round said while its runner was on no connection, and then what it says from now on. */
  async function catchUp(sessionId: string, session: Live): Promise<void> {
    const ahead: Numbered[] = [];
    session.ahead = ahead;
    let missed: Numbered[] = [];
    let end: EngineEvent[] = [];
    try {
      const raw = await link.call("session.events", {
        ...ctx(session),
        session_id: sessionId,
        after: session.last,
      });
      missed = sessionEventsResultSchema.parse(raw).events;
    } catch (error) {
      if (isUnknown(error)) {
        end = [
          { type: "error", message: "the runner was started again, and the agent ended with it" },
        ];
      }
      // An older runner cannot say what was missed, and a connection that went again has a next one.
    }
    // Handed on once more meanwhile: the one that has it now asks for itself.
    if (session.ahead !== ahead) return;
    session.ahead = null;
    for (const { n, event } of [...missed, ...ahead].sort((a, b) => a.n - b.n)) {
      if (n <= session.last) continue;
      if (n > session.last + 1) hear(session, note(LOST));
      session.last = n;
      hear(session, [event]);
    }
    if (end.length > 0) hear(session, end);
  }

  return {
    id,
    capabilities: {
      code: true,
      tools: true,
      subagents: false,
      streaming: true,
      ...options.capabilities,
    },
    async createSession(params: CreateSessionParams): Promise<EngineSession> {
      if (!params.projectId) {
        throw new EngineError(`engine ${id} runs in a project on a runner`, "unavailable");
      }
      const session: Live = {
        params,
        projectId: params.projectId,
        queue: [],
        wake: null,
        running: false,
        closed: false,
        last: 0,
        ahead: null,
      };
      sessions.set(params.sessionId, session);
      let raw: unknown;
      try {
        raw = await link.call(
          "session.create",
          {
            ...ctx(session),
            session_id: params.sessionId,
            project: params.projectId,
            engine: id,
            ...(params.agent ? { agent: params.agent } : {}),
            model: params.model,
            mode: params.mode,
            ...(params.worktree ? { worktree: params.worktree } : {}),
            ...(params.env ? { env: params.env } : {}),
            ...(params.mcpServers?.length ? { mcp_servers: params.mcpServers } : {}),
            ...(params.resume ? { resume: params.resume } : {}),
          },
          { timeoutMs: OPEN_MS },
        );
      } catch (error) {
        if (sessions.get(params.sessionId) === session) sessions.delete(params.sessionId);
        throw error;
      }
      const { data } = sessionCreateResultSchema.safeParse(raw);
      return {
        id: params.sessionId,
        ...(data?.engine_session_id ? { engineSessionId: data.engine_session_id } : {}),
        ...(data?.resumed === undefined ? {} : { resumed: data.resumed }),
        ...(data?.takes ? { takes: data.takes } : {}),
      };
    },
    async *send(
      sessionId: string,
      input: EngineTurn,
      opts: SendOptions,
    ): AsyncIterable<EngineEvent> {
      const session = live(sessionId);
      if (session.running) throw new EngineError("a round is already running", "busy");
      session.running = true;
      session.queue.length = 0;
      session.last = 0;
      try {
        await reach(sessionId, () =>
          link.call("session.send", {
            ...ctx(session, opts.userId),
            session_id: sessionId,
            turn: input,
            ...(opts.mode ? { mode: opts.mode } : {}),
            ...(opts.reasoning ? { reasoning: opts.reasoning } : {}),
            ...(opts.mcpServers ? { mcp_servers: opts.mcpServers } : {}),
          }),
        );
        for (;;) {
          let next = session.queue.shift();
          while (next) {
            yield next;
            if (next.type === "done" || next.type === "error") return;
            next = session.queue.shift();
          }
          if (session.closed) return;
          await new Promise<void>((resolve) => {
            session.wake = resolve;
          });
          session.wake = null;
        }
      } finally {
        session.running = false;
        session.wake = null;
      }
    },
    async respondPermission(
      sessionId: string,
      permissionId: string,
      answer: PermissionAnswer,
      userId: string,
    ): Promise<void> {
      const session = live(sessionId);
      await reach(sessionId, () =>
        link.call("session.permission", {
          ...ctx(session, userId),
          session_id: sessionId,
          permission_id: permissionId,
          answer,
        }),
      );
    },
    async cancel(sessionId: string): Promise<void> {
      const session = live(sessionId);
      await link.call("session.cancel", { ...ctx(session), session_id: sessionId });
    },
    async close(sessionId: string): Promise<void> {
      const session = sessions.get(sessionId);
      if (!session) return;
      sessions.delete(sessionId);
      session.closed = true;
      session.wake?.();
      try {
        await link.call("session.close", { ...ctx(session), session_id: sessionId });
      } catch (error) {
        // One from before the method closes a session by itself, half an hour after its last round.
        if ((error as { code?: unknown }).code !== JSON_RPC_ERRORS.methodNotFound) throw error;
      }
    },
    handOver(sessionId: string, next: Engine): boolean {
      const session = sessions.get(sessionId);
      if (!session || !("adopt" in next)) return false;
      sessions.delete(sessionId);
      (next as RunnerEngine).adopt(sessionId, session);
      return true;
    },
    adopt(sessionId: string, session: Live): void {
      sessions.set(sessionId, session);
      if (session.running) void catchUp(sessionId, session);
    },
    dispose(): void {
      unsubscribe();
      sessions.clear();
    },
  };
}

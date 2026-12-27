/**
 * Sessions and their transcript (spec §6 coding_sessions, session_events; task 1.8, ADR-0074).
 * appendEvent hands out the next seq atomically (last_seq is bumped in the same transaction as the
 * insert), so a session's events are strictly monotonic whoever appends them.
 */
import {
  type CodingSession,
  type CodingSessionKind,
  type CodingSessionStatus,
  type Db,
  type SessionCheckpoint,
  type SessionEventRow,
  type SessionModeValue,
  type SessionReasoning,
  type StoredSessionEvent,
  schema,
} from "@perch/db";
import type { ModelRef, SessionEvent } from "@perch/events";
import { and, asc, count, desc, eq, gt, inArray, isNotNull, max, ne, or, sql } from "drizzle-orm";
import { SESSION_MOVES, type SessionMove } from "../session-state.ts";
import { storable } from "./storable.ts";

const { codingSessions, sessionCheckpoints, sessionEvents } = schema;

export async function insertSession(
  db: Db,
  values: {
    workspaceId: string;
    projectId: string;
    runnerId: string | null;
    userId: string;
    engine: string;
    /** Which program the engine runs (an ACP agent, a CLI); null means the runner's default. */
    agent?: string | null;
    model: ModelRef;
    mode: SessionModeValue;
    /** How hard to think, when the project or the caller asked for something other than auto. */
    reasoning?: SessionReasoning;
    title: string | null;
    forkedFromId?: string | null;
    kind?: CodingSessionKind;
    /** A fork starts with the turns of the transcript it copied, so turn numbers keep meaning. */
    turns?: number;
    /** The chat it answers in, when an agent bot opened it from one (task 3.7). */
    channelId?: string;
    threadRootId?: string;
    botId?: string;
    /** The work item it is doing, when it was started from the board (task 3.13). */
    workItemId?: string;
    /** Nobody is at a keyboard for it, so it settles when it goes quiet (ADR-0133). */
    unattended?: boolean;
    /** The git worktree it works in, rather than the project checkout (task 3.14). */
    worktree?: string;
    branch?: string;
  },
): Promise<CodingSession> {
  const [row] = await db
    .insert(codingSessions)
    .values({
      workspaceId: values.workspaceId,
      projectId: values.projectId,
      runnerId: values.runnerId,
      userId: values.userId,
      engine: values.engine,
      agent: values.agent ?? null,
      modelProvider: values.model.provider,
      modelId: values.model.modelId,
      modelProfileId: values.model.profileId ?? null,
      mode: values.mode,
      ...(values.reasoning ? { reasoning: values.reasoning } : {}),
      title: values.title,
      forkedFromId: values.forkedFromId ?? null,
      ...(values.kind ? { kind: values.kind } : {}),
      ...(values.channelId ? { channelId: values.channelId } : {}),
      ...(values.threadRootId ? { threadRootId: values.threadRootId } : {}),
      ...(values.botId ? { botId: values.botId } : {}),
      ...(values.workItemId ? { workItemId: values.workItemId } : {}),
      ...(values.unattended === undefined ? {} : { unattended: values.unattended }),
      ...(values.worktree ? { worktree: values.worktree, branch: values.branch ?? null } : {}),
      ...(values.turns === undefined ? {} : { turns: values.turns }),
    })
    .returning();
  if (!row) throw new Error("insert coding_sessions returned no row");
  return row;
}

export async function getSession(db: Db, id: string): Promise<CodingSession | null> {
  const [row] = await db.select().from(codingSessions).where(eq(codingSessions.id, id)).limit(1);
  return row ?? null;
}

/** A project's sessions, newest first. */
export function listSessions(
  db: Db,
  workspaceId: string,
  projectId: string,
  limit = 100,
): Promise<CodingSession[]> {
  return db
    .select()
    .from(codingSessions)
    .where(
      and(
        eq(codingSessions.workspaceId, workspaceId),
        eq(codingSessions.projectId, projectId),
        // The editor's ⌘K lane is not a session anyone browses (task 1.14, ADR-0080).
        eq(codingSessions.kind, "agent"),
      ),
    )
    .orderBy(desc(codingSessions.startedAt), desc(codingSessions.id))
    .limit(limit);
}

export type SessionPatch = Partial<{
  engineSessionId: string | null;
  runnerId: string | null;
  title: string | null;
  reasoning: SessionReasoning;
  turns: number;
  /** The review this session answers, and what its answer is pushed with. */
  reviewPrNumber: number | null;
  reviewConnectionId: string | null;
  /** The card a background session keeps rewritten in its thread (task 3.17). */
  cardMessageId: string | null;
  /** Turns the testing loop has sent since a person last said anything (task 3.18). */
  fixAttempts: number;
}>;

export async function updateSession(
  db: Db,
  id: string,
  patch: SessionPatch,
): Promise<CodingSession | null> {
  const [row] = await db
    .update(codingSessions)
    .set(patch)
    .where(eq(codingSessions.id, id))
    .returning();
  return row ?? null;
}

/** What a move writes, whichever row it is made on. */
export function moved(move: SessionMove, message: string | null) {
  const status: CodingSessionStatus = SESSION_MOVES[move].to;
  return {
    status,
    statusMessage: message,
    // A turn that could not begin has failed: it is not the one before it, which was stopped.
    ...(move === "turn" || move === "failed" ? { stoppedAt: null } : {}),
    ...(move === "stopped" ? { stoppedAt: new Date() } : {}),
    ...(move === "ended" ? { endedAt: new Date() } : {}),
  };
}

/** The rows a move may be made on. */
export function mayMove(move: SessionMove) {
  return inArray(codingSessions.status, [...SESSION_MOVES[move].from]);
}

/**
 * The one way a session's status changes (`session-state.ts`). Null when the move is not one from
 * where the session is by now: ending is the last thing that happens to one, and a round that was
 * already on its way must not bring it back (ADR-0196).
 */
export async function moveSession(
  db: Db,
  id: string,
  move: SessionMove,
  message: string | null,
): Promise<CodingSession | null> {
  const [row] = await db
    .update(codingSessions)
    .set(moved(move, message))
    .where(and(eq(codingSessions.id, id), mayMove(move)))
    .returning();
  return row ?? null;
}

/** Adds a round's cost to the session's total. */
export async function addCost(db: Db, id: string, costUsd: number): Promise<void> {
  await db
    .update(codingSessions)
    .set({
      costUsd: sql`${codingSessions.costUsd} + ${sql.param(costUsd, codingSessions.costUsd)}`,
    })
    .where(eq(codingSessions.id, id));
}

/** Appends an event at the next seq of the session. */
export async function appendEvent(
  db: Db,
  sessionId: string,
  event: SessionEvent,
): Promise<{ seq: number; ts: Date }> {
  return db.transaction(async (tx) => {
    const [bumped] = await tx
      .update(codingSessions)
      .set({ lastSeq: sql`${codingSessions.lastSeq} + 1` })
      .where(eq(codingSessions.id, sessionId))
      .returning({ seq: codingSessions.lastSeq });
    if (!bumped) throw new Error(`session ${sessionId} not found`);
    const [row] = await tx
      .insert(sessionEvents)
      .values({ sessionId, seq: bumped.seq, event: storable(event) as StoredSessionEvent })
      .returning({ ts: sessionEvents.ts });
    if (!row) throw new Error("insert session_events returned no row");
    return { seq: bumped.seq, ts: row.ts };
  });
}

/** Copies a session's transcript into another (a fork, task 1.12); the target's seq follows. */
export async function copyEvents(
  db: Db,
  fromSessionId: string,
  toSessionId: string,
): Promise<number> {
  // Copied inside the database: a long transcript has more values than one statement may carry.
  return db.transaction(async (tx) => {
    const id = (value: string) => sql.param(value, sessionEvents.sessionId);
    await tx.execute(sql`
      insert into ${sessionEvents} (session_id, seq, event, ts)
      select ${id(toSessionId)}::uuid, seq, event, ts from ${sessionEvents}
      where session_id = ${id(fromSessionId)}`);
    const [copied] = await tx
      .select({ count: count(), last: max(sessionEvents.seq) })
      .from(sessionEvents)
      .where(eq(sessionEvents.sessionId, toSessionId));
    await tx
      .update(codingSessions)
      .set({ lastSeq: copied?.last ?? 0 })
      .where(eq(codingSessions.id, toSessionId));
    return copied?.count ?? 0;
  });
}

/** Events after `afterSeq`, in order, at most `limit` of them. */
export function listEvents(
  db: Db,
  sessionId: string,
  afterSeq = 0,
  limit = 500,
): Promise<SessionEventRow[]> {
  return db
    .select()
    .from(sessionEvents)
    .where(and(eq(sessionEvents.sessionId, sessionId), gt(sessionEvents.seq, afterSeq)))
    .orderBy(asc(sessionEvents.seq))
    .limit(limit);
}

/** Records (or refreshes) the checkpoint taken before a turn (task 1.13). */
export async function upsertCheckpoint(
  db: Db,
  input: { sessionId: string; turn: number; gitRef: string },
): Promise<SessionCheckpoint> {
  const [row] = await db
    .insert(sessionCheckpoints)
    .values(input)
    .onConflictDoUpdate({
      target: [sessionCheckpoints.sessionId, sessionCheckpoints.turn],
      set: { gitRef: input.gitRef, createdAt: sql`now()` },
    })
    .returning();
  if (!row) throw new Error("insert session_checkpoints returned no row");
  return row;
}

export function listCheckpoints(db: Db, sessionId: string): Promise<SessionCheckpoint[]> {
  return db
    .select()
    .from(sessionCheckpoints)
    .where(eq(sessionCheckpoints.sessionId, sessionId))
    .orderBy(asc(sessionCheckpoints.turn));
}

export async function getCheckpoint(
  db: Db,
  sessionId: string,
  turn: number,
): Promise<SessionCheckpoint | null> {
  const [row] = await db
    .select()
    .from(sessionCheckpoints)
    .where(and(eq(sessionCheckpoints.sessionId, sessionId), eq(sessionCheckpoints.turn, turn)))
    .limit(1);
  return row ?? null;
}

/** Copies a session's checkpoints onto a fork: same turns, same commits in the same project. */
export async function copyCheckpoints(db: Db, from: string, to: string): Promise<number> {
  const rows = await listCheckpoints(db, from);
  if (rows.length === 0) return 0;
  await db
    .insert(sessionCheckpoints)
    .values(rows.map((row) => ({ sessionId: to, turn: row.turn, gitRef: row.gitRef })));
  return rows.length;
}

/** The editor's inline session for a person and project, reused across ⌘K edits (task 1.14). */
export async function findInlineSession(
  db: Db,
  projectId: string,
  userId: string,
): Promise<CodingSession | null> {
  const [row] = await db
    .select()
    .from(codingSessions)
    .where(
      and(
        eq(codingSessions.projectId, projectId),
        eq(codingSessions.userId, userId),
        eq(codingSessions.kind, "inline"),
        ne(codingSessions.status, "ended"),
      ),
    )
    .orderBy(desc(codingSessions.startedAt))
    .limit(1);
  return row ?? null;
}

/**
 * Sessions a restart left mid-round — running, or stopped on a permission — marked `error` with the
 * reason, and returned so the caller can say so on the bus (ADR-0177). Their rounds, pending
 * permissions and engine handles lived in the process that stopped, so nothing else will ever move
 * them on; `error` is the status a person can send a fresh turn from. So is an unattended session
 * between rounds: its first turn was about to be sent, or it was about to be let go, and nobody is
 * going to do either now.
 */
export function interruptSessions(db: Db, reason: string): Promise<CodingSession[]> {
  return db
    .update(codingSessions)
    .set(moved("interrupted", reason))
    .where(
      or(
        mayMove("interrupted"),
        and(
          inArray(codingSessions.status, ["idle", "stopped"]),
          eq(codingSessions.unattended, true),
        ),
      ),
    )
    .returning();
}

/**
 * Every session in a workspace that is actually doing something (task 3.19): running, or stopped
 * to ask. An inline lane (⌘K) is not an agent anybody watches, so it is left out.
 */
export function workingSessions(db: Db, workspaceId: string): Promise<CodingSession[]> {
  return db
    .select()
    .from(codingSessions)
    .where(
      and(
        eq(codingSessions.workspaceId, workspaceId),
        eq(codingSessions.kind, "agent"),
        inArray(codingSessions.status, ["running", "needs_you"]),
      ),
    )
    .orderBy(asc(codingSessions.startedAt))
    .limit(200);
}

/**
 * The sessions that have a branch's worktree to work in: those that can still take a turn, and with
 * `since` also those that could at that moment.
 */
export function sessionsIn(
  db: Db,
  projectId: string,
  worktree: string,
  since?: Date,
): Promise<CodingSession[]> {
  const open = ne(codingSessions.status, "ended");
  return db
    .select()
    .from(codingSessions)
    .where(
      and(
        eq(codingSessions.projectId, projectId),
        eq(codingSessions.worktree, worktree),
        since ? or(open, gt(codingSessions.endedAt, since)) : open,
      ),
    );
}

/** Which of these items a session has worked on. */
export async function itemsWithSessions(db: Db, workItemIds: string[]): Promise<Set<string>> {
  if (workItemIds.length === 0) return new Set();
  const rows = await db
    .selectDistinct({ id: codingSessions.workItemId })
    .from(codingSessions)
    .where(inArray(codingSessions.workItemId, workItemIds));
  return new Set(rows.flatMap((row) => row.id ?? []));
}

/** The sessions bots opened from this chat thread that have not ended (spec §5.4 `/stop`). */
export async function botSessionsOf(db: Db, threadRootId: string): Promise<CodingSession[]> {
  return db
    .select()
    .from(codingSessions)
    .where(
      and(
        eq(codingSessions.threadRootId, threadRootId),
        isNotNull(codingSessions.botId),
        ne(codingSessions.status, "ended"),
      ),
    );
}

/** Every session that has worked on this item, newest first (task 3.14). */
export async function sessionsForWorkItem(db: Db, workItemId: string): Promise<CodingSession[]> {
  return db
    .select()
    .from(codingSessions)
    .where(eq(codingSessions.workItemId, workItemId))
    .orderBy(desc(codingSessions.createdAt));
}

/**
 * The sessions, besides `except`, that work in this worktree and have not ended: a fork goes on in
 * the directory of the session it copied, and a branch is one directory whoever opens a session on it.
 */
export async function sessionsInWorktree(
  db: Db,
  projectId: string,
  worktree: string,
  except?: string,
): Promise<CodingSession[]> {
  return db
    .select()
    .from(codingSessions)
    .where(
      and(
        eq(codingSessions.projectId, projectId),
        eq(codingSessions.worktree, worktree),
        ne(codingSessions.status, "ended"),
        ...(except ? [ne(codingSessions.id, except)] : []),
      ),
    );
}

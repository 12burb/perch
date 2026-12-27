/**
 * inbox_items (spec §6; task 2.10). One row is one thing waiting for one person; the unique index
 * on (user, kind, ref) is what makes an event arriving twice one item rather than two.
 */
import type { Db, InboxItem, InboxKind, InboxStatus, Message, NewInboxItem } from "@perch/db";
import { schema } from "@perch/db";
import {
  and,
  asc,
  count,
  desc,
  eq,
  exists,
  inArray,
  isNotNull,
  like,
  lte,
  ne,
  or,
  type SQL,
  sql,
} from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { storable } from "./storable.ts";

const { botRuns, botToolCalls, inboxItems, memberships } = schema;

/**
 * Puts an item in somebody's inbox, or brings the one already there up to date. An item that was
 * resolved and happens again is open again, and at the top: the thing needs a person once more.
 */
export async function addItem(db: Db, values: NewInboxItem): Promise<InboxItem> {
  // An error it quotes can have any byte in it.
  const payload = storable(values.payload ?? {});
  const [row] = await db
    .insert(inboxItems)
    .values({ ...values, payload })
    .onConflictDoUpdate({
      target: [inboxItems.userId, inboxItems.kind, inboxItems.refType, inboxItems.refId],
      set: {
        status: "open",
        payload,
        snoozedUntil: null,
        resolvedAt: null,
        createdAt: new Date(),
        updatedAt: new Date(),
      },
    })
    .returning();
  if (!row) throw new Error("inbox item insert returned no row");
  return row;
}

export async function getItem(db: Db, id: string): Promise<InboxItem | null> {
  const [row] = await db.select().from(inboxItems).where(eq(inboxItems.id, id)).limit(1);
  return row ?? null;
}

export type ListOptions = {
  status?: InboxStatus | "all" | undefined;
  kinds?: readonly InboxKind[] | undefined;
  limit?: number | undefined;
  /** The page after this item. */
  before?: string | undefined;
  now?: Date | undefined;
  /** One workspace's items only (a bound api token, ADR-0172). */
  workspaceId?: string | undefined;
};

/**
 * What a listing is of. A snooze that has run out is open again from that moment, whether or not it
 * has been woken yet (`wakeItems`). Only from the workspaces somebody is in: a line quotes what was
 * said there, and leaving is the end of reading it (ADR-0199).
 */
function matching(db: Db, userId: string, options: ListOptions): SQL | undefined {
  const now = options.now ?? new Date();
  const where = [
    eq(inboxItems.userId, userId),
    exists(
      db
        .select({ id: memberships.id })
        .from(memberships)
        .where(
          and(
            eq(memberships.workspaceId, inboxItems.workspaceId),
            eq(memberships.userId, inboxItems.userId),
          ),
        ),
    ),
  ];
  // A moment is bound through the column's own encoder, never dropped into the template (ADR-0061).
  const moment = sql.param(now, inboxItems.snoozedUntil);
  const awake = sql`(${inboxItems.status} = 'open' or (${inboxItems.status} = 'snoozed' and ${inboxItems.snoozedUntil} is not null and ${inboxItems.snoozedUntil} <= ${moment}))`;
  const asleep = sql`(${inboxItems.status} = 'snoozed' and (${inboxItems.snoozedUntil} is null or ${inboxItems.snoozedUntil} > ${moment}))`;
  const status = options.status ?? "open";
  if (status === "open") where.push(awake);
  else if (status === "snoozed") where.push(asleep);
  else if (status !== "all") where.push(eq(inboxItems.status, status));
  if (options.kinds && options.kinds.length > 0) {
    where.push(inArray(inboxItems.kind, [...options.kinds]));
  }
  if (options.workspaceId) where.push(eq(inboxItems.workspaceId, options.workspaceId));
  return and(...where);
}

/** Somebody's queue, newest first, a page at a time. */
export async function listItems(
  db: Db,
  userId: string,
  options: ListOptions = {},
): Promise<InboxItem[]> {
  const limit = Math.min(Math.max(options.limit ?? 50, 1), 200);
  const { before } = options;
  const last = alias(inboxItems, "last");
  // Asked of the row itself: its time is finer in the database than it is here.
  const older = before
    ? sql`(${inboxItems.createdAt}, ${inboxItems.id}) < ${db
        .select({ at: sql`${last.createdAt}`, id: sql`${last.id}` })
        .from(last)
        .where(and(eq(last.id, before), eq(last.userId, userId)))}`
    : undefined;
  return db
    .select()
    .from(inboxItems)
    .where(and(matching(db, userId, options), older))
    .orderBy(desc(inboxItems.createdAt), desc(inboxItems.id))
    .limit(limit);
}

/** How many there are, on every page of it. */
export async function countItems(
  db: Db,
  userId: string,
  options: Pick<ListOptions, "status" | "kinds" | "workspaceId"> = {},
): Promise<number> {
  const [row] = await db
    .select({ total: count() })
    .from(inboxItems)
    .where(matching(db, userId, options));
  return Number(row?.total ?? 0);
}

/**
 * Whatever has slept until now is back in the queue, and at the top of it like anything else that
 * needs somebody once more. Those are the answer; each comes back once, whoever wakes it.
 */
export async function wakeItems(db: Db, now = new Date()): Promise<InboxItem[]> {
  return db
    .update(inboxItems)
    .set({ status: "open", snoozedUntil: null, createdAt: now, updatedAt: now })
    .where(and(eq(inboxItems.status, "snoozed"), lte(inboxItems.snoozedUntil, now)))
    .returning();
}

/** When the next one wakes; null while everything that sleeps does so until somebody comes for it. */
export async function nextWaking(db: Db): Promise<Date | null> {
  const [row] = await db
    .select({ at: inboxItems.snoozedUntil })
    .from(inboxItems)
    .where(and(eq(inboxItems.status, "snoozed"), isNotNull(inboxItems.snoozedUntil)))
    .orderBy(asc(inboxItems.snoozedUntil))
    .limit(1);
  return row?.at ?? null;
}

export async function setStatus(
  db: Db,
  id: string,
  values: { status: InboxStatus; snoozedUntil?: Date | null; resolvedAt?: Date | null },
): Promise<InboxItem | null> {
  const [row] = await db
    .update(inboxItems)
    .set({
      status: values.status,
      ...(values.snoozedUntil === undefined ? {} : { snoozedUntil: values.snoozedUntil }),
      ...(values.resolvedAt === undefined ? {} : { resolvedAt: values.resolvedAt }),
      updatedAt: new Date(),
    })
    .where(eq(inboxItems.id, id))
    .returning();
  return row ?? null;
}

/**
 * Resolves whatever item points at this thing, if it is not resolved yet (an answer, a fix, a
 * read). A snoozed one too: it would otherwise wake up for something that is over.
 */
export async function resolveRef(
  db: Db,
  input: { kind: InboxKind; refType: string; refId: string; userId?: string | undefined },
): Promise<InboxItem[]> {
  const where = [
    eq(inboxItems.kind, input.kind),
    eq(inboxItems.refType, input.refType),
    eq(inboxItems.refId, input.refId),
  ];
  if (input.userId) where.push(eq(inboxItems.userId, input.userId));
  return db
    .update(inboxItems)
    .set({ status: "resolved", resolvedAt: new Date(), updatedAt: new Date() })
    .where(and(...where, ne(inboxItems.status, "resolved")))
    .returning();
}

/**
 * A message was deleted: the lines that quote it say no more what it said, and wait for nobody. Those
 * that were dealt with already lose the words as well, since they can still be looked up.
 */
export async function forgetMessage(
  db: Db,
  message: Pick<Message, "id" | "threadRootId">,
): Promise<InboxItem[]> {
  const naming = and(
    eq(inboxItems.kind, "mention"),
    eq(inboxItems.refType, "message"),
    eq(inboxItems.refId, message.id),
  );
  // A thread has one line, about the last thing said in it, which its link says.
  const answering =
    message.threadRootId &&
    and(
      eq(inboxItems.kind, "reply"),
      eq(inboxItems.refType, "thread"),
      eq(inboxItems.refId, message.threadRootId),
      sql`${inboxItems.payload}->>'url' like ${`%message=${message.id}`}`,
    );
  const now = new Date();
  return db
    .update(inboxItems)
    .set({
      status: "resolved",
      payload: sql`${inboxItems.payload} - 'body'`,
      snoozedUntil: null,
      resolvedAt: sql`coalesce(${inboxItems.resolvedAt}, ${sql.param(now, inboxItems.resolvedAt)})`,
      updatedAt: now,
    })
    .where(answering ? or(naming, answering) : naming)
    .returning();
}

/**
 * A bot is about to be deleted: the calls it asked about, the runs that failed and the budget it went
 * through are nobody's to deal with any more. Asked before its rows go, which say which these are.
 */
export async function resolveBot(db: Db, botId: string): Promise<InboxItem[]> {
  const calls = db
    .select({ id: sql`${botToolCalls.id}::text` })
    .from(botToolCalls)
    .where(eq(botToolCalls.botId, botId));
  const runs = db
    .select({ id: sql`${botRuns.id}::text` })
    .from(botRuns)
    .where(eq(botRuns.botId, botId));
  const about = or(
    and(eq(inboxItems.refType, "bot"), eq(inboxItems.refId, botId)),
    and(eq(inboxItems.refType, "bot_tool_call"), inArray(inboxItems.refId, calls)),
    and(eq(inboxItems.refType, "bot_run"), inArray(inboxItems.refId, runs)),
  );
  return db
    .update(inboxItems)
    .set({ status: "resolved", resolvedAt: new Date(), updatedAt: new Date() })
    .where(and(about, ne(inboxItems.status, "resolved")))
    .returning();
}

/** A round that is over waits on nobody, whatever its session had asked for and never heard. */
export async function resolveSessionPermissions(
  db: Db,
  session: { id: string; userId: string },
): Promise<InboxItem[]> {
  return db
    .update(inboxItems)
    .set({ status: "resolved", resolvedAt: new Date(), updatedAt: new Date() })
    .where(
      and(
        eq(inboxItems.userId, session.userId),
        eq(inboxItems.kind, "permission"),
        eq(inboxItems.refType, "session_permission"),
        like(inboxItems.refId, `${session.id}:%`),
        ne(inboxItems.status, "resolved"),
      ),
    )
    .returning();
}

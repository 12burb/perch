/**
 * messages, message_edits, message_reactions, pins, bookmarks and read_state (spec §6; tasks 2.2
 * and 2.3). Paging is by id: ids are UUIDv7 (ADR-0025), so `before` and `after` are id comparisons
 * and a page cannot slip when two messages land in the same instant.
 */
import type { Db, Message, MessageBlock, MessageEdit } from "@perch/db";
import { newId, schema } from "@perch/db";
import {
  and,
  asc,
  desc,
  eq,
  gt,
  gte,
  inArray,
  isNull,
  lt,
  notInArray,
  or,
  type SQL,
  sql,
} from "drizzle-orm";
import { fileIdsIn, releaseFiles } from "./files.ts";
import { storable } from "./storable.ts";

const {
  messages,
  channelMembers,
  messageEdits,
  messageMentions,
  messageReactions,
  pins,
  bookmarks,
  readState,
  threadReads,
  users,
  bots,
} = schema;

/** What the channel itself shows: everything but the replies that are in their thread alone. */
const inTheFlow = or(isNull(messages.threadRootId), messages.inChannel);

/** One emoji on one message: how many put it there, and whether the caller is one of them. */
export type ReactionSummary = { emoji: string; count: number; mine: boolean };

export type MessageRow = Message & {
  /** Who said it: a person's name and handle, or a bot's (task 2.6). Null for the system. */
  authorName: string | null;
  authorHandle: string | null;
  pinned: boolean;
  bookmarked: boolean;
  reactions: ReactionSummary[];
};

type ListOptions = {
  /** Only the messages before this id (older), or after it (newer). */
  before?: string | undefined;
  after?: string | undefined;
  limit?: number | undefined;
  /** A thread's replies rather than the channel's own messages. */
  threadRootId?: string | undefined;
  /** Just these messages of the channel, replies included: what an event said has changed. */
  ids?: string[] | undefined;
};

function decorate(
  rows: {
    message: Message;
    name: string | null;
    handle: string | null;
    botName: string | null;
    botHandle: string | null;
  }[],
  pinnedIds: Set<string>,
  bookmarkedIds: Set<string>,
  reactions: Map<string, ReactionSummary[]>,
): MessageRow[] {
  return rows.map((row) => ({
    ...row.message,
    authorName: row.name ?? row.botName,
    authorHandle: row.handle ?? row.botHandle,
    pinned: pinnedIds.has(row.message.id),
    bookmarked: bookmarkedIds.has(row.message.id),
    reactions: reactions.get(row.message.id) ?? [],
  }));
}

/** The largest page a route gives. One row more can be read, which is how a page knows there is more. */
export const MAX_PAGE = 200;

/** One page's rows, unread, so that a test can ask how the database goes about it. */
export function messagePage(db: Db, channelId: string, options: ListOptions = {}) {
  const limit = Math.min(Math.max(options.limit ?? 50, options.ids?.length ?? 1), MAX_PAGE + 1);
  const where: (SQL | undefined)[] = [eq(messages.channelId, channelId)];
  if (options.ids) where.push(inArray(messages.id, options.ids));
  else if (options.threadRootId) where.push(eq(messages.threadRootId, options.threadRootId));
  else where.push(inTheFlow);
  if (options.before) where.push(lt(messages.id, options.before));
  if (options.after) where.push(gt(messages.id, options.after));
  return db
    .select({
      message: messages,
      name: users.name,
      handle: users.handle,
      botName: bots.name,
      botHandle: bots.handle,
    })
    .from(messages)
    .leftJoin(users, and(eq(messages.authorType, "user"), eq(messages.authorId, users.id)))
    .leftJoin(bots, and(eq(messages.authorType, "bot"), eq(messages.authorId, bots.id)))
    .where(and(...where))
    .orderBy(readsBackwards(options) ? desc(messages.id) : asc(messages.id))
    .limit(limit);
}

/** `before` reads backwards from the newest, which is what scrolling up asks for. */
function readsBackwards(options: ListOptions): boolean {
  return Boolean(options.before) || !options.after;
}

/**
 * A page of a channel, oldest first. Without `threadRootId` this is the channel itself: replies
 * live in their thread, and in the flow only when their author sent them there too (spec §5.2).
 */
export async function listMessages(
  db: Db,
  channelId: string,
  userId: string,
  options: ListOptions = {},
): Promise<MessageRow[]> {
  const rows = await messagePage(db, channelId, options);
  // The page is turned around again, so a caller always gets oldest first.
  const page = readsBackwards(options) ? rows.reverse() : rows;
  const ids = page.map((row) => row.message.id);
  return decorate(
    page,
    await pinnedIn(db, ids),
    await bookmarkedBy(db, userId, ids),
    await reactionsOn(db, ids, userId),
  );
}

async function pinnedIn(db: Db, messageIds: string[]): Promise<Set<string>> {
  if (messageIds.length === 0) return new Set();
  const rows = await db
    .select({ messageId: pins.messageId })
    .from(pins)
    .where(inArray(pins.messageId, messageIds));
  return new Set(rows.map((row) => row.messageId));
}

async function bookmarkedBy(db: Db, userId: string, messageIds: string[]): Promise<Set<string>> {
  if (messageIds.length === 0) return new Set();
  const rows = await db
    .select({ messageId: bookmarks.messageId })
    .from(bookmarks)
    .where(and(eq(bookmarks.userId, userId), inArray(bookmarks.messageId, messageIds)));
  return new Set(rows.map((row) => row.messageId));
}

/**
 * The reactions on a page of messages (task 2.3), grouped the way they are shown: one pill per
 * emoji with its count, in the order they were first put there. `mine` is what makes the pill a
 * toggle rather than a tally.
 */
export async function reactionsOn(
  db: Db,
  messageIds: string[],
  userId: string,
): Promise<Map<string, ReactionSummary[]>> {
  const out = new Map<string, ReactionSummary[]>();
  if (messageIds.length === 0) return out;
  const rows = await db
    .select({
      messageId: messageReactions.messageId,
      emoji: messageReactions.emoji,
      count: sql<number>`count(*)::int`,
      mine: sql<boolean>`bool_or(${messageReactions.memberType} = 'user' and ${
        messageReactions.memberId
      } = ${sql.param(userId, messageReactions.memberId)})`,
    })
    .from(messageReactions)
    .where(inArray(messageReactions.messageId, messageIds))
    .groupBy(messageReactions.messageId, messageReactions.emoji)
    // uuid has no min() in Postgres, so "first put there" is the earliest of the group.
    .orderBy(sql`min(${messageReactions.createdAt}) asc`, asc(messageReactions.emoji));
  for (const row of rows) {
    const pills = out.get(row.messageId) ?? [];
    pills.push({ emoji: row.emoji, count: Number(row.count), mine: Boolean(row.mine) });
    out.set(row.messageId, pills);
  }
  return out;
}

/** True when this put a reaction there; false when it was already theirs. */
export async function addReaction(
  db: Db,
  values: { messageId: string; memberType: "user" | "bot"; memberId: string; emoji: string },
): Promise<boolean> {
  const rows = await db
    .insert(messageReactions)
    .values(values)
    .onConflictDoNothing()
    .returning({ id: messageReactions.id });
  return rows.length > 0;
}

/** True when this took one away; false when there was nothing of theirs to take. */
export async function removeReaction(
  db: Db,
  values: { messageId: string; memberType: "user" | "bot"; memberId: string; emoji: string },
): Promise<boolean> {
  const rows = await db
    .delete(messageReactions)
    .where(
      and(
        eq(messageReactions.messageId, values.messageId),
        eq(messageReactions.memberType, values.memberType),
        eq(messageReactions.memberId, values.memberId),
        eq(messageReactions.emoji, values.emoji),
      ),
    )
    .returning({ id: messageReactions.id });
  return rows.length > 0;
}

export async function getMessage(db: Db, id: string): Promise<Message | null> {
  const [row] = await db.select().from(messages).where(eq(messages.id, id)).limit(1);
  return row ?? null;
}

/** One message with the same decoration a listing gives, for a route that answers with just it. */
export async function getMessageRow(
  db: Db,
  id: string,
  userId: string,
): Promise<MessageRow | null> {
  const [row] = await db
    .select({
      message: messages,
      name: users.name,
      handle: users.handle,
      botName: bots.name,
      botHandle: bots.handle,
    })
    .from(messages)
    .leftJoin(users, and(eq(messages.authorType, "user"), eq(messages.authorId, users.id)))
    .leftJoin(bots, and(eq(messages.authorType, "bot"), eq(messages.authorId, bots.id)))
    .where(eq(messages.id, id))
    .limit(1);
  if (!row) return null;
  const [decorated] = decorate(
    [row],
    await pinnedIn(db, [id]),
    await bookmarkedBy(db, userId, [id]),
    await reactionsOn(db, [id], userId),
  );
  return decorated ?? null;
}

/**
 * How much of a message's id its author's client made: the last two groups, which are random in a
 * UUIDv7. The rest is the api's own time, so ids still sort by when a message was stored
 * (ADR-0208).
 */
const CLIENT_PART = 17;
const clientPart = (id: string) => id.slice(-CLIENT_PART).toLowerCase();

/** How far ahead a client's clock may be for a message it sends again days later to be recognized. */
const CLOCK_SLACK_MS = 24 * 3600 * 1000;

/** When a UUIDv7 was made, by the clock of whoever made it. */
function madeAt(uuidv7: string): number {
  return Number.parseInt(uuidv7.slice(0, 8) + uuidv7.slice(9, 13), 16);
}

/**
 * The message this client id was already stored as, if it was. Asked inside the transaction that
 * would insert it, and one at a time per client id: of two requests for one message the second waits
 * for the first, and finds what it wrote.
 */
export async function alreadySent(
  tx: Db,
  input: { channelId: string; userId: string; clientId: string },
): Promise<Message | null> {
  const lock = `message:${input.channelId}:${input.userId}:${clientPart(input.clientId)}`;
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${lock}, 0))`);
  // No further back than the client made the id, which is what keeps this a look at one channel's
  // latest messages (messages_channel_created_idx).
  const since = new Date(Math.min(Date.now(), madeAt(input.clientId)) - CLOCK_SLACK_MS);
  const [row] = await tx
    .select()
    .from(messages)
    .where(
      and(
        eq(messages.channelId, input.channelId),
        gt(messages.createdAt, since),
        eq(messages.authorType, "user"),
        eq(messages.authorId, input.userId),
        sql`right(${messages.id}::text, ${CLIENT_PART}::int) = ${clientPart(input.clientId)}`,
      ),
    )
    .limit(1);
  return row ?? null;
}

export async function insertMessage(
  db: Db,
  values: {
    workspaceId: string;
    channelId: string;
    threadRootId?: string | null;
    authorType: "user" | "bot" | "system";
    authorId: string;
    blocks: MessageBlock[];
    /** A reply that goes to the channel as well. */
    inChannel?: boolean | undefined;
    /** The id its author's client gave it before it was sent: see `alreadySent`. */
    clientId?: string | undefined;
  },
): Promise<Message> {
  const { clientId, ...rest } = values;
  const [row] = await db
    .insert(messages)
    .values({
      ...rest,
      blocks: storable(values.blocks),
      ...(clientId ? { id: `${newId().slice(0, -CLIENT_PART)}${clientPart(clientId)}` } : {}),
    })
    .returning();
  if (!row) throw new Error("message insert returned no row");
  // A thread's root carries the count the channel shows beside it.
  if (values.threadRootId) {
    await db
      .update(messages)
      .set({ replyCount: sql`${messages.replyCount} + 1`, updatedAt: new Date() })
      .where(eq(messages.id, values.threadRootId));
  }
  return row;
}

/** Who changed a message's blocks, and whether the change is an edit that keeps history. */
export type EditedBy = { type: "user" | "bot" | "system"; id: string; history?: boolean };

/**
 * Editing keeps what was there: the old blocks become a row in the history.
 *
 * `history: false` is for a change that is not an edit — an interactive block recording the answer
 * it was given (task 2.5), a streaming reply, a card moving. Nobody rewrote the message, so it
 * keeps no history and gains no "(edited)" mark; what changed is visible in the block itself.
 *
 * A deleted message is never written to: the answer is null, and the caller stops there (a bot's
 * stream, a card's next state) rather than putting the words back into a row somebody took down.
 */
export async function updateMessageBlocks(
  db: Db,
  message: Message,
  blocks: MessageBlock[],
  editedBy: EditedBy,
): Promise<Message | null> {
  if (editedBy.history !== false) {
    return rewriteMessageBlocks(db, message.id, () => blocks, editedBy);
  }
  const now = new Date();
  const [row] = await db
    .update(messages)
    .set({ blocks: storable(blocks), updatedAt: now })
    .where(and(eq(messages.id, message.id), isNull(messages.deletedAt)))
    .returning();
  return row ?? null;
}

/** A message as it is now, which nobody else changes until this transaction ends; null once deleted. */
export async function lockMessage(tx: Db, messageId: string): Promise<Message | null> {
  const [row] = await tx
    .select()
    .from(messages)
    .where(and(eq(messages.id, messageId), isNull(messages.deletedAt)))
    .for("update");
  return row ?? null;
}

/**
 * Blocks rewritten from the row as it is now, not as some caller read it earlier. The row is
 * locked for the length of the change, so two edits each record the version before their own, and
 * two answers to one card see each other: `change` is handed the current row and may throw to
 * refuse (a block somebody already answered), which rolls the whole change back.
 *
 * `change` runs inside the transaction and must not query anything itself.
 */
export async function rewriteMessageBlocks(
  db: Db,
  messageId: string,
  change: (current: Message) => MessageBlock[],
  editedBy: EditedBy,
): Promise<Message | null> {
  const keepHistory = editedBy.history !== false;
  return db.transaction(async (tx) => {
    const current = await lockMessage(tx, messageId);
    if (!current) return null;
    const blocks = storable(change(current));
    if (keepHistory) {
      await tx.insert(messageEdits).values({
        messageId,
        blocks: current.blocks,
        editedByType: editedBy.type,
        editedById: editedBy.id,
      });
    }
    const now = new Date();
    const [row] = await tx
      .update(messages)
      .set({ blocks, ...(keepHistory ? { editedAt: now } : {}), updatedAt: now })
      .where(eq(messages.id, messageId))
      .returning();
    // A file it had and has no longer goes, unless another message has it.
    const kept = fileIdsIn([{ blocks }]);
    await releaseFiles(
      tx,
      fileIdsIn([current]).filter((id) => !kept.includes(id)),
    );
    return row ?? null;
  });
}

/** Where a bot's question is: in what thread it was asked, when it was asked in one, and its block. */
export type CardAt = {
  channelId: string;
  threadRootId: string | null;
  botId: string;
  blockId: string;
};

/** The message a bot asked that in. */
export async function findCard(db: Db, at: CardAt): Promise<Message | null> {
  const asks = sql.param(JSON.stringify([{ id: at.blockId }]));
  const [row] = await db
    .select()
    .from(messages)
    .where(
      and(
        eq(messages.channelId, at.channelId),
        eq(messages.authorType, "bot"),
        eq(messages.authorId, at.botId),
        at.threadRootId ? eq(messages.threadRootId, at.threadRootId) : undefined,
        isNull(messages.deletedAt),
        sql`${messages.blocks} @> ${asks}::jsonb`,
      ),
    )
    .limit(1);
  return row ?? null;
}

/** The questions a bot has open in a thread under one action, whose block's id begins with `blockId`. */
export async function openCards(db: Db, at: CardAt & { action: string }): Promise<string[]> {
  const asks = sql.param(JSON.stringify([{ type: "approve_deny", action: at.action }]));
  const rows = await db
    .select({ blocks: messages.blocks })
    .from(messages)
    .where(
      and(
        eq(messages.channelId, at.channelId),
        eq(messages.authorType, "bot"),
        eq(messages.authorId, at.botId),
        at.threadRootId ? eq(messages.threadRootId, at.threadRootId) : undefined,
        isNull(messages.deletedAt),
        sql`${messages.blocks} @> ${asks}::jsonb`,
      ),
    )
    .orderBy(desc(messages.createdAt))
    .limit(50);
  return rows
    .flatMap((row) => row.blocks)
    .flatMap((block) =>
      block.type === "approve_deny" && !block.state && block.id?.startsWith(at.blockId)
        ? [block.id]
        : [],
    );
}

export async function listEdits(db: Db, messageId: string): Promise<MessageEdit[]> {
  return db
    .select()
    .from(messageEdits)
    .where(eq(messageEdits.messageId, messageId))
    .orderBy(desc(messageEdits.createdAt));
}

/**
 * Deleting leaves the row: a thread keeps its shape and a reply count stays honest. What the
 * message said goes with it — its blocks, every earlier version in its history, and the files no
 * other message has — so a delete is one, however many people pressed it at once.
 *
 * Null when it was already gone: the second of two deletes changes nothing, and takes nothing off
 * the thread's count.
 */
export async function softDeleteMessage(db: Db, message: Message): Promise<Message | null> {
  return db.transaction(async (tx) => {
    const now = new Date();
    // The row as it is now, not as the caller read it: an edit may have changed its files since.
    const current = await lockMessage(tx, message.id);
    if (!current) return null;
    const [row] = await tx
      .update(messages)
      .set({ deletedAt: now, blocks: [], updatedAt: now })
      .where(eq(messages.id, message.id))
      .returning();
    if (!row) return null;
    await releaseFiles(tx, fileIdsIn([current]));
    await tx.delete(messageEdits).where(eq(messageEdits.messageId, row.id));
    if (row.threadRootId) {
      await tx
        .update(messages)
        .set({ replyCount: sql`greatest(${messages.replyCount} - 1, 0)`, updatedAt: now })
        .where(eq(messages.id, row.threadRootId));
    }
    return row;
  });
}

export async function pinMessage(
  db: Db,
  values: { channelId: string; messageId: string; pinnedBy: string },
): Promise<void> {
  await db.insert(pins).values(values).onConflictDoNothing();
}

export async function unpinMessage(db: Db, channelId: string, messageId: string): Promise<boolean> {
  const rows = await db
    .delete(pins)
    .where(and(eq(pins.channelId, channelId), eq(pins.messageId, messageId)))
    .returning({ id: pins.id });
  return rows.length > 0;
}

/** The pinned messages of a channel, newest pin first (spec §5.2 channel header). */
export async function listPinned(db: Db, channelId: string, userId: string): Promise<MessageRow[]> {
  const rows = await db
    .select({
      message: messages,
      name: users.name,
      handle: users.handle,
      botName: bots.name,
      botHandle: bots.handle,
    })
    .from(pins)
    .innerJoin(messages, eq(pins.messageId, messages.id))
    .leftJoin(users, and(eq(messages.authorType, "user"), eq(messages.authorId, users.id)))
    .leftJoin(bots, and(eq(messages.authorType, "bot"), eq(messages.authorId, bots.id)))
    .where(and(eq(pins.channelId, channelId), isNull(messages.deletedAt)))
    .orderBy(desc(pins.createdAt));
  const ids = rows.map((row) => row.message.id);
  return decorate(
    rows,
    new Set(ids),
    await bookmarkedBy(db, userId, ids),
    await reactionsOn(db, ids, userId),
  );
}

export async function bookmarkMessage(
  db: Db,
  values: { userId: string; messageId: string; note?: string | null },
): Promise<void> {
  await db.insert(bookmarks).values(values).onConflictDoNothing();
}

export async function unbookmarkMessage(
  db: Db,
  userId: string,
  messageId: string,
): Promise<boolean> {
  const rows = await db
    .delete(bookmarks)
    .where(and(eq(bookmarks.userId, userId), eq(bookmarks.messageId, messageId)))
    .returning({ id: bookmarks.id });
  return rows.length > 0;
}

export type BookmarkQuery = {
  userId: string;
  workspaceId: string;
  /**
   * The channels the caller may open right now. A bookmark outlives a membership, so what it
   * points at is checked against this every time rather than when it was saved.
   */
  scope: string[];
  /** The page after this message's bookmark: older saves. */
  before?: string | undefined;
  limit?: number | undefined;
};

/**
 * One person's saved-for-later list (spec §4 "Later") in one workspace, newest save first. Only
 * messages in `scope` come back: a message in a channel the caller has since left, or in another
 * workspace, is not theirs to read through a bookmark.
 */
export async function listBookmarks(db: Db, query: BookmarkQuery): Promise<MessageRow[]> {
  if (query.scope.length === 0) return [];
  const limit = Math.min(Math.max(query.limit ?? 50, 1), 200);
  const where = [
    eq(bookmarks.userId, query.userId),
    eq(messages.workspaceId, query.workspaceId),
    inArray(messages.channelId, query.scope),
    isNull(messages.deletedAt),
  ];
  if (query.before) {
    // Bookmark ids are UUIDv7 (ADR-0025), so "saved before that one" is an id comparison.
    const [cursor] = await db
      .select({ id: bookmarks.id })
      .from(bookmarks)
      .where(and(eq(bookmarks.userId, query.userId), eq(bookmarks.messageId, query.before)))
      .limit(1);
    if (!cursor) return [];
    where.push(lt(bookmarks.id, cursor.id));
  }
  const rows = await db
    .select({
      message: messages,
      name: users.name,
      handle: users.handle,
      botName: bots.name,
      botHandle: bots.handle,
    })
    .from(bookmarks)
    .innerJoin(messages, eq(bookmarks.messageId, messages.id))
    .leftJoin(users, and(eq(messages.authorType, "user"), eq(messages.authorId, users.id)))
    .leftJoin(bots, and(eq(messages.authorType, "bot"), eq(messages.authorId, bots.id)))
    .where(and(...where))
    .orderBy(desc(bookmarks.id))
    .limit(limit);
  const ids = rows.map((row) => row.message.id);
  return decorate(
    rows,
    await pinnedIn(db, ids),
    new Set(ids),
    await reactionsOn(db, ids, query.userId),
  );
}

/**
 * Where somebody has read a channel up to. It only goes forward: a tab that was left open somewhere
 * else has not unread anything. Whether it did move is the answer.
 */
export async function markRead(
  db: Db,
  values: { userId: string; channelId: string; lastReadMessageId: string },
): Promise<boolean> {
  const { lastReadMessageId } = values;
  const rows = await db
    .insert(readState)
    .values(values)
    .onConflictDoUpdate({
      target: [readState.userId, readState.channelId],
      set: { lastReadMessageId, updatedAt: new Date() },
      setWhere: or(
        isNull(readState.lastReadMessageId),
        lt(readState.lastReadMessageId, lastReadMessageId),
      ),
    })
    .returning({ id: readState.id });
  return rows.length > 0;
}

/** Where somebody has read one thread up to; it only goes forward as well. */
export async function markThreadRead(
  db: Db,
  values: { userId: string; threadRootId: string; lastReadMessageId: string },
): Promise<boolean> {
  const { lastReadMessageId } = values;
  const rows = await db
    .insert(threadReads)
    .values(values)
    .onConflictDoUpdate({
      target: [threadReads.userId, threadReads.threadRootId],
      set: { lastReadMessageId, updatedAt: new Date() },
      setWhere: lt(threadReads.lastReadMessageId, lastReadMessageId),
    })
    .returning({ id: threadReads.id });
  return rows.length > 0;
}

/** Whether somebody has read a thread as far as this message. */
export async function hasReadThread(
  db: Db,
  input: { userId: string; threadRootId: string; messageId: string },
): Promise<boolean> {
  const [row] = await db
    .select({ id: threadReads.id })
    .from(threadReads)
    .where(
      and(
        eq(threadReads.userId, input.userId),
        eq(threadReads.threadRootId, input.threadRootId),
        gte(threadReads.lastReadMessageId, input.messageId),
      ),
    );
  return row !== undefined;
}

/**
 * The last message of a channel: of all there is in it, or of what the channel itself shows. Last is
 * the highest id, as everywhere; the index is by time, which two messages of one moment may share.
 */
export async function newestId(
  db: Db,
  channelId: string,
  of: "all" | "flow",
): Promise<string | null> {
  const rows = await db
    .select({ id: messages.id })
    .from(messages)
    .where(and(eq(messages.channelId, channelId), of === "flow" ? inTheFlow : undefined))
    .orderBy(desc(messages.createdAt))
    .limit(20);
  return rows.reduce<string | null>((last, { id }) => (last && last > id ? last : id), null);
}

/** The people who are in a thread: whoever started it, and whoever has said something in it. */
export async function peopleInThread(db: Db, rootId: string): Promise<string[]> {
  const rows = await db
    .selectDistinct({ id: messages.authorId })
    .from(messages)
    .where(
      and(
        or(eq(messages.id, rootId), eq(messages.threadRootId, rootId)),
        eq(messages.authorType, "user"),
        isNull(messages.deletedAt),
      ),
    );
  return rows.map((row) => row.id);
}

/** Who these handles are, of the people in a channel: a name typed in a room is somebody's there. */
export async function membersByHandle(
  db: Db,
  channelId: string,
  handles: string[],
): Promise<string[]> {
  if (handles.length === 0) return [];
  const rows = await db
    .select({ id: users.id })
    .from(users)
    .innerJoin(
      channelMembers,
      and(eq(channelMembers.memberType, "user"), eq(channelMembers.memberId, users.id)),
    )
    .where(and(inArray(users.handle, handles), eq(channelMembers.channelId, channelId)));
  return rows.map((row) => row.id);
}

/** Whom a change to a message named that it had not, and whom it names no more; only what there is. */
export type MentionChanges = { named?: string[]; unnamed?: string[] };

/** Whom a message names now; the answer is what that changed. */
export async function setMentions(
  db: Db,
  message: Pick<Message, "id" | "channelId">,
  userIds: string[],
): Promise<MentionChanges> {
  const { id: messageId, channelId } = message;
  const gone = await db
    .delete(messageMentions)
    .where(
      and(
        eq(messageMentions.messageId, messageId),
        userIds.length > 0 ? notInArray(messageMentions.userId, userIds) : undefined,
      ),
    )
    .returning({ userId: messageMentions.userId });
  const added = userIds.length
    ? await db
        .insert(messageMentions)
        .values(userIds.map((userId) => ({ messageId, channelId, userId })))
        .onConflictDoNothing()
        .returning({ userId: messageMentions.userId })
    : [];
  return {
    ...(added.length > 0 ? { named: added.map((row) => row.userId) } : {}),
    ...(gone.length > 0 ? { unnamed: gone.map((row) => row.userId) } : {}),
  };
}

/** Who said something, by the name everybody knows them by; Perch itself for one of its cards. */
export async function authorNameOf(
  db: Db,
  message: Pick<Message, "authorType" | "authorId">,
): Promise<string> {
  if (message.authorType === "system") return "Perch";
  const from = message.authorType === "bot" ? bots : users;
  const [row] = await db
    .select({ name: from.name })
    .from(from)
    .where(eq(from.id, message.authorId))
    .limit(1);
  return row?.name ?? (message.authorType === "bot" ? "A bot" : "Someone");
}

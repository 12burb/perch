/**
 * channels, channel_members and read_state (spec §6; task 2.1). Every query is scoped to a
 * workspace, and every listing to what one member may see: a public channel is visible to the
 * workspace, everything else only to the people in it.
 */
import { type Channel, type ChannelMember, type ChannelType, type Db, schema } from "@perch/db";
import { ROLE_MATRIX } from "@perch/policy";
import {
  and,
  asc,
  count,
  eq,
  exists,
  gt,
  inArray,
  isNull,
  ne,
  notExists,
  or,
  sql,
} from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";

const {
  bots,
  channels,
  channelMembers,
  memberships,
  messageMentions,
  messages,
  readState,
  threadReads,
  users,
} = schema;

/** Somebody in a room, by name. */
export type RoomPerson = { memberType: "user" | "bot"; memberId: string; name: string };
/** How many of the people in a room its row names. A group's heading has no room for more. */
const NAMED = 8;

export type ChannelWithState = Channel & {
  /** Whether the caller is in it, how much they have not read, and how much of it named them. */
  member: boolean;
  unread: number;
  /** The oldest thread with some of that in it, or a message that started none. */
  unreadThreadId: string | null;
  mentions: number;
  memberCount: number;
  /** Who else is in a DM or a group, which is what it is called; empty for a room with a name. */
  people: RoomPerson[];
};

/**
 * A private channel that nobody is left in, seen by somebody who may archive channels (ADR-0220): what
 * was said there is kept, so somebody has to be able to come to it. While one person is in it, it is
 * theirs alone to open.
 */
function leftToNobody(db: Db, userId: string) {
  const [inside, theirs] = [alias(channelMembers, "inside"), alias(memberships, "theirs")];
  return and(
    eq(channels.type, "private"),
    notExists(
      db
        .select({ id: inside.id })
        .from(inside)
        .where(and(eq(inside.channelId, channels.id), eq(inside.memberType, "user"))),
    ),
    exists(
      db
        .select({ id: theirs.id })
        .from(theirs)
        .where(
          and(
            eq(theirs.workspaceId, channels.workspaceId),
            eq(theirs.userId, userId),
            inArray(theirs.role, [...ROLE_MATRIX["channels.archive"]]),
          ),
        ),
    ),
  );
}

/** Whether a channel is there for somebody who is not in it, and it is not a public one. */
export async function isLeftTo(db: Db, channelId: string, userId: string): Promise<boolean> {
  const [row] = await db
    .select({ id: channels.id })
    .from(channels)
    .where(and(eq(channels.id, channelId), leftToNobody(db, userId)));
  return row !== undefined;
}

/** The private channels of a workspace that are there for somebody because nobody is left in them. */
export async function channelsLeftTo(
  db: Db,
  workspaceId: string,
  userId: string,
): Promise<string[]> {
  const rows = await db
    .select({ id: channels.id })
    .from(channels)
    .where(and(eq(channels.workspaceId, workspaceId), leftToNobody(db, userId)));
  return rows.map((row) => row.id);
}

/** The channel ids a member belongs to, in one query. */
export async function memberChannelIds(db: Db, userId: string): Promise<string[]> {
  const rows = await db
    .select({ channelId: channelMembers.channelId })
    .from(channelMembers)
    .where(and(eq(channelMembers.memberType, "user"), eq(channelMembers.memberId, userId)));
  return rows.map((row) => row.channelId);
}

/**
 * What one member sees in a workspace: every public channel, plus the private ones, DMs, groups
 * and item threads they are in; an owner or an admin also the private ones that nobody is in any more.
 * Archived channels are included; the caller decides what to show.
 */
export async function listChannelsFor(
  db: Db,
  workspaceId: string,
  userId: string,
): Promise<ChannelWithState[]> {
  const mine = await memberChannelIds(db, userId);
  const visible = or(
    eq(channels.type, "public"),
    mine.length ? inArray(channels.id, mine) : undefined,
    leftToNobody(db, userId),
  );
  const rows = await db
    .select()
    .from(channels)
    .where(and(eq(channels.workspaceId, workspaceId), visible))
    .orderBy(asc(channels.name), asc(channels.createdAt));
  if (rows.length === 0) return [];

  const ids = rows.map((row) => row.id);
  const counts = await db
    .select({ channelId: channelMembers.channelId, total: count() })
    .from(channelMembers)
    .where(inArray(channelMembers.channelId, ids))
    .groupBy(channelMembers.channelId);
  const memberCounts = new Map(counts.map((row) => [row.channelId, Number(row.total)]));
  const unread = await unreadCounts(db, userId, ids);
  const mentions = await mentionCounts(db, userId, ids);
  const people = await peopleIn(
    db,
    userId,
    rows.filter((row) => row.type === "dm" || row.type === "group").map((row) => row.id),
  );
  const mineSet = new Set(mine);
  return rows.map((row) => ({
    ...row,
    member: mineSet.has(row.id),
    unread: unread.get(row.id)?.total ?? 0,
    unreadThreadId: unread.get(row.id)?.threadId ?? null,
    mentions: mentions.get(row.id) ?? 0,
    memberCount: memberCounts.get(row.id) ?? 0,
    people: people.get(row.id) ?? [],
  }));
}

/** Everybody but the reader in each of these rooms, in the order they came. */
async function peopleIn(
  db: Db,
  readerId: string,
  channelIds: string[],
): Promise<Map<string, RoomPerson[]>> {
  const found = new Map<string, RoomPerson[]>();
  if (channelIds.length === 0) return found;
  const rows = await db
    .select({
      channelId: channelMembers.channelId,
      memberType: channelMembers.memberType,
      memberId: channelMembers.memberId,
      name: sql<string>`coalesce(${users.name}, ${bots.name}, '')`,
    })
    .from(channelMembers)
    .leftJoin(
      users,
      and(eq(channelMembers.memberType, "user"), eq(channelMembers.memberId, users.id)),
    )
    .leftJoin(bots, and(eq(channelMembers.memberType, "bot"), eq(channelMembers.memberId, bots.id)))
    .where(
      and(inArray(channelMembers.channelId, channelIds), ne(channelMembers.memberId, readerId)),
    )
    .orderBy(asc(channelMembers.joinedAt), asc(channelMembers.id));
  for (const { channelId, ...person } of rows) {
    const people = found.get(channelId) ?? [];
    if (people.length < NAMED) people.push(person);
    found.set(channelId, people);
  }
  return found;
}

/**
 * How many messages in each channel arrived after the caller last read it — their own and deleted
 * ones never count. A channel with no read_state row is unread in full, which is what a channel
 * somebody was just added to should look like.
 *
 * A reply counts for those it is an answer to (ADR-0215): whoever started its thread or said
 * something in it, and in a DM both of them, which is how a bot's answer in its own chat counts. It
 * has been read when its thread has been, or the channel after it.
 */
export async function unreadCounts(
  db: Db,
  userId: string,
  channelIds: string[],
): Promise<Map<string, { total: number; threadId: string }>> {
  if (channelIds.length === 0) return new Map();
  // The read mark is a message id, and ids are UUIDv7 (ADR-0025): time-ordered, so "newer than the
  // mark" is `id > mark.id` — which, unlike created_at, cannot tie between two messages written in
  // the same instant. No mark at all means the whole channel is unread.
  const mark = alias(messages, "read_mark");
  const root = alias(messages, "thread_root");
  const own = alias(messages, "own_reply");
  const rows = await db
    .select({
      channelId: messages.channelId,
      total: count(),
      // As text, which sorts as the id does: Postgres has no min() of a uuid.
      threadId: sql<string>`min(coalesce(${messages.threadRootId}, ${messages.id})::text)`,
    })
    .from(messages)
    .innerJoin(channels, eq(channels.id, messages.channelId))
    .leftJoin(root, eq(root.id, messages.threadRootId))
    .leftJoin(
      threadReads,
      and(
        eq(threadReads.userId, userId),
        sql`${threadReads.threadRootId} = coalesce(${messages.threadRootId}, ${messages.id})`,
      ),
    )
    .leftJoin(
      readState,
      and(eq(readState.channelId, messages.channelId), eq(readState.userId, userId)),
    )
    .leftJoin(mark, eq(mark.id, readState.lastReadMessageId))
    .where(
      and(
        inArray(messages.channelId, channelIds),
        isNull(messages.deletedAt),
        or(
          isNull(messages.threadRootId),
          messages.inChannel,
          eq(channels.type, "dm"),
          eq(root.authorId, userId),
          exists(
            db
              .select({ id: own.id })
              .from(own)
              .where(
                and(
                  eq(own.threadRootId, messages.threadRootId),
                  eq(own.authorId, userId),
                  isNull(own.deletedAt),
                ),
              ),
          ),
        ),
        ne(messages.authorId, userId),
        or(isNull(mark.id), gt(messages.id, mark.id)),
        or(isNull(threadReads.id), gt(messages.id, threadReads.lastReadMessageId)),
      ),
    )
    .groupBy(messages.channelId);
  return new Map(
    rows.map((row) => [row.channelId, { total: Number(row.total), threadId: row.threadId }]),
  );
}

/**
 * How many unread messages name the caller (task 2.2): the weight a mention carries. Counted from the
 * messages that are there, and read as anything else is: up to the channel's mark, or its thread's.
 */
export async function mentionCounts(
  db: Db,
  userId: string,
  channelIds: string[],
): Promise<Map<string, number>> {
  if (channelIds.length === 0) return new Map();
  const rows = await db
    .select({ channelId: messageMentions.channelId, mentions: count() })
    .from(messageMentions)
    .innerJoin(messages, eq(messages.id, messageMentions.messageId))
    .leftJoin(
      readState,
      and(eq(readState.channelId, messageMentions.channelId), eq(readState.userId, userId)),
    )
    .leftJoin(
      threadReads,
      and(
        eq(threadReads.userId, userId),
        sql`${threadReads.threadRootId} = coalesce(${messages.threadRootId}, ${messages.id})`,
      ),
    )
    .where(
      and(
        eq(messageMentions.userId, userId),
        inArray(messageMentions.channelId, channelIds),
        isNull(messages.deletedAt),
        or(isNull(readState.lastReadMessageId), gt(messages.id, readState.lastReadMessageId)),
        or(isNull(threadReads.id), gt(messages.id, threadReads.lastReadMessageId)),
      ),
    )
    .groupBy(messageMentions.channelId);
  return new Map(rows.map((row) => [row.channelId, Number(row.mentions)]));
}

export async function getChannel(db: Db, id: string): Promise<Channel | null> {
  const [row] = await db.select().from(channels).where(eq(channels.id, id)).limit(1);
  return row ?? null;
}

export async function findChannelByName(
  db: Db,
  workspaceId: string,
  name: string,
): Promise<Channel | null> {
  const [row] = await db
    .select()
    .from(channels)
    .where(and(eq(channels.workspaceId, workspaceId), eq(channels.name, name)))
    .limit(1);
  return row ?? null;
}

export async function insertChannel(
  db: Db,
  values: {
    workspaceId: string;
    type: ChannelType;
    name: string | null;
    topic: string | null;
    projectId?: string | null;
  },
): Promise<Channel> {
  const [row] = await db.insert(channels).values(values).returning();
  if (!row) throw new Error("channel insert returned no row");
  return row;
}

export async function updateChannel(
  db: Db,
  id: string,
  values: Partial<Pick<Channel, "name" | "topic" | "archivedAt">>,
): Promise<Channel | null> {
  const [row] = await db
    .update(channels)
    .set({ ...values, updatedAt: new Date() })
    .where(eq(channels.id, id))
    .returning();
  return row ?? null;
}

export type MemberRow = ChannelMember & { name: string | null; email: string | null };

/** Who is in a channel, people and bots alike, with their names. */
export async function listMembers(db: Db, channelId: string): Promise<MemberRow[]> {
  const rows = await db
    .select({
      member: channelMembers,
      name: users.name,
      email: users.email,
      botName: bots.name,
    })
    .from(channelMembers)
    .leftJoin(
      users,
      and(eq(channelMembers.memberType, "user"), eq(channelMembers.memberId, users.id)),
    )
    .leftJoin(bots, and(eq(channelMembers.memberType, "bot"), eq(channelMembers.memberId, bots.id)))
    .where(eq(channelMembers.channelId, channelId))
    .orderBy(asc(channelMembers.joinedAt));
  return rows.map((row) => ({
    ...row.member,
    name: row.name ?? row.botName,
    email: row.email,
  }));
}

/** The people in a channel, by id: who may read one that is not the whole workspace's. */
export async function peopleOf(db: Db, channelId: string): Promise<string[]> {
  const rows = await db
    .select({ userId: channelMembers.memberId })
    .from(channelMembers)
    .where(and(eq(channelMembers.channelId, channelId), eq(channelMembers.memberType, "user")));
  return rows.map((row) => row.userId);
}

/** Whether a bot is one of the two in a DM: every message in such a room is a chat of its own. */
export async function isBotChat(db: Db, channel: Channel): Promise<boolean> {
  if (channel.type !== "dm") return false;
  const [bot] = await db
    .select({ id: channelMembers.id })
    .from(channelMembers)
    .where(and(eq(channelMembers.channelId, channel.id), eq(channelMembers.memberType, "bot")))
    .limit(1);
  return bot !== undefined;
}

export async function findMember(
  db: Db,
  channelId: string,
  memberType: "user" | "bot",
  memberId: string,
): Promise<ChannelMember | null> {
  const [row] = await db
    .select()
    .from(channelMembers)
    .where(
      and(
        eq(channelMembers.channelId, channelId),
        eq(channelMembers.memberType, memberType),
        eq(channelMembers.memberId, memberId),
      ),
    )
    .limit(1);
  return row ?? null;
}

/** Adding somebody already in the channel is not an error: the row stays as it was. */
export async function addMember(
  db: Db,
  values: { channelId: string; memberType: "user" | "bot"; memberId: string; role?: string },
): Promise<ChannelMember> {
  const [added] = await db
    .insert(channelMembers)
    .values({ ...values, role: values.role ?? "member" })
    .onConflictDoNothing()
    .returning();
  const row = added ?? (await findMember(db, values.channelId, values.memberType, values.memberId));
  if (!row) throw new Error("channel member insert returned no row");
  return row;
}

export async function removeMember(
  db: Db,
  channelId: string,
  memberType: "user" | "bot",
  memberId: string,
): Promise<boolean> {
  const removed = await db
    .delete(channelMembers)
    .where(
      and(
        eq(channelMembers.channelId, channelId),
        eq(channelMembers.memberType, memberType),
        eq(channelMembers.memberId, memberId),
      ),
    )
    .returning({ id: channelMembers.id });
  return removed.length > 0;
}

/** One conversation between the same people is made at a time, so two requests make one room. */
export async function lockRoomOf(tx: Db, workspaceId: string, people: string[]): Promise<void> {
  const lock = `room:${workspaceId}:${[...people].sort().join(":")}`;
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${lock}, 0))`);
}

/** The DM or the group whose members are exactly these people, when there is one. */
export async function findRoomOf(
  db: Db,
  workspaceId: string,
  type: "dm" | "group",
  people: string[],
): Promise<Channel | null> {
  const [first = ""] = people;
  // One of them is in it, and of all who are in it as many are these people as there are of them.
  const [row] = await db
    .select({ channel: channels })
    .from(channels)
    .innerJoin(channelMembers, eq(channelMembers.channelId, channels.id))
    .where(
      and(
        eq(channels.workspaceId, workspaceId),
        eq(channels.type, type),
        isNull(channels.archivedAt),
        inArray(
          channels.id,
          db
            .select({ id: channelMembers.channelId })
            .from(channelMembers)
            .where(and(eq(channelMembers.memberType, "user"), eq(channelMembers.memberId, first))),
        ),
      ),
    )
    .groupBy(channels.id)
    .having(
      and(
        eq(count(), people.length),
        eq(
          sql<number>`count(*) filter (where ${and(
            eq(channelMembers.memberType, "user"),
            inArray(channelMembers.memberId, people),
          )})`,
          people.length,
        ),
      ),
    )
    .orderBy(asc(channels.createdAt))
    .limit(1);
  return row?.channel ?? null;
}

/** Takes somebody out of every channel of a workspace, and answers with the ones they were in. */
export async function leaveEveryChannel(
  db: Db,
  workspaceId: string,
  userId: string,
): Promise<string[]> {
  const rows = await db
    .delete(channelMembers)
    .where(
      and(
        eq(channelMembers.memberType, "user"),
        eq(channelMembers.memberId, userId),
        inArray(
          channelMembers.channelId,
          db
            .select({ id: channels.id })
            .from(channels)
            .where(eq(channels.workspaceId, workspaceId)),
        ),
      ),
    )
    .returning({ channelId: channelMembers.channelId });
  return rows.map((row) => row.channelId);
}

/**
 * The room one person shares with one bot (spec §5.2 "DM-a-bot"; task 2.9): a DM whose two members
 * are exactly this person and this bot. There is one per pair, so opening the chat a second time
 * finds it rather than starting another.
 */
export async function findBotDm(
  db: Db,
  workspaceId: string,
  userId: string,
  botId: string,
): Promise<Channel | null> {
  const asBot = alias(channelMembers, "bot_member");
  const [row] = await db
    .select({ channel: channels })
    .from(channels)
    .innerJoin(
      channelMembers,
      and(
        eq(channelMembers.channelId, channels.id),
        eq(channelMembers.memberType, "user"),
        eq(channelMembers.memberId, userId),
      ),
    )
    .innerJoin(
      asBot,
      and(eq(asBot.channelId, channels.id), eq(asBot.memberType, "bot"), eq(asBot.memberId, botId)),
    )
    .where(
      and(
        eq(channels.workspaceId, workspaceId),
        eq(channels.type, "dm"),
        isNull(channels.archivedAt),
      ),
    )
    .orderBy(asc(channels.createdAt))
    .limit(1);
  return row?.channel ?? null;
}

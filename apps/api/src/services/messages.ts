/**
 * Messages (spec §5.2, §6, §7.1; task 2.2). What is said in a channel, what it said before it was
 * edited, what hangs off it in a thread, and what a person saved or pinned.
 *
 * Pure functions over `Db` and `Bus` (spec §9.1). A message is blocks, never a string: the composer
 * sends text and code, and bots send cards, and both go in the same column.
 */
import type { Bus } from "@perch/bus";
import type { Channel, Db, Message, MessageBlock } from "@perch/db";
import { messageBlocksSchema } from "@perch/db";
import type { ActorContext } from "../auth/authorize.ts";
import { PerchError } from "../errors.ts";
import { findMember, isBotChat, unreadCounts } from "../repos/channels.ts";
import { fileIdsIn, holdFiles } from "../repos/files.ts";
import { resolveRef } from "../repos/inbox.ts";
import {
  addReaction,
  alreadySent,
  bookmarkMessage,
  getMessage,
  insertMessage,
  listBookmarks,
  listEdits,
  listMessages,
  lockMessage,
  type MentionChanges,
  type MessageRow,
  markRead,
  markThreadRead,
  membersByHandle,
  newestId,
  pinMessage,
  removeReaction,
  rewriteMessageBlocks,
  setMentions,
  softDeleteMessage,
  unbookmarkMessage,
  unpinMessage,
} from "../repos/messages.ts";
import { canReadFile, visibleChannelIds } from "../repos/search.ts";
import { channelFor } from "./channels.ts";
import { tellResolved } from "./inbox.ts";
import { MESSAGE_CHARS } from "./limits.ts";

export type MessageDeps = { db: { db: Db }; bus: Bus };

/**
 * Mentions on the wire are `<@handle>` for a person and `<#name>` for a channel — the shape §7.3
 * already promises bots (`A bot posting <@dawn> triggers exactly the same mention path as a
 * human`). The composer writes them when somebody picks from its list; the client renders them
 * back as names. Bots and groups get their own prefix when they arrive (tasks 2.6 and 2.7).
 */
const MENTION = /<@([a-z0-9][a-z0-9._-]{0,63})>/gi;

/**
 * The part of a message that is its author talking. A bot's card is not: a permission it asks for
 * and how its session ended are Perch's sentences around an agent's words, or around whatever the
 * agent had read, and a handle in there names nobody (ADR-0198).
 */
export function spokenBlocks(message: Pick<Message, "authorType" | "blocks">): MessageBlock[] {
  return message.authorType === "bot"
    ? message.blocks.filter((block) => block.type === "text")
    : message.blocks;
}

export function mentionedHandles(blocks: MessageBlock[]): string[] {
  const found = new Set<string>();
  for (const block of blocks) {
    const text = "text" in block && typeof block.text === "string" ? block.text : "";
    for (const match of text.matchAll(MENTION)) {
      const handle = match[1];
      if (handle) found.add(handle.toLowerCase());
    }
  }
  return [...found];
}

/** The people a message is naming: whoever is in its channel, but for its author. */
export async function namedIn(
  db: Db,
  message: Pick<Message, "authorType" | "authorId" | "blocks" | "channelId">,
): Promise<string[]> {
  // A card Perch posted is nobody talking, so it names nobody (ADR-0198).
  if (message.authorType === "system") return [];
  const handles = mentionedHandles(spokenBlocks(message));
  const people = await membersByHandle(db, message.channelId, handles);
  return people.filter((id) => id !== message.authorId);
}

/**
 * Writes down whom a message names, whoever wrote it, which is what their count of mentions is made
 * from. The answer is what that changed, for the event: an edit that keeps a mention is not a second
 * one.
 */
export async function noteMentions(db: Db, message: Message): Promise<MentionChanges> {
  return setMentions(db, message, await namedIn(db, message));
}

/**
 * Where a message is in the web app: its channel, opened at it. A reply opens in its thread, which
 * the page finds out from the message itself.
 */
export function messagePath(slug: string, message: Pick<Message, "id" | "channelId">): string {
  return `/${slug}/home/${message.channelId}?message=${message.id}`;
}

/** The same for a whole thread: its channel, with the thread open beside it. */
export function threadPath(slug: string, channelId: string, rootId: string): string {
  return `/${slug}/home/${channelId}?thread=${rootId}`;
}

/** Text typed into the composer, as the one block it is. Empty text is not a message. */
export function textBlocks(text: string): MessageBlock[] {
  const trimmed = text.trim();
  if (!trimmed) throw PerchError.validation("a message needs something in it");
  return [{ type: "text", text: trimmed }];
}

/**
 * The cards Perch posts about its own work: a session, a diff, a race, a deploy, the merge queue,
 * a background run, preflight, an orchestrator's plan, a webhook delivery. Each is a record Perch
 * vouches for — the transcript draws it as trusted and some of them carry an action (a race's
 * Pick) or a link into the app — so each is written only by the service that did the work, which
 * inserts it directly. A person composing a message, or a bot over the Bot API, sends what spec
 * §5.2 calls a message's own blocks: text, code, a file, a tool card, the interactive ones.
 */
export const SYSTEM_CARD_TYPES: ReadonlySet<string> = new Set([
  "diff_card",
  "session_card",
  "webhook_card",
  "deploy_card",
  "race_card",
  "preflight_card",
  "background_card",
  "queue_card",
  "plan_card",
]);

/** How much there is to read in a value, and to download with it: every text in it, args and all. */
function charsIn(value: unknown): number {
  if (typeof value === "string") return value.length;
  if (typeof value !== "object" || value === null) return 1;
  let sum = 0;
  for (const [key, one] of Object.entries(value)) {
    sum += Array.isArray(value) ? 1 + charsIn(one) : charsIn(one) + key.length;
  }
  return sum;
}

/** A block, without the words every one of its type has. */
function charsOf({ type: _type, ...block }: MessageBlock): number {
  return Object.values(block).reduce<number>((sum, one) => sum + charsIn(one), 0);
}

function readBlocks(blocks: unknown): MessageBlock[] {
  const parsed = messageBlocksSchema.safeParse(blocks);
  if (!parsed.success) throw PerchError.validation("those blocks are not a message");
  if (parsed.data.length === 0) throw PerchError.validation("a message needs something in it");
  const card = parsed.data.find((block) => SYSTEM_CARD_TYPES.has(block.type));
  if (card) {
    throw PerchError.validation(`a ${card.type} is posted by Perch itself, not sent as a message`, {
      type: card.type,
    });
  }
  if (parsed.data.reduce((sum, block) => sum + charsOf(block), 0) > MESSAGE_CHARS) {
    throw PerchError.validation(
      `a message has at most ${MESSAGE_CHARS} characters, all its blocks together; send more than that as a file`,
      { max: MESSAGE_CHARS },
    );
  }
  return parsed.data;
}

/** Whether a block says what somebody answered, which is Perch's to write when they do. */
function saysAnswered(block: MessageBlock): boolean {
  return (
    ("state" in block && block.state !== undefined) ||
    ("decision" in block && block.decision !== undefined)
  );
}

const NOT_ANSWERED =
  "who answered a question, and what, is written by Perch when they do; send the block without it";

/**
 * Blocks sent by a person (`POST` a message) or a bot over the Bot API, checked against the schema,
 * against the cards only Perch's own services write (ADR-0174), and against the size every message
 * has. A question arrives unanswered: the answer has somebody's name on it (ADR-0228).
 */
export function parseBlocks(blocks: unknown): MessageBlock[] {
  const read = readBlocks(blocks);
  if (read.some(saysAnswered)) throw PerchError.validation(NOT_ANSWERED);
  return read;
}

/** The same for an edit, which may send back the answers it read: `keepAnswers` looks at them. */
export function parseEditedBlocks(blocks: unknown): MessageBlock[] {
  return readBlocks(blocks);
}

/**
 * An edit, with every question in it that was answered as it was when it was: what it asked, too,
 * because the answer is to those words. An edit may leave such a block out, as it may take the
 * message down. An answer the message does not have is refused.
 */
export function keepAnswers(stored: MessageBlock[], sent: MessageBlock[]): MessageBlock[] {
  return sent.map((block) => {
    const was = block.id ? stored.find((one) => one.id === block.id) : undefined;
    if (was && saysAnswered(was)) return was;
    if (saysAnswered(block)) throw PerchError.validation(NOT_ANSWERED);
    return block;
  });
}

const CUT = "\n… (cut here: a message has at most 100,000 characters)";

/** What a bot has to say, as much of it as a message has: nobody is there to send it as a file. */
export function cutToMessage(text: string): string {
  if (text.length <= MESSAGE_CHARS) return text;
  return `${text.slice(0, MESSAGE_CHARS - CUT.length)}${CUT}`;
}

/** Everybody writes in a channel they are in, and nobody writes in one that is archived. */
export async function requireWriteable(
  deps: MessageDeps,
  channel: Channel,
  userId: string,
): Promise<void> {
  if (channel.archivedAt) throw PerchError.conflict("this channel is archived");
  const inside = await findMember(deps.db.db, channel.id, "user", userId);
  if (!inside) throw PerchError.conflict("join this channel before writing in it");
}

/** The channel a card goes into: one the caller may open, and write in as they would a message. */
export async function channelToWriteIn(
  deps: MessageDeps,
  workspaceId: string,
  channelId: string,
  userId: string,
): Promise<Channel> {
  const channel = await channelFor(deps, workspaceId, channelId, userId);
  await requireWriteable(deps, channel, userId);
  return channel;
}

/**
 * A `file` block points at a file its author can read, in this workspace (task 2.3, ADR-0094). A file
 * is as private as where it was said, so saying one again would otherwise hand it to whoever knows its
 * id. What the message has already is its own to keep. Within the transaction that writes the message,
 * which holds the files until it is there.
 */
export async function requireReadableFiles(
  tx: Db,
  input: {
    workspaceId: string;
    blocks: MessageBlock[];
    /** What the message says now, when it is being changed: read under its lock (`lockMessage`). */
    already?: MessageBlock[] | undefined;
    author: { type: "user" | "bot"; id: string };
    /** The channels its author can read. */
    channels: () => Promise<string[]>;
  },
): Promise<void> {
  const had = fileIdsIn([{ blocks: input.already ?? [] }]);
  const ids = fileIdsIn([{ blocks: input.blocks }]).filter((id) => !had.includes(id));
  if (ids.length === 0) return;
  const found = await holdFiles(tx, input.workspaceId, ids);
  const scope = await input.channels();
  for (const id of ids) {
    const file = found.get(id);
    // One answer for all of them: which it was would say that a file with this id exists.
    if (!file || !(await canReadFile(tx, file, input.author, scope))) {
      throw PerchError.validation("that file is not one you can post here");
    }
  }
}

type PageOptions = {
  before?: string | undefined;
  after?: string | undefined;
  limit?: number | undefined;
};

export async function messages(
  deps: MessageDeps,
  channel: Channel,
  userId: string,
  options: PageOptions & { ids?: string[] | undefined },
): Promise<MessageRow[]> {
  return listMessages(deps.db.db, channel.id, userId, options);
}

/** A page of a thread's replies: the newest ones, or those before or after one of them. */
export async function thread(
  deps: MessageDeps,
  channel: Channel,
  rootId: string,
  userId: string,
  options: PageOptions = {},
): Promise<MessageRow[]> {
  return listMessages(deps.db.db, channel.id, userId, {
    ...options,
    threadRootId: rootId,
    limit: options.limit ?? 200,
  });
}

export type PostInput = {
  channel: Channel;
  userId: string;
  blocks: MessageBlock[];
  threadRootId?: string | undefined;
  /** "Also send to channel" (spec §5.2): the reply is in the flow as well as in its thread. */
  inChannel?: boolean | undefined;
  /** The id the author's client gave it, a UUIDv7: sent twice, it is one message. */
  clientId?: string | undefined;
  by: ActorContext;
};

/**
 * A message, and whom it names: all of it or none, so an error
 * means nothing was said. Sent again with the same client id, because the answer never arrived, it
 * is the message that is already there, and nobody is told twice.
 */
export async function post(deps: MessageDeps, input: PostInput): Promise<Message> {
  const { channel, clientId } = input;
  const { message, fresh } = await deps.db.db.transaction(async (tx) => {
    const within = { ...deps, db: { db: tx } };
    // First, because what has changed since (an archive, somebody leaving) does not unsay it.
    const sent = clientId
      ? await alreadySent(tx, { channelId: channel.id, userId: input.userId, clientId })
      : null;
    if (sent) return { message: sent, fresh: false };
    await requireWriteable(within, channel, input.userId);
    await requireReadableFiles(tx, {
      workspaceId: channel.workspaceId,
      blocks: input.blocks,
      author: { type: "user", id: input.userId },
      channels: () => visibleChannelIds(tx, channel.workspaceId, input.userId),
    });
    let threadRootId: string | null = null;
    if (input.threadRootId) {
      const root = await getMessage(tx, input.threadRootId);
      if (!root || root.channelId !== channel.id) throw PerchError.notFound("message");
      // A thread is one deep: replying to a reply joins the same thread (spec §5.2).
      threadRootId = root.threadRootId ?? root.id;
    }
    const inserted = await insertMessage(tx, {
      workspaceId: channel.workspaceId,
      channelId: channel.id,
      threadRootId,
      authorType: "user",
      authorId: input.userId,
      blocks: input.blocks,
      inChannel: threadRootId !== null && input.inChannel === true,
      clientId,
    });
    await noteMentions(tx, inserted);
    return { message: inserted, fresh: true };
  });
  if (!fresh) return message;
  const { threadRootId, inChannel } = message;
  await deps.bus.publish(
    "message.created",
    {
      workspaceId: channel.workspaceId,
      channelId: channel.id,
      messageId: message.id,
      ...(threadRootId ? { threadRootId } : {}),
      ...(inChannel ? { inChannel } : {}),
      authorType: "user" as const,
      authorId: input.userId,
    },
    input.by,
  );
  return message;
}

/**
 * Editing is the author's own; the history keeps what was there (spec §5.2). An archived channel is
 * a record, so nothing in it is rewritten.
 */
export async function edit(
  deps: MessageDeps,
  input: {
    channel: Channel;
    message: Message;
    userId: string;
    blocks: MessageBlock[];
    by: ActorContext;
  },
): Promise<Message> {
  if (input.message.deletedAt) throw PerchError.conflict("that message is gone");
  if (input.message.authorType !== "user" || input.message.authorId !== input.userId) {
    throw PerchError.forbidden("only the person who wrote a message edits it");
  }
  if (input.channel.archivedAt) throw PerchError.conflict("this channel is archived");
  // The row is locked until all of it is written, so of two edits at once the names are the last
  // one's, and what the history keeps is the version this one replaced.
  const { row, mentions } = await deps.db.db.transaction(async (tx) => {
    const current = await lockMessage(tx, input.message.id);
    if (!current) throw PerchError.conflict("that message is gone");
    const by = { type: "user" as const, id: input.userId };
    await requireReadableFiles(tx, {
      workspaceId: input.channel.workspaceId,
      blocks: input.blocks,
      already: current.blocks,
      author: by,
      channels: () => visibleChannelIds(tx, input.channel.workspaceId, input.userId),
    });
    const row = await rewriteMessageBlocks(
      tx,
      input.message.id,
      (now) => keepAnswers(now.blocks, input.blocks),
      by,
    );
    if (!row) throw PerchError.conflict("that message is gone");
    return { row, mentions: await noteMentions(tx, row) };
  });
  await deps.bus.publish(
    "message.updated",
    {
      workspaceId: input.channel.workspaceId,
      channelId: input.channel.id,
      messageId: row.id,
      ...mentions,
    },
    input.by,
  );
  return row;
}

/** What a message said before. A deleted message said nothing, then or now. */
export async function history(deps: MessageDeps, message: Message) {
  if (message.deletedAt) return [];
  return listEdits(deps.db.db, message.id);
}

/**
 * Deleting is the author's, or an admin's when something has to go (spec §5.2). In an archived
 * channel only the admin may: the record stays as it was unless it has to change.
 */
export async function remove(
  deps: MessageDeps,
  input: {
    channel: Channel;
    message: Message;
    userId: string;
    canModerate: boolean;
    by: ActorContext;
  },
): Promise<void> {
  const mine = input.message.authorType === "user" && input.message.authorId === input.userId;
  if (!mine && !input.canModerate) {
    throw PerchError.forbidden("only the person who wrote a message deletes it");
  }
  if (input.message.deletedAt) return;
  if (input.channel.archivedAt && !input.canModerate) {
    throw PerchError.conflict("this channel is archived");
  }
  // Two deletes of one message are one: whichever lands second finds nothing to take down, and
  // nobody is told twice.
  if (!(await softDeleteMessage(deps.db.db, input.message))) return;
  await deps.bus.publish(
    "message.deleted",
    {
      workspaceId: input.channel.workspaceId,
      channelId: input.channel.id,
      messageId: input.message.id,
    },
    input.by,
  );
}

export async function pin(
  deps: MessageDeps,
  input: { channel: Channel; message: Message; userId: string; pinned: boolean; by: ActorContext },
): Promise<void> {
  await requireWriteable(deps, input.channel, input.userId);
  if (input.pinned) {
    await pinMessage(deps.db.db, {
      channelId: input.channel.id,
      messageId: input.message.id,
      pinnedBy: input.userId,
    });
  } else {
    await unpinMessage(deps.db.db, input.channel.id, input.message.id);
  }
  // A pin is something about the message, so it travels as the message changing.
  await deps.bus.publish(
    "message.updated",
    {
      workspaceId: input.channel.workspaceId,
      channelId: input.channel.id,
      messageId: input.message.id,
    },
    input.by,
  );
}

/**
 * An emoji, as a reaction is allowed to be (task 2.3): a handful of code points and nothing that
 * would make a pill something other than an emoji — no whitespace, no controls, no essay.
 */
export function parseEmoji(raw: string): string {
  const emoji = raw.trim();
  const points = [...emoji];
  if (points.length === 0 || points.length > 8 || emoji.length > 64) {
    throw PerchError.validation("that is not an emoji");
  }
  // biome-ignore lint/suspicious/noControlCharactersInRegex: refusing control characters is the point.
  if (/[\s\u0000-\u001f\u007f]/.test(emoji)) throw PerchError.validation("that is not an emoji");
  return emoji;
}

/**
 * Putting an emoji on a message, or taking yours off (spec §5.2; task 2.3). A reaction is the
 * channel's, so it needs the channel: everybody in the room sees it, and only people in the room
 * may add one.
 */
export async function react(
  deps: MessageDeps,
  input: {
    channel: Channel;
    message: Message;
    userId: string;
    emoji: string;
    on: boolean;
    by: ActorContext;
  },
): Promise<void> {
  await requireWriteable(deps, input.channel, input.userId);
  if (input.message.deletedAt) throw PerchError.conflict("that message is gone");
  const values = {
    messageId: input.message.id,
    memberType: "user" as const,
    memberId: input.userId,
    emoji: parseEmoji(input.emoji),
  };
  const changed = input.on
    ? await addReaction(deps.db.db, values)
    : await removeReaction(deps.db.db, values);
  // Reacting twice is the reaction you already had: nothing changed, so nobody is told.
  if (!changed) return;
  await deps.bus.publish(
    input.on ? "reaction.added" : "reaction.removed",
    {
      workspaceId: input.channel.workspaceId,
      channelId: input.channel.id,
      messageId: input.message.id,
      emoji: values.emoji,
      memberType: "user" as const,
      memberId: input.userId,
    },
    input.by,
  );
}

/** A bookmark is one person's own Later list: nobody else sees it, so nothing is published. */
export async function bookmark(
  deps: MessageDeps,
  input: { message: Message; userId: string; saved: boolean; note?: string | undefined },
): Promise<void> {
  if (input.saved) {
    await bookmarkMessage(deps.db.db, {
      userId: input.userId,
      messageId: input.message.id,
      note: input.note ?? null,
    });
  } else {
    await unbookmarkMessage(deps.db.db, input.userId, input.message.id);
  }
}

/**
 * One person's Later list in one workspace (spec §4). A bookmark is kept when its channel is left,
 * so what it points at is checked against the channels this person can open now — the same scope
 * search uses — every time the list is read.
 */
export async function bookmarks(
  deps: MessageDeps,
  input: {
    workspaceId: string;
    userId: string;
    before?: string | undefined;
    limit?: number | undefined;
  },
): Promise<MessageRow[]> {
  return listBookmarks(deps.db.db, {
    userId: input.userId,
    workspaceId: input.workspaceId,
    scope: await visibleChannelIds(deps.db.db, input.workspaceId, input.userId),
    before: input.before,
    limit: input.limit,
  });
}

/**
 * Where somebody has read up to (ADR-0215). Reading a channel to its end reads all of it: what named
 * them there, and the replies that have come in their threads. A reply that was read is its thread's
 * alone, and so is every message in a chat with a bot, where each chat is a thread and the one that
 * is open says nothing about the others. A thread that was read is off the inbox as well.
 */
export async function read(
  deps: MessageDeps,
  input: { channel: Channel; userId: string; messageId: string; by: ActorContext },
): Promise<void> {
  const message = await getMessage(deps.db.db, input.messageId);
  if (!message || message.channelId !== input.channel.id) throw PerchError.notFound("message");
  const { userId } = input;
  const { db } = deps.db;
  const channelId = input.channel.id;
  const chat = await isBotChat(db, input.channel);
  let moved = false;
  if (chat || message.threadRootId) {
    const threadRootId = message.threadRootId ?? message.id;
    moved = await markThreadRead(db, { userId, threadRootId, lastReadMessageId: message.id });
    const answered = { kind: "reply", refType: "thread", refId: threadRootId, userId } as const;
    await tellResolved(deps.bus, await resolveRef(db, answered), input.by);
  }
  const newest = await newestId(db, channelId, "all");
  if (chat) {
    // Every chat has been read: the room says so too, and what came before is not counted again.
    const left = (await unreadCounts(db, userId, [channelId])).has(channelId);
    if (!left && newest) {
      moved = (await markRead(db, { userId, channelId, lastReadMessageId: newest })) || moved;
    }
  } else if (!message.threadRootId || message.inChannel) {
    const atTheEnd = message.id === (await newestId(db, channelId, "flow"));
    const lastReadMessageId = atTheEnd && newest ? newest : message.id;
    moved = (await markRead(db, { userId, channelId, lastReadMessageId })) || moved;
  }
  // Read before, on another device or in a tab that was slower: there is nothing to tell anybody.
  if (!moved) return;
  await deps.bus.publish(
    "read_state.updated",
    {
      workspaceId: input.channel.workspaceId,
      userId: input.userId,
      channelId: input.channel.id,
      lastReadMessageId: input.messageId,
    },
    input.by,
  );
}

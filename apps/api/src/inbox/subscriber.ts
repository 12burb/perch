/**
 * The approval inbox (spec §5.7 "one queue for permission prompts, preflight results, PRs awaiting
 * review, budget alerts, failed bot runs, chain breakers, intake, mentions"; task 2.10).
 *
 * It subscribes to the bus like push and audit do (spec §9.1): nothing that asks a person for
 * something has to know the inbox exists. What the item says is written here, once, so the queue —
 * and the phone — read in a single query (ADR-0100).
 */
import type { Bus, Unsubscribe } from "@perch/bus";
import type { Channel, Db, InboxKind, InboxPayload, Message } from "@perch/db";
import { schema } from "@perch/db";
import { eq } from "drizzle-orm";
import type { Logger } from "../logging.ts";
import { getBot, getBotToolCall } from "../repos/bots.ts";
import { findMember, getChannel } from "../repos/channels.ts";
import { getConnection } from "../repos/connections.ts";
import { addItem, forgetMessage, resolveRef, resolveSessionPermissions } from "../repos/inbox.ts";
import { authorNameOf, getMessage, hasReadThread, peopleInThread } from "../repos/messages.ts";
import { getSession } from "../repos/sessions.ts";
import { findMembership } from "../repos/workspaces.ts";
import { visibleTo } from "../services/channels.ts";
import { tellResolved } from "../services/inbox.ts";
import { messagePath, namedIn, threadPath } from "../services/messages.ts";
import { askedDetail, exactly } from "../services/permission-cards.ts";

const { workspaces } = schema;

export type InboxSubscriberDeps = {
  bus: Bus;
  db: { db: Db };
  log: Logger;
};

/** The first line of what was said, which is all an inbox row has room for. */
function preview(blocks: { type: string }[]): string {
  const said = blocks
    .map((block) => ("text" in block && typeof block.text === "string" ? block.text : ""))
    .join(" ")
    .replace(/<@([a-z0-9._-]+)>/gi, "@$1")
    .replace(/<#([a-z0-9._-]+)>/gi, "#$1")
    .trim();
  return said.length > 200 ? `${said.slice(0, 197)}…` : said;
}

/** A channel by its name; a room that has none is a conversation. */
function placeOf(channel: Pick<Channel, "name"> | null): string {
  return channel?.name ? `#${channel.name}` : "a chat";
}

export function startInboxSubscriber(deps: InboxSubscriberDeps): Unsubscribe {
  const db = deps.db.db;

  /** Where in this Perch a person lands when they open an item. */
  const slugOf = async (workspaceId: string): Promise<string> => {
    const [row] = await db
      .select({ slug: workspaces.slug })
      .from(workspaces)
      .where(eq(workspaces.id, workspaceId))
      .limit(1);
    return row?.slug ?? workspaceId;
  };

  const put = async (input: {
    workspaceId: string;
    userId: string;
    kind: InboxKind;
    refType: string;
    refId: string;
    payload: InboxPayload;
  }) => {
    // Whoever an item is for may have left since: a bot's owner, whose session it was, somebody a
    // channel still lists. The workspace is asked, whatever led here (ADR-0199).
    if (!(await findMembership(db, input.workspaceId, input.userId))) return;
    const item = await addItem(db, input);
    await deps.bus.publish(
      "inbox.item_created",
      {
        workspaceId: input.workspaceId,
        userId: input.userId,
        inboxItemId: item.id,
        kind: input.kind,
      },
      // Personal: an item goes to its own inbox topic and nowhere a workspace can watch.
      { actor: { type: "system" }, topics: [`inbox:${input.userId}`] },
    );
  };

  /** Dealt with, wherever that was: every device that shows the item hears that it is not waiting. */
  const resolved = async (ref: Parameters<typeof resolveRef>[1]) =>
    tellResolved(deps.bus, await resolveRef(db, ref));

  /** A line about a message for each of these people: that it names them, or answers their thread. */
  const about = async (
    message: Message,
    kind: "mention" | "reply",
    people: string[],
  ): Promise<void> => {
    if (people.length === 0 || message.deletedAt) return;
    const channel = await getChannel(db, message.channelId);
    if (!channel) return;
    const said = await authorNameOf(db, message);
    const url = messagePath(await slugOf(message.workspaceId), message);
    const { threadRootId } = message;
    const ref =
      kind === "reply"
        ? ({ kind, refType: "thread", refId: threadRootId ?? message.id } as const)
        : ({ kind, refType: "message", refId: message.id } as const);
    const did = kind === "reply" ? "replied in a thread" : "named you";
    const payload = {
      title: `${said} ${did} in ${placeOf(channel)}`,
      body: preview(message.blocks),
      url,
    };
    for (const userId of people) {
      if (!(await findMember(db, channel.id, "user", userId))) continue;
      await put({ workspaceId: message.workspaceId, userId, ...ref, payload });
      // Whoever has the thread open may have read it by now, before there was a line to take away.
      if (
        kind === "reply" &&
        threadRootId &&
        (await hasReadThread(db, { userId, threadRootId, messageId: message.id }))
      ) {
        await resolved({ ...ref, userId });
      }
    }
    // And it may have been taken down by now, with its words, before there was a line to clear.
    const now = await getMessage(db, message.id);
    if (now?.deletedAt) await tellResolved(deps.bus, await forgetMessage(db, now));
  };

  const guard = async (what: string, run: () => Promise<void>): Promise<void> => {
    try {
      await run();
    } catch (error) {
      // An inbox that fails is a row somebody does not see, never the thing that caused it.
      deps.log.warn({ err: error }, `inbox: ${what} failed`);
    }
  };

  const offs: Unsubscribe[] = [
    // An agent is waiting on a person (spec §5.7 "the phone gets what needs a human").
    deps.bus.subscribe("session.permission_requested", (event) =>
      guard("a permission", async () => {
        const { workspaceId, sessionId, permissionId, tool, seq } = event.payload;
        const session = await getSession(db, sessionId);
        if (!session) return;
        const slug = await slugOf(workspaceId);
        await put({
          workspaceId,
          userId: session.userId,
          kind: "permission",
          refType: "session_permission",
          refId: `${sessionId}:${permissionId}`,
          payload: {
            title: session.title ?? "A session needs you",
            body: tool,
            ...(await askedDetail(db, { sessionId, permissionId, seq })),
            url: `/${slug}/code?session=${sessionId}`,
          },
        });
      }),
    ),
    // Answered is done, wherever it was answered.
    deps.bus.subscribe("session.permission_answered", (event) =>
      guard("answering a permission", async () => {
        const { sessionId, permissionId } = event.payload;
        await resolved({
          kind: "permission",
          refType: "session_permission",
          refId: `${sessionId}:${permissionId}`,
        });
      }),
    ),
    // And so is a round that ended without its answer: stopped, failed, or cut off.
    deps.bus.subscribe("session.status", (event) =>
      guard("a round ending", async () => {
        const { sessionId, status } = event.payload;
        if (!["idle", "stopped", "ended", "error"].includes(status)) return;
        const session = await getSession(db, sessionId);
        if (session) await tellResolved(deps.bus, await resolveSessionPermissions(db, session));
      }),
    ),
    // A bot wants to use a connection a person has to say yes to (spec §3.5 "requires_permission
    // tools return pending + inbox item"; task 3.6). The one who asked the bot is the one asked.
    deps.bus.subscribe("bot.permission_requested", (event) =>
      guard("a bot's permission", async () => {
        const { workspaceId, botId, callId, channelId, tool, requestedBy } = event.payload;
        const bot = await getBot(db, botId);
        if (!bot) return;
        const channel = await getChannel(db, channelId);
        const call = await getBotToolCall(db, callId);
        const thread = call?.threadRootId;
        const slug = await slugOf(workspaceId);
        // A schedule or a webhook set it off: then it is the bot's owner who answers for it.
        const userId = requestedBy ?? bot.ownerId;
        // The arguments are built from the thread, so they are for whoever can read it (ADR-0176).
        const reads = channel !== null && (await visibleTo(deps, channel, userId));
        await put({
          workspaceId,
          userId,
          kind: "permission",
          refType: "bot_tool_call",
          refId: callId,
          payload: {
            title: `${bot.name} wants to use ${tool}`,
            body: `in ${placeOf(channel)}`,
            ...(call && reads ? { detail: exactly(call.args) } : {}),
            url: thread ? threadPath(slug, channelId, thread) : `/${slug}/home/${channelId}`,
          },
        });
      }),
    ),
    // Answered is done, wherever it was answered.
    deps.bus.subscribe("bot.permission_answered", (event) =>
      guard("answering a bot's permission", async () => {
        await resolved({
          kind: "permission",
          refType: "bot_tool_call",
          refId: event.payload.callId,
        });
      }),
    ),
    // The rails paused a thread and want somebody to say whether it carries on (spec §5.4).
    deps.bus.subscribe("bot.chain_breaker", (event) =>
      guard("a chain breaker", async () => {
        const { workspaceId, threadRootId, reason } = event.payload;
        const root = await getMessage(db, threadRootId);
        if (!root) return;
        // Whoever began the thread; for one a bot's schedule began, the bot's owner (ADR-0214).
        const bot = root.authorType === "bot" ? await getBot(db, root.authorId) : null;
        const userId = root.authorType === "user" ? root.authorId : bot?.ownerId;
        if (!userId) return;
        const channel = await getChannel(db, root.channelId);
        const slug = await slugOf(workspaceId);
        await put({
          workspaceId,
          userId,
          kind: "chain",
          refType: "thread",
          refId: threadRootId,
          payload: {
            title: `A thread in ${placeOf(channel)} is paused`,
            body: reason,
            url: threadPath(slug, root.channelId, threadRootId),
          },
        });
      }),
    ),
    // Money, and a bot that could not answer: both are their owner's to deal with.
    deps.bus.subscribe("budget.exceeded", (event) =>
      guard("a budget", async () => {
        const { workspaceId, subjectType, subjectId, spentUsd, limitUsd } = event.payload;
        if (subjectType !== "bot") return;
        const bot = await getBot(db, subjectId);
        if (!bot) return;
        const slug = await slugOf(workspaceId);
        await put({
          workspaceId,
          userId: bot.ownerId,
          kind: "budget",
          refType: "bot",
          refId: bot.id,
          payload: {
            title: `@${bot.handle} has spent what it may today`,
            body: `$${spentUsd.toFixed(2)} of $${limitUsd.toFixed(2)}`,
            url: `/${slug}/settings`,
          },
        });
      }),
    ),
    deps.bus.subscribe("bot.run_failed", (event) =>
      guard("a failed run", async () => {
        const { workspaceId, botId, runId, error } = event.payload;
        const bot = await getBot(db, botId);
        if (!bot) return;
        const slug = await slugOf(workspaceId);
        await put({
          workspaceId,
          userId: bot.ownerId,
          kind: "bot_failure",
          refType: "bot_run",
          refId: runId,
          payload: {
            title: `@${bot.handle} could not answer`,
            body: error,
            url: `/${slug}/settings`,
          },
        });
      }),
    ),
    // A connection its provider no longer takes is whoever connected it to sign in to again.
    deps.bus.subscribe("connection.failed", (event) =>
      guard("a failed connection", async () => {
        const { workspaceId, connectionId, error } = event.payload;
        const connection = await getConnection(db, connectionId);
        // Somebody's own model key has events of the same names, and says so where it is used.
        if (!connection) return;
        const { account } = connection.metadata;
        await put({
          workspaceId,
          userId: connection.ownerId,
          kind: "connection",
          refType: "connection",
          refId: connectionId,
          payload: {
            title: `${account ? `${connection.provider} (${account})` : connection.provider} has to be connected again`,
            body: error,
            url: `/${await slugOf(workspaceId)}/settings`,
          },
        });
      }),
    ),
    ...(["connection.refreshed", "connection.revoked"] as const).map((over) =>
      deps.bus.subscribe(over, (event) =>
        guard("a connection that is over it", async () => {
          const refId = event.payload.connectionId;
          await resolved({ kind: "connection", refType: "connection", refId });
        }),
      ),
    ),
    // Being named, and being answered, are what a person puts there themselves, by talking (spec §5.2).
    deps.bus.subscribe("message.created", (event) =>
      guard("a message", async () => {
        const message = await getMessage(db, event.payload.messageId);
        if (!message) return;
        const named = await namedIn(db, message);
        // A bot's answer is in the unread count of whoever asked, and is written after it is posted;
        // the inbox has what people say (ADR-0215).
        const { threadRootId } = message;
        const answered =
          threadRootId && message.authorType === "user"
            ? await peopleInThread(db, threadRootId)
            : [];
        await about(message, "mention", named);
        // One line for a thread, about the last thing said in it. Whoever it named has theirs.
        const others = answered.filter((id) => id !== message.authorId && !named.includes(id));
        await about(message, "reply", others);
      }),
    ),
    // Named later: in an edit, or by a bot whose answer is finished now (ADR-0220).
    deps.bus.subscribe("message.updated", (event) =>
      guard("a changed message", async () => {
        const { messageId, named } = event.payload;
        const message = named ? await getMessage(db, messageId) : null;
        if (message && named) await about(message, "mention", named);
      }),
    ),
    // What a message said goes with it, from here as well.
    deps.bus.subscribe("message.deleted", (event) =>
      guard("a deleted message", async () => {
        const message = await getMessage(db, event.payload.messageId);
        if (message) await tellResolved(deps.bus, await forgetMessage(db, message));
      }),
    ),
  ];

  return () => {
    for (const off of offs) off();
  };
}

/**
 * Messages over REST (spec §7.1 `.../channels/{c}/messages?before&after&limit`,
 * `/api/messages/{m}` with PATCH, DELETE and thread; task 2.2).
 *
 * A message is blocks. The composer sends `text` and the api makes the one block it is; a bot sends
 * blocks. Paging is by message id, which is time-ordered (ADR-0025), so `before` is "older than
 * this" and `after` is "newer than this" without a cursor of its own.
 */
import { createRoute, type OpenAPIHono, z } from "@hono/zod-openapi";
import type { Channel, FileRow, MessageEdit } from "@perch/db";
import { actorOf, authorize } from "../auth/authorize.ts";
import { currentUser, requireUser } from "../auth/middleware.ts";
import type { AppEnv, Deps } from "../context.ts";
import { PerchError } from "../errors.ts";
import { fileIdsIn, filesByIds } from "../repos/files.ts";
import type { MessageRow } from "../repos/messages.ts";
import { getMessage, getMessageRow, listPinned } from "../repos/messages.ts";
import { sharedFacts } from "../repos/threads.ts";
import { channelFor, channelToOpen } from "../services/channels.ts";
import { act } from "../services/interactions.ts";
import { messageText } from "../services/limits.ts";
import {
  bookmark,
  bookmarks,
  edit,
  history,
  messages as listChannelMessages,
  parseBlocks,
  parseEditedBlocks,
  pin,
  post,
  react,
  read,
  remove,
  textBlocks,
  thread,
} from "../services/messages.ts";
import { fileBody, fileSchema } from "./files.ts";
import { errorResponses, SESSION_OR_BEARER } from "./shared.ts";

const channelParam = z.object({ ws: z.uuid(), channel: z.uuid() });
const messageParam = z.object({ ws: z.uuid(), message: z.uuid() });
const workspaceParam = z.object({ ws: z.uuid() });

const blockSchema = z.looseObject({ type: z.string() });
/** What the wire calls a block: the discriminator, and whatever else that kind carries. */
type Block = z.infer<typeof blockSchema>;

const messageSchema = z
  .object({
    id: z.uuid(),
    channel_id: z.uuid(),
    thread_root_id: z.uuid().nullable(),
    in_channel: z
      .boolean()
      .openapi({ description: "A reply that was also sent to the channel, which shows it too" }),
    author_type: z.enum(["user", "bot", "system"]),
    author_id: z.uuid(),
    author_name: z.string().nullable(),
    author_handle: z.string().nullable(),
    blocks: z.array(blockSchema),
    reply_count: z.number().int(),
    reactions: z
      .array(z.object({ emoji: z.string(), count: z.number().int(), mine: z.boolean() }))
      .openapi({ description: "One pill per emoji, in the order they were first put there" }),
    files: z
      .array(fileSchema)
      .openapi({ description: "The files this message's blocks point at, in block order" }),
    pinned: z.boolean(),
    bookmarked: z.boolean(),
    edited_at: z.string().nullable(),
    deleted_at: z.string().nullable(),
    created_at: z.string(),
  })
  .openapi("Message");

const messagesSchema = z.object({ messages: z.array(messageSchema) }).openapi("Messages");

const editSchema = z
  .object({
    id: z.uuid(),
    blocks: z.array(blockSchema),
    edited_by_id: z.uuid(),
    at: z.string(),
  })
  .openapi("MessageEdit");

const postBody = z
  .object({
    /** What the composer types. Either this or `blocks`. */
    text: messageText.optional(),
    blocks: z.array(blockSchema).max(50).optional(),
    /** Replying: the message this hangs off, or any message already in that thread. */
    thread_root_id: z.uuid().optional(),
    in_channel: z.boolean().optional().openapi({
      description: "With a reply: it is in the channel's own flow as well as in its thread",
    }),
    client_id: z.uuidv7().optional().openapi({
      description:
        "An id you make for this message, a UUIDv7, so that sending it again is safe: the answer is the message already stored under it. The stored message's id ends with this id's last two groups.",
    }),
  })
  .openapi("PostMessage");

const patchBody = z
  .object({
    text: messageText.optional(),
    blocks: z.array(blockSchema).max(50).optional(),
    pinned: z.boolean().optional(),
    bookmarked: z.boolean().optional(),
  })
  .openapi("PatchMessage");

const readBody = z.object({ message_id: z.uuid() }).openapi("MarkRead");

const reactionBody = z.object({ emoji: z.string().min(1).max(64) }).openapi("Reaction");

const reactionParam = z.object({ ws: z.uuid(), message: z.uuid(), emoji: z.string().min(1) });

const interactionBody = z
  .object({
    /** Which block was acted on. A block without an id cannot be one (task 2.5). */
    block_id: z.string().min(1).max(200),
    /** What was chosen or typed: `value` for a button or select, `decision` for approve_deny, one entry per field for a form. */
    values: z.record(z.string(), z.string().max(10_000)).optional(),
  })
  .openapi("Interaction");

/** Which page: older than a message, newer than one, and how many. */
const pageQuery = z.object({
  before: z.uuid().optional(),
  after: z.uuid().optional(),
  limit: z.coerce.number().int().min(1).max(200).optional(),
});

/** How many messages may be named in one read. */
const MAX_IDS = 100;

const listRoute = createRoute({
  method: "get",
  path: "/api/workspaces/{ws}/channels/{channel}/messages",
  tags: ["messages"],
  summary: "A page of a channel, oldest first",
  middleware: [requireUser] as const,
  security: SESSION_OR_BEARER,
  request: {
    params: channelParam,
    query: pageQuery.extend({
      ids: z
        .string()
        .transform((list) => list.split(","))
        .pipe(z.array(z.uuid()).max(MAX_IDS))
        .optional()
        .openapi({
          type: "string",
          description: `In place of a page: these messages, by id and separated by commas (at most ${MAX_IDS}), replies in threads included. Whatever is not in this channel is left out.`,
        }),
    }),
  },
  responses: {
    200: { description: "Messages", content: { "application/json": { schema: messagesSchema } } },
    ...errorResponses(403, 404),
  },
});

const postRoute = createRoute({
  method: "post",
  path: "/api/workspaces/{ws}/channels/{channel}/messages",
  tags: ["messages"],
  summary: "Say something, or reply in a thread",
  middleware: [requireUser] as const,
  security: SESSION_OR_BEARER,
  request: {
    params: channelParam,
    body: { content: { "application/json": { schema: postBody } } },
  },
  responses: {
    201: { description: "The message", content: { "application/json": { schema: messageSchema } } },
    ...errorResponses(403, 404, 409, 422),
  },
});

const threadRoute = createRoute({
  method: "get",
  path: "/api/workspaces/{ws}/messages/{message}/thread",
  tags: ["messages"],
  summary: "A thread: its root and the newest replies",
  description:
    "The newest `limit` replies (200 by default), oldest first, after the message they answer. With `before` or `after` it is that page of the replies alone.",
  middleware: [requireUser] as const,
  security: SESSION_OR_BEARER,
  request: { params: messageParam, query: pageQuery },
  responses: {
    200: { description: "The thread", content: { "application/json": { schema: messagesSchema } } },
    ...errorResponses(403, 404),
  },
});

const factsRoute = createRoute({
  method: "get",
  path: "/api/threads/{root}/facts",
  tags: ["messages"],
  summary: "What the bots working in a thread have written down for each other",
  middleware: [requireUser] as const,
  security: SESSION_OR_BEARER,
  request: { params: z.object({ root: z.uuid() }) },
  responses: {
    200: {
      description: "The facts, by key",
      content: {
        "application/json": {
          schema: z.object({
            facts: z.array(
              z
                .object({
                  key: z.string(),
                  value: z.unknown(),
                  updated_by: z.object({ type: z.enum(["user", "bot"]), id: z.uuid() }),
                  updated_at: z.string(),
                })
                .openapi("ThreadFact"),
            ),
          }),
        },
      },
    },
    ...errorResponses(403, 404),
  },
});

const patchRoute = createRoute({
  method: "patch",
  path: "/api/workspaces/{ws}/messages/{message}",
  tags: ["messages"],
  summary: "Edit it, pin it, or save it for later",
  middleware: [requireUser] as const,
  security: SESSION_OR_BEARER,
  request: {
    params: messageParam,
    body: { content: { "application/json": { schema: patchBody } } },
  },
  responses: {
    200: { description: "The message", content: { "application/json": { schema: messageSchema } } },
    ...errorResponses(403, 404, 409, 422),
  },
});

const deleteRoute = createRoute({
  method: "delete",
  path: "/api/workspaces/{ws}/messages/{message}",
  tags: ["messages"],
  summary: "Take it down",
  description:
    "The author's, or a moderator's. In an archived channel only a moderator may (409 otherwise).",
  middleware: [requireUser] as const,
  security: SESSION_OR_BEARER,
  request: { params: messageParam },
  responses: { 204: { description: "Gone" }, ...errorResponses(403, 404, 409) },
});

const historyRoute = createRoute({
  method: "get",
  path: "/api/workspaces/{ws}/messages/{message}/edits",
  tags: ["messages"],
  summary: "What it said before",
  middleware: [requireUser] as const,
  security: SESSION_OR_BEARER,
  request: { params: messageParam },
  responses: {
    200: {
      description: "Edits, newest first",
      content: { "application/json": { schema: z.object({ edits: z.array(editSchema) }) } },
    },
    ...errorResponses(403, 404),
  },
});

const pinsRoute = createRoute({
  method: "get",
  path: "/api/workspaces/{ws}/channels/{channel}/pins",
  tags: ["messages"],
  summary: "The pinned messages of a channel",
  middleware: [requireUser] as const,
  security: SESSION_OR_BEARER,
  request: { params: channelParam },
  responses: {
    200: { description: "Pinned", content: { "application/json": { schema: messagesSchema } } },
    ...errorResponses(403, 404),
  },
});

const bookmarksRoute = createRoute({
  method: "get",
  path: "/api/workspaces/{ws}/bookmarks",
  tags: ["messages"],
  summary: "What you saved for later in this workspace, newest save first",
  description:
    "Only messages in channels you can open now: a bookmark outlives a membership, and a message in a channel you have left is not listed.",
  middleware: [requireUser] as const,
  security: SESSION_OR_BEARER,
  request: {
    params: workspaceParam,
    query: z.object({
      /** The page after this message's bookmark: older saves. */
      before: z.uuid().optional(),
      limit: z.coerce.number().int().min(1).max(200).optional(),
    }),
  },
  responses: {
    200: { description: "Bookmarks", content: { "application/json": { schema: messagesSchema } } },
    ...errorResponses(403, 404),
  },
});

const reactRoute = createRoute({
  method: "post",
  path: "/api/workspaces/{ws}/messages/{message}/reactions",
  tags: ["messages"],
  summary: "Put an emoji on it",
  middleware: [requireUser] as const,
  security: SESSION_OR_BEARER,
  request: {
    params: messageParam,
    body: { content: { "application/json": { schema: reactionBody } } },
  },
  responses: {
    200: { description: "The message", content: { "application/json": { schema: messageSchema } } },
    ...errorResponses(403, 404, 409, 422),
  },
});

const unreactRoute = createRoute({
  method: "delete",
  path: "/api/workspaces/{ws}/messages/{message}/reactions/{emoji}",
  tags: ["messages"],
  summary: "Take yours off",
  middleware: [requireUser] as const,
  security: SESSION_OR_BEARER,
  request: { params: reactionParam },
  responses: {
    200: { description: "The message", content: { "application/json": { schema: messageSchema } } },
    ...errorResponses(403, 404, 409, 422),
  },
});

const interactRoute = createRoute({
  method: "post",
  path: "/api/workspaces/{ws}/messages/{message}/interactions",
  tags: ["messages"],
  summary: "Act on an interactive block",
  description:
    "Records the answer in the block itself and posts interaction.received to the bot that owns it (spec §5.2, §7.3).",
  middleware: [requireUser] as const,
  security: SESSION_OR_BEARER,
  request: {
    params: messageParam,
    body: { content: { "application/json": { schema: interactionBody } } },
  },
  responses: {
    200: {
      description: "The message, with the block answered",
      content: { "application/json": { schema: messageSchema } },
    },
    ...errorResponses(403, 404, 409, 422),
  },
});

const readRoute = createRoute({
  method: "post",
  path: "/api/workspaces/{ws}/channels/{channel}/read",
  tags: ["messages"],
  summary: "Mark a channel read up to a message",
  description:
    "The last message of the channel's flow reads the whole channel. A reply reads its thread, and any message of a chat with a bot reads that chat.",
  middleware: [requireUser] as const,
  security: SESSION_OR_BEARER,
  request: {
    params: channelParam,
    body: { content: { "application/json": { schema: readBody } } },
  },
  responses: { 204: { description: "Marked" }, ...errorResponses(403, 404) },
});

function messageBody(row: MessageRow, files: Map<string, FileRow>) {
  return {
    id: row.id,
    channel_id: row.channelId,
    thread_root_id: row.threadRootId,
    in_channel: row.inChannel,
    author_type: row.authorType,
    author_id: row.authorId,
    author_name: row.authorName,
    author_handle: row.authorHandle,
    blocks: row.blocks as Block[],
    reply_count: row.replyCount,
    reactions: row.reactions,
    files: fileIdsIn([row])
      .map((id) => files.get(id))
      .filter((file): file is FileRow => Boolean(file))
      .map(fileBody),
    pinned: row.pinned,
    bookmarked: row.bookmarked,
    edited_at: row.editedAt ? row.editedAt.toISOString() : null,
    deleted_at: row.deletedAt ? row.deletedAt.toISOString() : null,
    created_at: row.createdAt.toISOString(),
  };
}

function editBody(row: MessageEdit) {
  return {
    id: row.id,
    blocks: row.blocks as Block[],
    edited_by_id: row.editedById,
    at: row.createdAt.toISOString(),
  };
}

export function registerMessages(app: OpenAPIHono<AppEnv>, deps: Deps): void {
  /** The channel a message is in, refused the same way the channel itself would be. */
  const channelOfMessage = async (
    ws: string,
    messageId: string,
    userId: string,
    through: typeof channelFor = channelFor,
  ) => {
    const message = await getMessage(deps.db.db, messageId);
    if (!message || message.workspaceId !== ws) throw PerchError.notFound("message");
    const channel: Channel = await through(deps, ws, message.channelId, userId);
    return { message, channel };
  };

  /** A page of one workspace, with the files its blocks point at fetched once for the whole page. */
  const bodies = async (rows: MessageRow[]) => {
    const [first] = rows;
    if (!first) return [];
    const files = await filesByIds(deps.db.db, first.workspaceId, fileIdsIn(rows));
    return rows.map((row) => messageBody(row, files));
  };

  const rowOf = async (id: string, userId: string) => {
    const row = await getMessageRow(deps.db.db, id, userId);
    if (!row) throw PerchError.notFound("message");
    const [body] = await bodies([row]);
    if (!body) throw PerchError.notFound("message");
    return body;
  };

  app.openapi(listRoute, async (c) => {
    const { ws, channel: channelId } = c.req.valid("param");
    const query = c.req.valid("query");
    await authorize(c, deps, "messages.read", { type: "workspace", id: ws });
    const user = currentUser(c);
    const channel = await channelToOpen(deps, ws, channelId, user.id);
    const rows = await listChannelMessages(deps, channel, user.id, query);
    return c.json({ messages: await bodies(rows) }, 200);
  });

  app.openapi(postRoute, async (c) => {
    const { ws, channel: channelId } = c.req.valid("param");
    const body = c.req.valid("json");
    await authorize(c, deps, "messages.write", { type: "workspace", id: ws });
    const user = currentUser(c);
    const channel = await channelFor(deps, ws, channelId, user.id);
    const blocks = body.blocks ? parseBlocks(body.blocks) : textBlocks(body.text ?? "");
    const message = await post(deps, {
      channel,
      userId: user.id,
      blocks,
      ...(body.thread_root_id ? { threadRootId: body.thread_root_id } : {}),
      inChannel: body.in_channel,
      clientId: body.client_id,
      by: actorOf(c),
    });
    return c.json(await rowOf(message.id, user.id), 201);
  });

  app.openapi(factsRoute, async (c) => {
    const root = await getMessage(deps.db.db, c.req.valid("param").root);
    if (!root) throw PerchError.notFound("thread");
    await authorize(c, deps, "messages.read", { type: "workspace", id: root.workspaceId });
    // As the messages of the thread are read: by whoever may see the channel.
    await channelToOpen(deps, root.workspaceId, root.channelId, currentUser(c).id);
    const facts = await sharedFacts(deps.db.db, root.threadRootId ?? root.id);
    return c.json(
      {
        facts: facts.map((row) => ({
          key: row.key,
          value: row.value as unknown,
          updated_by: { type: row.updatedByType, id: row.updatedById },
          updated_at: row.updatedAt.toISOString(),
        })),
      },
      200,
    );
  });

  app.openapi(threadRoute, async (c) => {
    const { ws, message: messageId } = c.req.valid("param");
    await authorize(c, deps, "messages.read", { type: "workspace", id: ws });
    const user = currentUser(c);
    const { message, channel } = await channelOfMessage(ws, messageId, user.id, channelToOpen);
    const rootId = message.threadRootId ?? message.id;
    const query = c.req.valid("query");
    const replies = await thread(deps, channel, rootId, user.id, query);
    const root =
      query.before || query.after ? null : await getMessageRow(deps.db.db, rootId, user.id);
    return c.json({ messages: await bodies([...(root ? [root] : []), ...replies]) }, 200);
  });

  app.openapi(patchRoute, async (c) => {
    const { ws, message: messageId } = c.req.valid("param");
    const body = c.req.valid("json");
    await authorize(c, deps, "messages.write", { type: "workspace", id: ws });
    const user = currentUser(c);
    const { message, channel } = await channelOfMessage(ws, messageId, user.id);
    if (body.text !== undefined || body.blocks !== undefined) {
      const blocks = body.blocks ? parseEditedBlocks(body.blocks) : textBlocks(body.text ?? "");
      await edit(deps, { channel, message, userId: user.id, blocks, by: actorOf(c) });
    }
    if (body.pinned !== undefined) {
      await pin(deps, { channel, message, userId: user.id, pinned: body.pinned, by: actorOf(c) });
    }
    if (body.bookmarked !== undefined) {
      await bookmark(deps, { message, userId: user.id, saved: body.bookmarked });
    }
    return c.json(await rowOf(messageId, user.id), 200);
  });

  app.openapi(deleteRoute, async (c) => {
    const { ws, message: messageId } = c.req.valid("param");
    await authorize(c, deps, "messages.write", { type: "workspace", id: ws });
    const user = currentUser(c);
    const { message, channel } = await channelOfMessage(ws, messageId, user.id);
    // Taking down somebody else's needs more than writing: ask, but do not refuse the whole call.
    const canModerate = await authorize(c, deps, "messages.moderate", { type: "workspace", id: ws })
      .then(() => true)
      .catch(() => false);
    await remove({ ...deps }, { channel, message, userId: user.id, canModerate, by: actorOf(c) });
    return c.body(null, 204);
  });

  app.openapi(historyRoute, async (c) => {
    const { ws, message: messageId } = c.req.valid("param");
    await authorize(c, deps, "messages.read", { type: "workspace", id: ws });
    const user = currentUser(c);
    const { message } = await channelOfMessage(ws, messageId, user.id);
    const edits = await history(deps, message);
    return c.json({ edits: edits.map(editBody) }, 200);
  });

  app.openapi(pinsRoute, async (c) => {
    const { ws, channel: channelId } = c.req.valid("param");
    await authorize(c, deps, "messages.read", { type: "workspace", id: ws });
    const user = currentUser(c);
    const channel = await channelToOpen(deps, ws, channelId, user.id);
    const rows = await listPinned(deps.db.db, channel.id, user.id);
    return c.json({ messages: await bodies(rows) }, 200);
  });

  app.openapi(bookmarksRoute, async (c) => {
    const { ws } = c.req.valid("param");
    const query = c.req.valid("query");
    await authorize(c, deps, "messages.read", { type: "workspace", id: ws });
    const rows = await bookmarks(deps, {
      workspaceId: ws,
      userId: currentUser(c).id,
      before: query.before,
      limit: query.limit,
    });
    return c.json({ messages: await bodies(rows) }, 200);
  });

  app.openapi(reactRoute, async (c) => {
    const { ws, message: messageId } = c.req.valid("param");
    const body = c.req.valid("json");
    await authorize(c, deps, "messages.write", { type: "workspace", id: ws });
    const user = currentUser(c);
    const { message, channel } = await channelOfMessage(ws, messageId, user.id);
    await react(deps, {
      channel,
      message,
      userId: user.id,
      emoji: body.emoji,
      on: true,
      by: actorOf(c),
    });
    return c.json(await rowOf(messageId, user.id), 200);
  });

  app.openapi(unreactRoute, async (c) => {
    const { ws, message: messageId, emoji } = c.req.valid("param");
    await authorize(c, deps, "messages.write", { type: "workspace", id: ws });
    const user = currentUser(c);
    const { message, channel } = await channelOfMessage(ws, messageId, user.id);
    await react(deps, {
      channel,
      message,
      userId: user.id,
      // A path segment arrives percent-encoded, and the router has already decoded it once;
      // decoding it again would turn a literal `%` into a thrown URIError.
      emoji,
      on: false,
      by: actorOf(c),
    });
    return c.json(await rowOf(messageId, user.id), 200);
  });

  app.openapi(interactRoute, async (c) => {
    const { ws, message: messageId } = c.req.valid("param");
    const body = c.req.valid("json");
    // Acting on a block is saying something in the channel: the same permission, the same refusal.
    await authorize(c, deps, "messages.write", { type: "workspace", id: ws });
    const user = currentUser(c);
    const { message, channel } = await channelOfMessage(ws, messageId, user.id);
    await act(deps, {
      channel,
      message,
      userId: user.id,
      ...(user.name ? { userName: user.name } : {}),
      blockId: body.block_id,
      values: body.values ?? {},
      by: actorOf(c),
    });
    return c.json(await rowOf(messageId, user.id), 200);
  });

  app.openapi(readRoute, async (c) => {
    const { ws, channel: channelId } = c.req.valid("param");
    const body = c.req.valid("json");
    await authorize(c, deps, "messages.read", { type: "workspace", id: ws });
    const user = currentUser(c);
    const channel = await channelFor(deps, ws, channelId, user.id);
    await read(deps, {
      channel,
      userId: user.id,
      messageId: body.message_id,
      by: actorOf(c),
    });
    return c.body(null, 204);
  });
}

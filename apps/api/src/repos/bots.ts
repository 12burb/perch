/**
 * bots, bot_installs, bot_runs and bot_memories (spec §6; task 2.6). The ledger is the point of
 * `bot_runs`: a budget is only real if what has been spent can be counted.
 */
import type {
  Bot,
  BotChain,
  BotInstall,
  BotMemory,
  BotRun,
  BotToolCall,
  CodingSession,
  Db,
  InboxItem,
  NewBot,
  NewBotChain,
  NewBotRun,
  NewBotToolCall,
} from "@perch/db";
import { schema } from "@perch/db";
import {
  and,
  asc,
  desc,
  eq,
  gte,
  inArray,
  isNull,
  ne,
  notExists,
  or,
  type SQL,
  sql,
} from "drizzle-orm";
import { resolveBot } from "./inbox.ts";
import { mayMove, moved } from "./sessions.ts";
import { storable, storableText } from "./storable.ts";

const {
  bots,
  botInstalls,
  botRuns,
  botMemories,
  botChains,
  botToolCalls,
  channels,
  channelMembers,
  codingSessions,
  messages,
  usageEvents,
} = schema;

/** The bots this person can see: the workspace's own, plus their own private ones. */
export async function listBots(db: Db, workspaceId: string, userId: string): Promise<Bot[]> {
  return db
    .select()
    .from(bots)
    .where(
      and(
        eq(bots.workspaceId, workspaceId),
        or(eq(bots.visibility, "workspace"), eq(bots.ownerId, userId)),
      ),
    )
    .orderBy(asc(bots.handle));
}

export async function getBot(db: Db, id: string): Promise<Bot | null> {
  const [row] = await db.select().from(bots).where(eq(bots.id, id)).limit(1);
  return row ?? null;
}

export async function botByHandle(
  db: Db,
  workspaceId: string,
  handle: string,
): Promise<Bot | null> {
  const [row] = await db
    .select()
    .from(bots)
    .where(and(eq(bots.workspaceId, workspaceId), eq(bots.handle, handle)))
    .limit(1);
  return row ?? null;
}

/** The names behind a page of messages, so a bot's line says who said it. */
export async function botsByIds(db: Db, ids: string[]): Promise<Map<string, Bot>> {
  const out = new Map<string, Bot>();
  if (ids.length === 0) return out;
  const rows = await db.select().from(bots).where(inArray(bots.id, ids));
  for (const row of rows) out.set(row.id, row);
  return out;
}

export async function insertBot(db: Db, values: NewBot): Promise<Bot> {
  const [row] = await db.insert(bots).values(values).returning();
  if (!row) throw new Error("bot insert returned no row");
  return row;
}

export async function updateBot(db: Db, id: string, values: Partial<NewBot>): Promise<Bot | null> {
  const [row] = await db.update(bots).set(values).where(eq(bots.id, id)).returning();
  return row ?? null;
}

/**
 * Deletes a bot and ends the sessions it had open, which are the answer. In one transaction: the
 * delete takes the bot off its sessions' rows, and a session that then named only the bot's owner
 * would go on as them (ADR-0196). The bot's row is locked first, so a session being opened for it is
 * either on the list or refused.
 *
 * What it spent stays on its owner's budget (ADR-0206). The ledger says whose bot it was; a row from
 * before it did is told here, while there is still a bot to ask. What it had put in people's inboxes is
 * resolved with it.
 *
 * Its places in the channels go with it: nothing in the database ties a member to a bot, and one left
 * behind has no name and nobody can take it out. `channels` are the ones it was in.
 */
export async function deleteBot(
  db: Db,
  id: string,
  why: string,
): Promise<{ sessions: CodingSession[]; items: InboxItem[]; channels: string[] }> {
  return db.transaction(async (tx) => {
    const [bot] = await tx
      .select({ ownerId: bots.ownerId, workspaceId: bots.workspaceId })
      .from(bots)
      .where(eq(bots.id, id))
      .for("update");
    if (bot) {
      await tx
        .update(usageEvents)
        .set({ ownerId: bot.ownerId, updatedAt: new Date() })
        .where(
          and(
            eq(usageEvents.workspaceId, bot.workspaceId),
            eq(usageEvents.actorId, id),
            isNull(usageEvents.ownerId),
          ),
        );
    }
    const sessions = await tx
      .update(codingSessions)
      .set(moved("ended", why))
      .where(and(eq(codingSessions.botId, id), mayMove("ended")))
      .returning();
    const items = await resolveBot(tx, id);
    const seats = await tx
      .delete(channelMembers)
      .where(and(eq(channelMembers.memberType, "bot"), eq(channelMembers.memberId, id)))
      .returning({ channelId: channelMembers.channelId });
    await tx.delete(bots).where(eq(bots.id, id));
    return { sessions, items, channels: seats.map((seat) => seat.channelId) };
  });
}

/** Putting a bot in a channel: the install, and the membership that lets it read and write. */
export async function installBot(
  db: Db,
  input: { botId: string; channelId: string; scopes?: BotInstall["scopes"] },
): Promise<BotInstall> {
  const [row] = await db
    .insert(botInstalls)
    .values({
      botId: input.botId,
      channelId: input.channelId,
      ...(input.scopes ? { scopes: input.scopes } : {}),
    })
    .onConflictDoUpdate({
      target: [botInstalls.botId, botInstalls.channelId],
      set: { scopes: input.scopes ?? {}, updatedAt: new Date() },
    })
    .returning();
  if (!row) throw new Error("bot install returned no row");
  await db
    .insert(channelMembers)
    .values({ channelId: input.channelId, memberType: "bot", memberId: input.botId })
    .onConflictDoNothing();
  return row;
}

export async function uninstallBot(db: Db, botId: string, channelId: string): Promise<boolean> {
  const rows = await db
    .delete(botInstalls)
    .where(and(eq(botInstalls.botId, botId), eq(botInstalls.channelId, channelId)))
    .returning({ id: botInstalls.id });
  await db
    .delete(channelMembers)
    .where(
      and(
        eq(channelMembers.channelId, channelId),
        eq(channelMembers.memberType, "bot"),
        eq(channelMembers.memberId, botId),
      ),
    );
  return rows.length > 0;
}

/** One install: this bot in this room, with the scopes that narrow what it may do there. */
export async function findInstall(
  db: Db,
  botId: string,
  channelId: string,
): Promise<BotInstall | null> {
  const [row] = await db
    .select()
    .from(botInstalls)
    .where(and(eq(botInstalls.botId, botId), eq(botInstalls.channelId, channelId)))
    .limit(1);
  return row ?? null;
}

/** Where a bot has been put, the first place first. */
export async function installsOf(db: Db, botId: string): Promise<BotInstall[]> {
  return db
    .select()
    .from(botInstalls)
    .where(eq(botInstalls.botId, botId))
    .orderBy(asc(botInstalls.createdAt), asc(botInstalls.id));
}

/** Every bot installed in this channel, with the install beside it. */
export async function botsInChannel(
  db: Db,
  channelId: string,
): Promise<{ bot: Bot; install: BotInstall }[]> {
  return db
    .select({ bot: bots, install: botInstalls })
    .from(botInstalls)
    .innerJoin(bots, eq(bots.id, botInstalls.botId))
    .where(eq(botInstalls.channelId, channelId));
}

/** The channel a bot may post in by name or id, but only where it has been installed. */
export async function channelForBot(
  db: Db,
  botId: string,
  nameOrId: string,
): Promise<{ id: string; name: string | null; workspaceId: string } | null> {
  const rows = await db
    .select({ id: channels.id, name: channels.name, workspaceId: channels.workspaceId })
    .from(botInstalls)
    .innerJoin(channels, eq(channels.id, botInstalls.channelId))
    .where(eq(botInstalls.botId, botId));
  const want = nameOrId.replace(/^#/, "").toLowerCase();
  return (
    rows.find((row) => row.id.toLowerCase() === want || row.name?.toLowerCase() === want) ?? null
  );
}

export async function startRun(db: Db, values: NewBotRun): Promise<BotRun> {
  const [row] = await db.insert(botRuns).values(values).returning();
  if (!row) throw new Error("bot run insert returned no row");
  return row;
}

export async function finishRun(
  db: Db,
  id: string,
  values: {
    status: BotRun["status"];
    inputTokens?: number;
    outputTokens?: number;
    costUsd?: number;
    modelId?: string | null;
    error?: string | null;
  },
): Promise<BotRun | null> {
  const [row] = await db
    .update(botRuns)
    .set({
      status: values.status,
      endedAt: new Date(),
      ...(values.inputTokens === undefined ? {} : { inputTokens: values.inputTokens }),
      ...(values.outputTokens === undefined ? {} : { outputTokens: values.outputTokens }),
      ...(values.costUsd === undefined ? {} : { costUsd: values.costUsd.toFixed(6) }),
      ...(values.modelId === undefined ? {} : { modelId: values.modelId }),
      ...(values.error === undefined ? {} : { error: storable(values.error) }),
    })
    .where(eq(botRuns.id, id))
    .returning();
  return row ?? null;
}

/**
 * Runs a restart cut off, ended as `error` with the reason (ADR-0177). A run lives in the process
 * that started it, so one still `running` at boot is one nothing will finish — and agent presence
 * (task 3.19) would list it as working for ever.
 */
export function interruptRuns(db: Db, reason: string): Promise<BotRun[]> {
  return db
    .update(botRuns)
    .set({ status: "error", endedAt: new Date(), error: reason })
    .where(eq(botRuns.status, "running"))
    .returning();
}

/** Which message a run writes its answer into. */
export async function runWritesTo(db: Db, id: string, messageId: string): Promise<void> {
  await db.update(botRuns).set({ messageId }).where(eq(botRuns.id, id));
}

/** And the message it was, or null for a run that wrote none. */
export async function runWroteTo(db: Db, id: string): Promise<string | null> {
  const [row] = await db
    .select({ messageId: botRuns.messageId })
    .from(botRuns)
    .where(eq(botRuns.id, id));
  return row?.messageId ?? null;
}

/** The chain hops those runs were, ended the same way (spec §5.4's record of every hop). */
export function interruptHops(db: Db): Promise<BotChain[]> {
  return db
    .update(botChains)
    .set({ status: "error" })
    .where(eq(botChains.status, "running"))
    .returning();
}

/** Every run in a workspace that is still going (task 3.19), oldest first. */
export function runningRuns(db: Db, workspaceId: string): Promise<BotRun[]> {
  return db
    .select()
    .from(botRuns)
    .where(and(eq(botRuns.workspaceId, workspaceId), eq(botRuns.status, "running")))
    .orderBy(asc(botRuns.startedAt))
    .limit(200);
}

/** Which of these bots are still in the middle of answering something said in this thread. */
export async function botsAnswering(
  db: Db,
  botIds: readonly string[],
  threadRootId: string,
): Promise<Set<string>> {
  if (botIds.length === 0) return new Set();
  const said = db
    .select({ id: sql<string>`${messages.id}::text` })
    .from(messages)
    .where(or(eq(messages.id, threadRootId), eq(messages.threadRootId, threadRootId)));
  const rows = await db
    .select({ botId: botRuns.botId })
    .from(botRuns)
    .where(
      and(
        inArray(botRuns.botId, [...botIds]),
        inArray(botRuns.triggerRef, said),
        eq(botRuns.status, "running"),
      ),
    );
  return new Set(rows.map((row) => row.botId));
}

export async function listRuns(db: Db, botId: string, limit = 50): Promise<BotRun[]> {
  return db
    .select()
    .from(botRuns)
    .where(eq(botRuns.botId, botId))
    .orderBy(desc(botRuns.startedAt))
    .limit(Math.min(Math.max(limit, 1), 200));
}

/**
 * What a run's `triggerRef` may be shown as to somebody who opens only `visible` channels: the
 * message or the room it names when it is in one of those, and nothing otherwise. A schedule's is
 * its cron, which the bot's spec says anyway.
 */
export async function shownTriggerRefs(
  db: Db,
  runs: BotRun[],
  visible: string[],
): Promise<Map<string, string | null>> {
  const refs = runs.flatMap((run) =>
    run.triggerRef && !["schedule", "channel_join"].includes(run.trigger) ? [run.triggerRef] : [],
  );
  const said =
    refs.length > 0 && visible.length > 0
      ? await db
          .select({ id: messages.id })
          .from(messages)
          .where(and(inArray(messages.id, refs), inArray(messages.channelId, visible)))
      : [];
  const shown = new Set([...visible, ...said.map((row) => row.id)]);
  return new Map(
    runs.map((run) => {
      const open = run.trigger === "schedule" || shown.has(run.triggerRef ?? "");
      return [run.id, open ? run.triggerRef : null];
    }),
  );
}

/**
 * What this bot has spent since a moment, and how many times it has run since another. A run that was
 * refused answered nobody, so it takes nobody's turn.
 */
export async function spending(
  db: Db,
  botId: string,
  since: { day: Date; hour: Date },
): Promise<{ spentTodayUsd: number; runsThisHour: number }> {
  const [today] = await db
    .select({ total: sql<string>`coalesce(sum(${botRuns.costUsd}), 0)` })
    .from(botRuns)
    .where(and(eq(botRuns.botId, botId), gte(botRuns.startedAt, since.day)));
  const [hour] = await db
    .select({ runs: sql<number>`count(*)::int` })
    .from(botRuns)
    .where(
      and(
        eq(botRuns.botId, botId),
        gte(botRuns.startedAt, since.hour),
        ne(botRuns.status, "refused"),
      ),
    );
  return {
    spentTodayUsd: Number(today?.total ?? 0),
    runsThisHour: Number(hour?.runs ?? 0),
  };
}

/** What one of this bot's runs has come to lately, on average, or null when none has finished. */
export async function usualCost(db: Db, botId: string): Promise<number | null> {
  const last = db
    .select({ costUsd: botRuns.costUsd })
    .from(botRuns)
    .where(and(eq(botRuns.botId, botId), eq(botRuns.status, "done")))
    .orderBy(desc(botRuns.startedAt))
    .limit(20)
    .as("last");
  const [row] = await db.select({ usual: sql<string | null>`avg(${last.costUsd})` }).from(last);
  return row?.usual == null ? null : Number(row.usual);
}

export async function keepMemory(
  db: Db,
  values: {
    botId: string;
    scope: string;
    content: string;
    embedding?: number[] | null;
    metadata?: BotMemory["metadata"];
    sourceMessageId?: string | null;
  },
): Promise<BotMemory> {
  const [row] = await db
    .insert(botMemories)
    .values({
      botId: values.botId,
      scope: values.scope,
      content: storableText(values.content),
      ...(values.embedding ? { embedding: values.embedding } : {}),
      ...(values.metadata ? { metadata: storable(values.metadata) } : {}),
      ...(values.sourceMessageId ? { sourceMessageId: values.sourceMessageId } : {}),
    })
    .returning();
  if (!row) throw new Error("bot memory insert returned no row");
  return row;
}

export type MemoryQuery = {
  botId: string;
  query: string;
  scopes: string[];
  /** The room the bot is asked in. */
  channelId: string;
  limit: number;
};

/**
 * What a bot may recall in a room.
 *
 * A `global` memory whose message was said in a room not everybody can open is found only from that
 * room, `channelId` (ADR-0198). They are no longer written; this is for the ones that already were.
 */
function recallable(db: Db, input: MemoryQuery): SQL | undefined {
  const elsewhere = db
    .select({ id: messages.id })
    .from(messages)
    .innerJoin(channels, eq(channels.id, messages.channelId))
    .where(
      and(
        eq(messages.id, botMemories.sourceMessageId),
        ne(channels.type, "public"),
        ne(channels.id, input.channelId),
      ),
    );
  return and(
    eq(botMemories.botId, input.botId),
    input.scopes.length > 0 ? inArray(botMemories.scope, input.scopes) : undefined,
    or(ne(botMemories.scope, "global"), notExists(elsewhere)),
  );
}

/** What the bot kept that means the nearest thing, among the facts the same model made a vector of. */
export async function nearestMemories(
  db: Db,
  input: MemoryQuery & { vector: { values: number[]; model: string } },
): Promise<BotMemory[]> {
  const { values, model } = input.vector;
  return (
    db
      .select()
      .from(botMemories)
      .where(
        and(
          recallable(db, input),
          sql`${botMemories.embedding} is not null`,
          sql`${botMemories.metadata} ->> 'embeddedBy' = ${sql.param(model, botMemories.content)}`,
        ),
      )
      // Added to, so that it is worked out for this bot's facts and not looked up in the index over
      // everybody's: that one answers with the nearest of all of them, and few or none may be this bot's.
      .orderBy(sql`(${botMemories.embedding} <=> ${JSON.stringify(values)}::vector) + 0`)
      .limit(input.limit)
  );
}

const WORDS = new Intl.Segmenter("en", { granularity: "word" });

/**
 * The words of a question that say what it is about. Japanese, Chinese and Thai put no space between
 * theirs. A short word is in most of what was ever kept, except in a script where two signs are a noun.
 */
function wordsOf(query: string): string[] {
  const words = query
    .split(/[^\p{L}\p{M}\p{N}_]+/u)
    .flatMap((part) => [...WORDS.segment(part)].map((one) => one.segment));
  const telling = words.filter(
    (word) => word.length > 2 || /^(?=.*[\p{sc=Han}\p{sc=Hangul}\p{sc=Katakana}])../u.test(word),
  );
  return telling.length > 0 ? telling : words.filter((word) => word !== "");
}

/** The same by the words themselves, newest first, in whatever script they are written. */
export async function recallMemories(db: Db, input: MemoryQuery): Promise<BotMemory[]> {
  const where = recallable(db, input);
  const words = wordsOf(input.query).slice(0, 8);
  // A database may not know which letters outside ASCII are the same one in upper and lower case.
  const written = new Set(words.flatMap((word) => [word, word.toLowerCase()]));
  const matches = [...written].map(
    (word) => sql`${botMemories.content} ilike ${sql.param(`%${word}%`, botMemories.content)}`,
  );
  return db
    .select()
    .from(botMemories)
    .where(and(where, or(...matches)))
    .orderBy(desc(botMemories.createdAt))
    .limit(input.limit);
}

/** Every hop of one thread, oldest first: the chain as it happened (spec §5.4). */
export async function chainOf(db: Db, threadRootId: string): Promise<BotChain[]> {
  return db
    .select()
    .from(botChains)
    .where(eq(botChains.threadRootId, threadRootId))
    .orderBy(asc(botChains.createdAt), asc(botChains.id));
}

export async function startHop(db: Db, values: NewBotChain): Promise<BotChain> {
  const [row] = await db.insert(botChains).values(values).returning();
  if (!row) throw new Error("bot chain insert returned no row");
  return row;
}

export async function finishHop(
  db: Db,
  id: string,
  values: {
    status: BotChain["status"];
    tokens?: number;
    costUsd?: number;
    breakerReason?: string | null;
  },
): Promise<BotChain | null> {
  const [row] = await db
    .update(botChains)
    .set({
      status: values.status,
      ...(values.tokens === undefined ? {} : { tokens: values.tokens }),
      ...(values.costUsd === undefined ? {} : { costUsd: values.costUsd.toFixed(6) }),
      ...(values.breakerReason === undefined ? {} : { breakerReason: values.breakerReason }),
    })
    .where(eq(botChains.id, id))
    .returning();
  return row ?? null;
}

/** The bots of a workspace by handle, for a mention that names one. */
export async function botsByHandles(
  db: Db,
  workspaceId: string,
  handles: string[],
): Promise<Bot[]> {
  if (handles.length === 0) return [];
  return db
    .select()
    .from(bots)
    .where(and(eq(bots.workspaceId, workspaceId), inArray(bots.handle, handles)));
}

/** Every bot that came from one project's repository (task 3.1). */
export async function listSpecBots(db: Db, projectId: string): Promise<Bot[]> {
  return db
    .select()
    .from(bots)
    .where(eq(bots.sourceProjectId, projectId))
    .orderBy(asc(bots.sourcePath));
}

/** One workspace's bot by handle, whatever it came from: what a sync has to not collide with. */
export async function findBotByHandle(
  db: Db,
  workspaceId: string,
  handle: string,
): Promise<Bot | null> {
  const [row] = await db
    .select()
    .from(bots)
    .where(and(eq(bots.workspaceId, workspaceId), eq(bots.handle, handle)))
    .limit(1);
  return row ?? null;
}

/** The last scheduled run of each cron this bot has, so a list can say when it last fired. */
export async function lastScheduledRuns(
  db: Db,
  botId: string,
): Promise<Map<string, { at: Date; status: string; error: string | null }>> {
  const rows = await db
    .select({
      ref: botRuns.triggerRef,
      startedAt: botRuns.startedAt,
      status: botRuns.status,
      error: botRuns.error,
    })
    .from(botRuns)
    .where(and(eq(botRuns.botId, botId), eq(botRuns.trigger, "schedule")))
    .orderBy(desc(botRuns.startedAt))
    .limit(200);
  const out = new Map<string, { at: Date; status: string; error: string | null }>();
  for (const row of rows) {
    const ref = row.ref ?? "";
    if (out.has(ref)) continue;
    out.set(ref, { at: row.startedAt, status: row.status, error: row.error });
  }
  return out;
}

/** Whether one of the last `within` firings of a cron was refused for that reason. */
export async function refusedLately(
  db: Db,
  input: { botId: string; cron: string; reason: string; within: number },
): Promise<boolean> {
  const rows = await db
    .select({ status: botRuns.status, error: botRuns.error })
    .from(botRuns)
    .where(
      and(
        eq(botRuns.botId, input.botId),
        eq(botRuns.trigger, "schedule"),
        eq(botRuns.triggerRef, input.cron),
      ),
    )
    .orderBy(desc(botRuns.startedAt))
    .limit(input.within);
  return rows.some((row) => row.status === "refused" && row.error === input.reason);
}

/**
 * A tool call a bot wants to make and a person has to approve (task 3.6). What is shown and what is
 * sent are both the row's, so a character it cannot keep is replaced in all three.
 */
export async function insertBotToolCall(db: Db, values: NewBotToolCall): Promise<BotToolCall> {
  const [row] = await db
    .insert(botToolCalls)
    .values({ ...values, args: storable(values.args) })
    .returning();
  if (!row) throw new Error("insert bot_tool_calls returned no row");
  return row;
}

export async function getBotToolCall(db: Db, id: string): Promise<BotToolCall | null> {
  const [row] = await db.select().from(botToolCalls).where(eq(botToolCalls.id, id)).limit(1);
  return row ?? null;
}

export async function decideBotToolCall(
  db: Db,
  id: string,
  values: { status: BotToolCall["status"]; decidedBy?: string | null; error?: string | null },
): Promise<BotToolCall | null> {
  const [row] = await db
    .update(botToolCalls)
    .set({
      status: values.status,
      decidedAt: new Date(),
      ...(values.decidedBy === undefined ? {} : { decidedBy: values.decidedBy }),
      ...(values.error === undefined ? {} : { error: storable(values.error) }),
      updatedAt: new Date(),
    })
    .where(and(eq(botToolCalls.id, id), eq(botToolCalls.status, "pending")))
    .returning();
  return row ?? null;
}

/**
 * The outcome of a call that was already claimed, which `decideBotToolCall` cannot write: it only
 * moves a row out of `pending`, and by the time the gateway answers the row has already moved.
 */
export async function markBotToolCall(
  db: Db,
  id: string,
  values: { status: BotToolCall["status"]; error?: string | undefined },
): Promise<BotToolCall | null> {
  const [row] = await db
    .update(botToolCalls)
    .set({
      status: values.status,
      ...(values.error === undefined ? {} : { error: storable(values.error) }),
      updatedAt: new Date(),
    })
    .where(eq(botToolCalls.id, id))
    .returning();
  return row ?? null;
}

/** The calls of one bot that nobody has answered. */
export async function unansweredCallsOf(db: Db, botId: string): Promise<BotToolCall[]> {
  return await db
    .select()
    .from(botToolCalls)
    .where(and(eq(botToolCalls.botId, botId), eq(botToolCalls.status, "pending")));
}

/** What is still waiting on somebody, newest first: the workspace's open permission prompts. */
export async function pendingBotToolCalls(
  db: Db,
  workspaceId: string,
  limit = 50,
): Promise<BotToolCall[]> {
  return await db
    .select()
    .from(botToolCalls)
    .where(and(eq(botToolCalls.workspaceId, workspaceId), eq(botToolCalls.status, "pending")))
    .orderBy(desc(botToolCalls.createdAt))
    .limit(limit);
}

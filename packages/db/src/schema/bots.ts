/**
 * Bots (spec §6 `bots`, `bot_installs`, `bot_runs`, `bot_memories`; §5.3; task 2.6).
 *
 * A bot is a member of the workspace that happens not to be a person: it has a handle people type
 * after an `@`, a spec that says how it behaves, an owner who answers for it, and a ledger of what
 * it has spent. Everything it can do is in the spec; everything it has done is in `bot_runs`.
 */
import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  index,
  integer,
  jsonb,
  numeric,
  pgTable,
  text,
  uniqueIndex,
  uuid,
  vector,
} from "drizzle-orm/pg-core";
import { citext, id, timestamps, timestamptz } from "../columns.ts";
import type { BotBudget, BotInstallScopes, BotMemoryMetadata, BotSpec } from "../shapes/index.ts";
import { channels, messages } from "./chat.ts";
import { users } from "./identity.ts";
import { projects } from "./projects.ts";
import { workspaces } from "./tenancy.ts";

/** How a bot was made (spec §5.3 "four ways to make one"). */
export const BOT_LEVELS = ["ui", "spec", "code", "external"] as const;
export type BotLevel = (typeof BOT_LEVELS)[number];

export const BOT_VISIBILITIES = ["private", "workspace"] as const;
export type BotVisibility = (typeof BOT_VISIBILITIES)[number];

export const BOT_STATUSES = ["active", "paused", "disabled"] as const;
export type BotStatus = (typeof BOT_STATUSES)[number];

export const bots = pgTable(
  "bots",
  {
    id: id(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    /** What people type after an `@`; case-insensitive, like a person's. */
    handle: citext("handle").notNull(),
    name: text("name").notNull(),
    level: text("level").$type<BotLevel>().notNull().default("ui"),
    /** Persona, brain, tools, triggers, scope, memory and rate limit: the whole of how it behaves. */
    spec: jsonb("spec").$type<BotSpec>().notNull().default({}),
    ownerId: uuid("owner_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    visibility: text("visibility").$type<BotVisibility>().notNull().default("private"),
    /** An orchestrator may tag other bots (spec §5.4; task 2.7). */
    orchestrator: boolean("orchestrator").notNull().default(false),
    budget: jsonb("budget").$type<BotBudget>().notNull().default({}),
    status: text("status").$type<BotStatus>().notNull().default("active"),
    /**
     * A spec bot lives in a repository rather than in a form (spec §5.3; task 3.1): which project,
     * and the folder under `bots/` that is the bot. A bot made in the Forge has neither.
     */
    sourceProjectId: uuid("source_project_id").references(() => projects.id, {
      onDelete: "cascade",
    }),
    sourcePath: text("source_path"),
    /**
     * A code bot's own JavaScript (spec §5.3; task 3.2): `bots/<handle>/bot.js`, run in a QuickJS
     * sandbox instead of a model. Null for every other kind of bot.
     */
    code: text("code"),
    /**
     * Why a sync switched it off: its files stopped making sense, or are gone. Null when nothing is
     * wrong, and null on a bot a person switched off, which no sync turns on again (ADR-0212).
     */
    sourceError: text("source_error"),
    /** The brain somebody here gave a bot whose file names another; kept over every sync. */
    ownBrain: jsonb("own_brain").$type<BotSpec["brain"]>(),
    ...timestamps(),
  },
  (t) => [
    uniqueIndex("bots_workspace_handle_idx").on(t.workspaceId, t.handle),
    // A sync reads every bot of one project, so that is the index it needs.
    index("bots_source_project_idx").on(t.sourceProjectId),
    check("bots_level_check", sql`${t.level} in ('ui', 'spec', 'code', 'external')`),
    check("bots_visibility_check", sql`${t.visibility} in ('private', 'workspace')`),
    check("bots_status_check", sql`${t.status} in ('active', 'paused', 'disabled')`),
  ],
);

/** Where a bot has been put, and what it may do there. */
export const botInstalls = pgTable(
  "bot_installs",
  {
    id: id(),
    botId: uuid("bot_id")
      .notNull()
      .references(() => bots.id, { onDelete: "cascade" }),
    channelId: uuid("channel_id")
      .notNull()
      .references(() => channels.id, { onDelete: "cascade" }),
    scopes: jsonb("scopes").$type<BotInstallScopes>().notNull().default({}),
    /** On behalf of: the bot uses the caller's connections rather than its own (spec §6). */
    obo: boolean("obo").notNull().default(false),
    ...timestamps(),
  },
  (t) => [uniqueIndex("bot_installs_bot_channel_idx").on(t.botId, t.channelId)],
);

/**
 * What a bot token may do (spec §7.3). Slack-shaped on purpose: anybody who has written a Slack app
 * can read the list and know what it buys.
 */
export const BOT_SCOPES = [
  "chat:write",
  "chat:read",
  "channels:read",
  "files:write",
  "tools:call",
  "sessions:open",
  "work:write",
] as const;
export type BotScope = (typeof BOT_SCOPES)[number];

/**
 * A bot's own credential (spec §7.1 `.../bots (+ … tokens)`, §7.3; task 2.19). Only the hash is
 * kept: the token is shown once when it is minted and never again, like an api token.
 */
export const botTokens = pgTable(
  "bot_tokens",
  {
    id: id(),
    botId: uuid("bot_id")
      .notNull()
      .references(() => bots.id, { onDelete: "cascade" }),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    tokenHash: text("token_hash").notNull().unique(),
    /** Enough to tell two tokens apart in a list, and useless to anybody who reads it. */
    hint: text("hint").notNull(),
    scopes: jsonb("scopes").$type<BotScope[]>().notNull().default([]),
    createdBy: uuid("created_by").references(() => users.id, { onDelete: "set null" }),
    lastUsedAt: timestamptz("last_used_at"),
    expiresAt: timestamptz("expires_at"),
    revokedAt: timestamptz("revoked_at"),
    ...timestamps(),
  },
  (t) => [index("bot_tokens_bot_idx").on(t.botId)],
);

export type BotToken = typeof botTokens.$inferSelect;

export const BOT_RUN_STATUSES = ["running", "done", "error", "refused"] as const;
export type BotRunStatus = (typeof BOT_RUN_STATUSES)[number];

/** One turn of one bot: what set it off, what it cost, and how it ended. */
export const botRuns = pgTable(
  "bot_runs",
  {
    id: id(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    botId: uuid("bot_id")
      .notNull()
      .references(() => bots.id, { onDelete: "cascade" }),
    /** The trigger that fired: mention, dm, keyword, channel_join, reaction, schedule, webhook, test. */
    trigger: text("trigger").notNull(),
    /** What it fired on: a message id, a channel id, a cron key. */
    triggerRef: text("trigger_ref"),
    /** The message its answer is written into, so that one a restart cut off can say so. */
    messageId: uuid("message_id"),
    status: text("status").$type<BotRunStatus>().notNull().default("running"),
    engine: text("engine"),
    modelId: text("model_id"),
    inputTokens: integer("input_tokens").notNull().default(0),
    outputTokens: integer("output_tokens").notNull().default(0),
    costUsd: numeric("cost_usd", { precision: 12, scale: 6 }).notNull().default("0"),
    startedAt: timestamptz("started_at").notNull().defaultNow(),
    endedAt: timestamptz("ended_at"),
    error: text("error"),
    ...timestamps(),
  },
  (t) => [
    index("bot_runs_bot_started_idx").on(t.botId, t.startedAt.desc()),
    index("bot_runs_workspace_started_idx").on(t.workspaceId, t.startedAt.desc()),
    check("bot_runs_status_check", sql`${t.status} in ('running', 'done', 'error', 'refused')`),
  ],
);

/** What a bot chose to keep (spec §5.3 `remember`/`recall`). */
export const botMemories = pgTable(
  "bot_memories",
  {
    id: id(),
    botId: uuid("bot_id")
      .notNull()
      .references(() => bots.id, { onDelete: "cascade" }),
    /** Where it applies: `global`, a channel id, or a thread root id. */
    scope: text("scope").notNull().default("global"),
    content: text("content").notNull(),
    /**
     * Null when the bot's provider has no embedding model configured: recall falls back to the
     * words themselves rather than pretending to a vector it never computed (ADR-0096).
     */
    embedding: vector("embedding", { dimensions: 1024 }),
    metadata: jsonb("metadata").$type<BotMemoryMetadata>().notNull().default({}),
    /** The message that caused it, when one did. */
    sourceMessageId: uuid("source_message_id").references(() => messages.id, {
      onDelete: "set null",
    }),
    ...timestamps(),
  },
  (t) => [
    index("bot_memories_bot_scope_idx").on(t.botId, t.scope),
    index("bot_memories_embedding_idx")
      .using("hnsw", t.embedding.op("vector_cosine_ops"))
      .where(sql`${t.embedding} is not null`),
  ],
);

/** How one bot tags another (spec §5.4). */
export const CHAIN_MODES = ["consult", "handoff", "fanout"] as const;
export type ChainMode = (typeof CHAIN_MODES)[number];

export const CHAIN_STATUSES = ["running", "done", "error", "refused"] as const;
export type ChainStatus = (typeof CHAIN_STATUSES)[number];

/**
 * One hop of one chain (spec §5.4 "every hop audited (bot_chains)"; task 2.7): who tagged whom,
 * how far from the request that started it, what it cost, and — when the rails stopped it — why.
 */
export const botChains = pgTable(
  "bot_chains",
  {
    id: id(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    /** The message that started the whole thing: a person's, a schedule's, a webhook's. */
    rootMessageId: uuid("root_message_id").references(() => messages.id, { onDelete: "set null" }),
    threadRootId: uuid("thread_root_id")
      .notNull()
      .references(() => messages.id, { onDelete: "cascade" }),
    hop: integer("hop").notNull().default(1),
    fromType: text("from_type").$type<"user" | "bot" | "system">().notNull(),
    fromId: uuid("from_id").notNull(),
    toBotId: uuid("to_bot_id")
      .notNull()
      .references(() => bots.id, { onDelete: "cascade" }),
    mode: text("mode").$type<ChainMode>().notNull().default("consult"),
    status: text("status").$type<ChainStatus>().notNull().default("running"),
    tokens: integer("tokens").notNull().default(0),
    costUsd: numeric("cost_usd", { precision: 12, scale: 6 }).notNull().default("0"),
    /** Why the rails stopped here: the hop limit, a repeat pair, the thread's budget. */
    breakerReason: text("breaker_reason"),
    ...timestamps(),
  },
  (t) => [
    index("bot_chains_thread_idx").on(t.threadRootId, t.createdAt),
    index("bot_chains_workspace_idx").on(t.workspaceId, t.createdAt.desc()),
    check("bot_chains_mode_check", sql`${t.mode} in ('consult', 'handoff', 'fanout')`),
    check("bot_chains_status_check", sql`${t.status} in ('running', 'done', 'error', 'refused')`),
    check("bot_chains_from_type_check", sql`${t.fromType} in ('user', 'bot', 'system')`),
  ],
);

export type Bot = typeof bots.$inferSelect;
export type NewBot = typeof bots.$inferInsert;
export type BotInstall = typeof botInstalls.$inferSelect;
export type BotRun = typeof botRuns.$inferSelect;
export type NewBotRun = typeof botRuns.$inferInsert;
export type BotMemory = typeof botMemories.$inferSelect;
export type NewBotMemory = typeof botMemories.$inferInsert;
export type BotChain = typeof botChains.$inferSelect;
export type NewBotChain = typeof botChains.$inferInsert;

/** pending: waiting for a person; the rest is what happened after they answered. */
export const BOT_TOOL_CALL_STATUSES = ["pending", "denied", "done", "error"] as const;
export type BotToolCallStatus = (typeof BOT_TOOL_CALL_STATUSES)[number];

/**
 * A tool call a bot wanted to make and a person has to say yes to (spec §3.5, §5.3; task 3.6).
 *
 * The row is the record and the queue: the bot's turn does not wait, the person answers in their
 * inbox, and the call runs then — with the result posted where the bot was asked. Arguments are
 * kept because a person cannot approve a call they cannot read.
 */
export const botToolCalls = pgTable(
  "bot_tool_calls",
  {
    id: id(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    botId: uuid("bot_id")
      .notNull()
      .references(() => bots.id, { onDelete: "cascade" }),
    channelId: uuid("channel_id")
      .notNull()
      .references(() => channels.id, { onDelete: "cascade" }),
    /** The message the bot was answering, so the result lands in that thread. */
    threadRootId: uuid("thread_root_id"),
    connectionId: uuid("connection_id").notNull(),
    /** Whose turn set it off, when a person's did: the one who is asked to say yes. */
    requestedBy: uuid("requested_by").references(() => users.id, { onDelete: "set null" }),
    tool: text("tool").notNull(),
    args: jsonb("args").$type<Record<string, unknown>>().notNull().default({}),
    status: text("status").$type<BotToolCallStatus>().notNull().default("pending"),
    decidedBy: uuid("decided_by").references(() => users.id, { onDelete: "set null" }),
    decidedAt: timestamptz("decided_at"),
    error: text("error"),
    ...timestamps(),
  },
  (t) => [
    index("bot_tool_calls_bot_idx").on(t.botId),
    index("bot_tool_calls_status_idx").on(t.status),
    check(
      "bot_tool_calls_status_check",
      sql`${t.status} in ('pending', 'denied', 'done', 'error')`,
    ),
  ],
);
export type BotToolCall = typeof botToolCalls.$inferSelect;
export type NewBotToolCall = typeof botToolCalls.$inferInsert;

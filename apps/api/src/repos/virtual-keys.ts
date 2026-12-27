/**
 * virtual_keys and usage_events (spec §6; task 4.1). A key is how something outside Perch reaches
 * `/v1`; a usage event is what one call cost, whoever made it.
 */
import type { Db, KeyBudget, KeySubject, UsageActor, UsageEvent, VirtualKey } from "@perch/db";
import { schema } from "@perch/db";
import { and, desc, eq, gte, inArray, isNull, or, sql } from "drizzle-orm";

const { bots, virtualKeys, usageEvents } = schema;

export async function insertVirtualKey(
  db: Db,
  input: {
    workspaceId: string;
    subjectType: KeySubject;
    subjectId?: string | null;
    name: string;
    keyHash: string;
    prefix: string;
    budget: KeyBudget;
    models: string[];
    expiresAt?: Date | null;
    createdBy: string;
  },
): Promise<VirtualKey> {
  const [row] = await db
    .insert(virtualKeys)
    .values({
      workspaceId: input.workspaceId,
      subjectType: input.subjectType,
      subjectId: input.subjectId ?? null,
      name: input.name,
      keyHash: input.keyHash,
      prefix: input.prefix,
      budget: input.budget,
      models: input.models,
      expiresAt: input.expiresAt ?? null,
      createdBy: input.createdBy,
    })
    .returning();
  if (!row) throw new Error("the virtual key was not written");
  return row;
}

export async function findVirtualKeyByHash(db: Db, hash: string): Promise<VirtualKey | null> {
  const [row] = await db.select().from(virtualKeys).where(eq(virtualKeys.keyHash, hash)).limit(1);
  return row ?? null;
}

export async function getVirtualKey(db: Db, id: string): Promise<VirtualKey | null> {
  const [row] = await db.select().from(virtualKeys).where(eq(virtualKeys.id, id)).limit(1);
  return row ?? null;
}

/** A workspace's keys, newest first. Revoked ones stay: what spent money is worth keeping. */
export async function listVirtualKeys(db: Db, workspaceId: string): Promise<VirtualKey[]> {
  return db
    .select()
    .from(virtualKeys)
    .where(eq(virtualKeys.workspaceId, workspaceId))
    .orderBy(desc(virtualKeys.createdAt))
    .limit(500);
}

export async function revokeVirtualKey(db: Db, id: string, at: Date): Promise<VirtualKey | null> {
  const [row] = await db
    .update(virtualKeys)
    .set({ revokedAt: at, updatedAt: at })
    .where(and(eq(virtualKeys.id, id), isNull(virtualKeys.revokedAt)))
    .returning();
  return row ?? null;
}

/** Last used, written at most once a minute: a ledger already says what every call did. */
export async function touchVirtualKey(db: Db, id: string, at: Date): Promise<void> {
  await db.update(virtualKeys).set({ lastUsedAt: at }).where(eq(virtualKeys.id, id));
}

export async function insertUsageEvent(
  db: Db,
  input: {
    workspaceId: string;
    actorType: UsageActor;
    actorId?: string | null;
    ownerId?: string | null;
    sessionId?: string | null;
    botRunId?: string | null;
    virtualKeyId?: string | null;
    provider: string;
    modelId: string;
    inputTokens: number;
    outputTokens: number;
    cachedTokens?: number;
    estimated?: boolean;
    costUsd: number;
  },
): Promise<UsageEvent> {
  const [row] = await db
    .insert(usageEvents)
    .values({
      workspaceId: input.workspaceId,
      actorType: input.actorType,
      actorId: input.actorId ?? null,
      ownerId: input.ownerId ?? null,
      sessionId: input.sessionId ?? null,
      botRunId: input.botRunId ?? null,
      virtualKeyId: input.virtualKeyId ?? null,
      provider: input.provider,
      modelId: input.modelId,
      inputTokens: Math.max(0, Math.round(input.inputTokens)),
      outputTokens: Math.max(0, Math.round(input.outputTokens)),
      cachedTokens: Math.max(0, Math.round(input.cachedTokens ?? 0)),
      estimated: input.estimated ?? false,
      // The column is numeric(12,6); a string keeps it exact all the way down.
      costUsd: input.costUsd.toFixed(6),
    })
    .returning();
  if (!row) throw new Error("the usage event was not written");
  return row;
}

/** What one key has spent since a moment, in dollars. */
export async function spentByKey(db: Db, keyId: string, since: Date | null): Promise<number> {
  const where = since
    ? and(
        eq(usageEvents.virtualKeyId, keyId),
        gte(usageEvents.ts, sql.param(since, usageEvents.ts)),
      )
    : eq(usageEvents.virtualKeyId, keyId);
  const [row] = await db
    .select({ total: sql<string>`coalesce(sum(${usageEvents.costUsd}), 0)` })
    .from(usageEvents)
    .where(where);
  return Number(row?.total ?? 0);
}

/** Every call in a workspace since a moment, newest first — what a dashboard reads. */
export async function listUsage(
  db: Db,
  workspaceId: string,
  options: { from?: Date; to?: Date; limit?: number } = {},
): Promise<UsageEvent[]> {
  const where = [eq(usageEvents.workspaceId, workspaceId)];
  if (options.from) where.push(gte(usageEvents.ts, sql.param(options.from, usageEvents.ts)));
  if (options.to) {
    where.push(sql`${usageEvents.ts} <= ${sql.param(options.to, usageEvents.ts)}`);
  }
  return db
    .select()
    .from(usageEvents)
    .where(and(...where))
    .orderBy(desc(usageEvents.ts))
    .limit(Math.min(options.limit ?? 500, 5_000));
}

/** The ways a dashboard asks "what did we spend it on" (spec §7.1 `usage?group_by`; task 4.2). */
export const USAGE_GROUPS = ["model", "provider", "actor", "day", "key"] as const;
export type UsageGroup = (typeof USAGE_GROUPS)[number];

export type UsageSlice = {
  /** The model, the provider, the actor's id, the day, or the key — whichever was asked for. */
  key: string;
  calls: number;
  /** How many of those calls Perch had to count itself, because the provider did not say. */
  estimatedCalls: number;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
};

/** The most slices one answer has: a chart of more is a list to scroll, and a filter does better. */
export const USAGE_SLICES = 200;

function usageWindow(workspaceId: string, window: { from?: Date; to?: Date }) {
  const where = [eq(usageEvents.workspaceId, workspaceId)];
  if (window.from) where.push(gte(usageEvents.ts, sql.param(window.from, usageEvents.ts)));
  if (window.to) where.push(sql`${usageEvents.ts} <= ${sql.param(window.to, usageEvents.ts)}`);
  return and(...where);
}

/**
 * All of it, whatever it was spent on: the slices stop at `USAGE_SLICES`, so adding them up is less
 * than was spent in a workspace with more of them than that.
 */
export async function usageTotal(
  db: Db,
  workspaceId: string,
  window: { from?: Date; to?: Date } = {},
): Promise<number> {
  const [row] = await db
    .select({ total: sql<string>`coalesce(sum(${usageEvents.costUsd}), 0)` })
    .from(usageEvents)
    .where(usageWindow(workspaceId, window));
  return Number(row?.total ?? 0);
}

/**
 * The ledger, added up one way, the most expensive first. One query per question: a dashboard asks
 * three times and draws three charts, rather than pulling every row into the api and grouping it
 * there. One slice more than `USAGE_SLICES` comes back when there are more, so a caller can say so.
 * What a bot spent that has been deleted is its owner's: nobody is called by its id any more.
 */
export async function usageBy(
  db: Db,
  workspaceId: string,
  group: UsageGroup,
  window: { from?: Date; to?: Date } = {},
): Promise<UsageSlice[]> {
  const column =
    group === "model"
      ? sql`${usageEvents.modelId}`
      : group === "provider"
        ? sql`${usageEvents.provider}`
        : group === "actor"
          ? sql`coalesce(case when ${usageEvents.actorType} = 'bot' and ${bots.id} is null then ${usageEvents.ownerId} end::text, ${usageEvents.actorId}::text, ${usageEvents.actorType})`
          : group === "key"
            ? sql`coalesce(${usageEvents.virtualKeyId}::text, '')`
            : sql`to_char(${usageEvents.ts}, 'YYYY-MM-DD')`;
  const rows = await db
    .select({
      key: sql<string>`${column}`,
      calls: sql<string>`count(*)`,
      estimatedCalls: sql<string>`count(*) filter (where ${usageEvents.estimated})`,
      inputTokens: sql<string>`coalesce(sum(${usageEvents.inputTokens}), 0)`,
      outputTokens: sql<string>`coalesce(sum(${usageEvents.outputTokens}), 0)`,
      costUsd: sql<string>`coalesce(sum(${usageEvents.costUsd}), 0)`,
    })
    .from(usageEvents)
    .leftJoin(bots, eq(bots.id, usageEvents.actorId))
    .where(usageWindow(workspaceId, window))
    .groupBy(column)
    .orderBy(sql`coalesce(sum(${usageEvents.costUsd}), 0) desc`)
    .limit(USAGE_SLICES + 1);
  return rows.map((row) => ({
    key: row.key ?? "",
    calls: Number(row.calls),
    estimatedCalls: Number(row.estimatedCalls),
    inputTokens: Number(row.inputTokens),
    outputTokens: Number(row.outputTokens),
    costUsd: Number(row.costUsd),
  }));
}

/** What a workspace, a person with the bots that are theirs, or a bot has spent since a moment. */
export async function spentBy(
  db: Db,
  workspaceId: string,
  subject: { type: "workspace" | "user" | "bot"; id?: string | null },
  since: Date | null,
): Promise<number> {
  const where = [eq(usageEvents.workspaceId, workspaceId)];
  if (subject.type === "user" && subject.id) {
    // A bot spends as itself and on its owner's account (ADR-0148), so both are the person's. A row
    // from before it said whose bot it was is read from the bot, which leaves that when it is deleted.
    const theirs = db.select({ id: bots.id }).from(bots).where(eq(bots.ownerId, subject.id));
    const either = or(
      eq(usageEvents.actorId, subject.id),
      eq(usageEvents.ownerId, subject.id),
      and(isNull(usageEvents.ownerId), inArray(usageEvents.actorId, theirs)),
    );
    if (either) where.push(either);
  } else if (subject.type === "bot" && subject.id) {
    where.push(eq(usageEvents.actorId, subject.id));
  }
  if (since) where.push(gte(usageEvents.ts, sql.param(since, usageEvents.ts)));
  const [row] = await db
    .select({ total: sql<string>`coalesce(sum(${usageEvents.costUsd}), 0)` })
    .from(usageEvents)
    .where(and(...where));
  return Number(row?.total ?? 0);
}

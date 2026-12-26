/**
 * A bot's own credentials, as rows (spec §6 `bots`, §7.1 `.../bots (+ … tokens)`; task 2.19).
 *
 * Only the hash is stored. The token itself is shown once, when it is minted, and never again —
 * the same shape an api token has, for the same reason.
 */
import { type BotScope, type BotToken, type Db, schema } from "@perch/db";
import { and, asc, eq, getTableColumns, isNull } from "drizzle-orm";

const { botTokens, memberships, users } = schema;

export async function insertBotToken(
  db: Db,
  values: {
    botId: string;
    workspaceId: string;
    name: string;
    tokenHash: string;
    hint: string;
    scopes: BotScope[];
    createdBy: string | null;
    expiresAt?: Date | null;
  },
): Promise<BotToken> {
  const [row] = await db
    .insert(botTokens)
    .values({
      botId: values.botId,
      workspaceId: values.workspaceId,
      name: values.name,
      tokenHash: values.tokenHash,
      hint: values.hint,
      scopes: values.scopes,
      createdBy: values.createdBy,
      expiresAt: values.expiresAt ?? null,
    })
    .returning();
  if (!row) throw new Error("insert bot_tokens returned no row");
  return row;
}

/** A token as its bot's page lists it: who made it, and whether they are still here. */
export type ListedBotToken = {
  token: BotToken;
  maker: { id: string; name: string } | null;
  /** The other half of `findBotTokenByHash`'s question: a token whose maker left is refused. */
  makerHere: boolean;
};

export async function listBotTokens(db: Db, botId: string): Promise<ListedBotToken[]> {
  const rows = await db
    .select({
      token: getTableColumns(botTokens),
      maker: { id: users.id, name: users.name },
      membership: memberships.userId,
    })
    .from(botTokens)
    .leftJoin(users, eq(users.id, botTokens.createdBy))
    .leftJoin(
      memberships,
      and(
        eq(memberships.workspaceId, botTokens.workspaceId),
        eq(memberships.userId, botTokens.createdBy),
      ),
    )
    .where(and(eq(botTokens.botId, botId), isNull(botTokens.revokedAt)))
    .orderBy(asc(botTokens.createdAt));
  return rows.map(({ token, maker, membership }) => ({
    token,
    maker,
    makerHere: membership !== null,
  }));
}

/**
 * A token that has not been revoked, and that somebody still in the workspace made (ADR-0199). Any
 * member can make a bot and mint it a token, and nobody but them sees a private one: asked here, for
 * a call and for an open socket's next event alike, it ends with their membership.
 */
export async function findBotTokenByHash(db: Db, tokenHash: string): Promise<BotToken | null> {
  const [row] = await db
    .select(getTableColumns(botTokens))
    .from(botTokens)
    .innerJoin(
      memberships,
      and(
        eq(memberships.workspaceId, botTokens.workspaceId),
        eq(memberships.userId, botTokens.createdBy),
      ),
    )
    .where(and(eq(botTokens.tokenHash, tokenHash), isNull(botTokens.revokedAt)))
    .limit(1);
  return row ?? null;
}

/** Revoking keeps the row: a token that was used is part of the record, even once it is dead. */
export async function revokeBotToken(db: Db, botId: string, id: string): Promise<boolean> {
  const [row] = await db
    .update(botTokens)
    .set({ revokedAt: new Date() })
    .where(and(eq(botTokens.id, id), eq(botTokens.botId, botId), isNull(botTokens.revokedAt)))
    .returning();
  return row !== undefined;
}

export async function touchBotToken(db: Db, id: string): Promise<void> {
  await db.update(botTokens).set({ lastUsedAt: new Date() }).where(eq(botTokens.id, id));
}

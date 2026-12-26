/**
 * Which sessions and api tokens are still good, asked of their own rows and many at a time
 * (ADR-0199): what is asked about every open socket once a minute has to be one query, not one each.
 */
import { type Db, schema } from "@perch/db";
import { and, gt, inArray, isNull, or, sql } from "drizzle-orm";

const { apiTokens, authSession } = schema;

/** The sessions among these that have been neither ended nor left to run out. */
export async function liveSessions(db: Db, ids: string[], now: Date): Promise<string[]> {
  if (ids.length === 0) return [];
  const rows = await db
    .select({ id: authSession.id })
    .from(authSession)
    .where(
      and(
        inArray(authSession.id, ids),
        gt(authSession.expiresAt, sql.param(now, authSession.expiresAt)),
      ),
    );
  return rows.map((row) => row.id);
}

/** The api tokens among these that have been neither revoked nor left to run out. */
export async function liveTokens(db: Db, ids: string[], now: Date): Promise<string[]> {
  if (ids.length === 0) return [];
  const rows = await db
    .select({ id: apiTokens.id })
    .from(apiTokens)
    .where(
      and(
        inArray(apiTokens.id, ids),
        or(
          isNull(apiTokens.expiresAt),
          gt(apiTokens.expiresAt, sql.param(now, apiTokens.expiresAt)),
        ),
      ),
    );
  return rows.map((row) => row.id);
}

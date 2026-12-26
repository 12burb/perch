import { type Db, type Runner, type RunnerCapabilities, type RunnerToken, schema } from "@perch/db";
import { and, desc, eq, gt, inArray, isNull, lt, ne, or, sql } from "drizzle-orm";

const { runners, runnerTokens } = schema;

export async function insertRunner(
  db: Db,
  values: {
    /** Null: a runner every workspace may use (the shared hosted runner). */
    workspaceId: string | null;
    kind: Runner["kind"];
    name: string;
    ownerUserId?: string | null;
    capabilities?: RunnerCapabilities;
  },
): Promise<Runner> {
  const [row] = await db
    .insert(runners)
    .values({
      workspaceId: values.workspaceId,
      kind: values.kind,
      name: values.name,
      ownerUserId: values.ownerUserId ?? null,
      capabilities: values.capabilities ?? {},
    })
    .returning();
  if (!row) throw new Error("insert runners returned no row");
  return row;
}

export async function findRunnerById(db: Db, id: string): Promise<Runner | null> {
  const [row] = await db.select().from(runners).where(eq(runners.id, id)).limit(1);
  return row ?? null;
}

/** The row of the runner the supervisor keeps for a workspace, or of the shared one (null). */
export async function findHostedRunner(db: Db, workspaceId: string | null): Promise<Runner | null> {
  const [row] = await db
    .select()
    .from(runners)
    .where(
      and(
        eq(runners.kind, "hosted"),
        workspaceId === null ? isNull(runners.workspaceId) : eq(runners.workspaceId, workspaceId),
      ),
    )
    .limit(1);
  return row ?? null;
}

/** Whether the supervisor has said since then that it is downloading the runner image. */
export async function isImageOnItsWay(db: Db, since: Date): Promise<boolean> {
  const rows = await db
    .select({ id: runners.id })
    .from(runners)
    .where(
      and(eq(runners.kind, "hosted"), eq(runners.status, "pulling"), gt(runners.updatedAt, since)),
    )
    .limit(1);
  return rows.length > 0;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The runner row behind a link; the in-process runner has none (its id is not a row id). */
export async function findRunnerByLink(db: Db, linkId: string): Promise<Runner | null> {
  return UUID.test(linkId) ? findRunnerById(db, linkId) : null;
}

export async function listRunners(db: Db, workspaceId: string): Promise<Runner[]> {
  return db.select().from(runners).where(eq(runners.workspaceId, workspaceId));
}

/** The runners a workspace may use: its own and the workspace-less (shared) ones, newest first. */
export async function listRunnersVisibleTo(db: Db, workspaceId: string): Promise<Runner[]> {
  return db
    .select()
    .from(runners)
    .where(or(eq(runners.workspaceId, workspaceId), isNull(runners.workspaceId)))
    .orderBy(desc(runners.createdAt));
}

export async function deleteRunner(db: Db, id: string): Promise<boolean> {
  const rows = await db.delete(runners).where(eq(runners.id, id)).returning({ id: runners.id });
  return rows.length > 0;
}

/** Removes the machines somebody connected to a workspace; their tokens go with them (cascade). */
export async function deleteRunnersOf(
  db: Db,
  workspaceId: string,
  ownerUserId: string,
): Promise<void> {
  await db
    .delete(runners)
    .where(and(eq(runners.workspaceId, workspaceId), eq(runners.ownerUserId, ownerUserId)));
}

export async function updateRunner(
  db: Db,
  id: string,
  patch: {
    status?: string;
    name?: string;
    capabilities?: RunnerCapabilities;
    lastSeenAt?: Date;
    idleSince?: Date | null;
    containerId?: string | null;
  },
): Promise<void> {
  await db
    .update(runners)
    .set({ ...patch, updatedAt: new Date() })
    .where(eq(runners.id, id));
}

/**
 * A runner's container is gone, unless its row names another by now: that one is somebody's new one,
 * and forgetting it would lose it.
 */
export async function releaseContainer(db: Db, id: string, containerId: string): Promise<void> {
  await db
    .update(runners)
    .set({ containerId: null, status: "offline", idleSince: null, updatedAt: new Date() })
    .where(and(eq(runners.id, id), eq(runners.containerId, containerId)));
}

/** A heartbeat: the runner is idle from now on when nothing is going on in it, busy otherwise. */
export async function recordHeartbeat(db: Db, id: string, busy: boolean, at: Date): Promise<void> {
  await db
    .update(runners)
    .set({
      lastSeenAt: at,
      idleSince: busy
        ? null
        : sql`coalesce(${runners.idleSince}, ${sql.param(at, runners.idleSince)})`,
      updatedAt: at,
    })
    .where(eq(runners.id, id));
}

export async function insertRunnerToken(
  db: Db,
  values: { runnerId: string; tokenHash: string; expiresAt: Date },
): Promise<RunnerToken> {
  const [row] = await db.insert(runnerTokens).values(values).returning();
  if (!row) throw new Error("insert runner_tokens returned no row");
  return row;
}

/** The token row and its runner; null when the hash is unknown. */
export async function findRunnerTokenByHash(
  db: Db,
  tokenHash: string,
): Promise<{ token: RunnerToken; runner: Runner } | null> {
  const [row] = await db
    .select({ token: runnerTokens, runner: runners })
    .from(runnerTokens)
    .innerJoin(runners, eq(runnerTokens.runnerId, runners.id))
    .where(eq(runnerTokens.tokenHash, tokenHash))
    .limit(1);
  return row ?? null;
}

/**
 * Revokes every live token of a runner but one: the supervisor mints a token per container, and a
 * replaced container's token must not outlive it (ADR-0171). Returns how many were revoked.
 */
export async function revokeOtherRunnerTokens(
  db: Db,
  runnerId: string,
  keepId: string,
): Promise<number> {
  const at = new Date();
  const rows = await db
    .update(runnerTokens)
    .set({ revokedAt: at, updatedAt: at })
    .where(
      and(
        eq(runnerTokens.runnerId, runnerId),
        ne(runnerTokens.id, keepId),
        isNull(runnerTokens.revokedAt),
      ),
    )
    .returning({ id: runnerTokens.id });
  return rows.length;
}

/** Puts a live token's end off; one that was revoked, or has ended, stays as it is. */
export async function extendRunnerToken(db: Db, id: string, expiresAt: Date): Promise<void> {
  const now = new Date();
  await db
    .update(runnerTokens)
    .set({ expiresAt, updatedAt: now })
    .where(
      and(
        eq(runnerTokens.id, id),
        isNull(runnerTokens.revokedAt),
        gt(runnerTokens.expiresAt, now),
        lt(runnerTokens.expiresAt, expiresAt),
      ),
    );
}

/** When the last live token of each of these runners ends. */
export async function tokenEndsOf(
  db: Db,
  runnerIds: readonly string[],
): Promise<Map<string, Date>> {
  if (runnerIds.length === 0) return new Map();
  const rows = await db
    .select({ runnerId: runnerTokens.runnerId, expiresAt: runnerTokens.expiresAt })
    .from(runnerTokens)
    .where(and(inArray(runnerTokens.runnerId, [...runnerIds]), isNull(runnerTokens.revokedAt)))
    .orderBy(runnerTokens.expiresAt);
  return new Map(rows.map((row) => [row.runnerId, row.expiresAt]));
}

/**
 * At boot, before any runner can register: none is connected, whatever its row says. An api that was
 * killed had no time to write that down (ADR-0205).
 */
export async function markRunnersOffline(db: Db): Promise<void> {
  await db
    .update(runners)
    .set({ status: "offline", updatedAt: new Date() })
    .where(eq(runners.status, "online"));
}

export async function revokeRunnerToken(db: Db, runnerId: string, id: string): Promise<boolean> {
  const rows = await db
    .update(runnerTokens)
    .set({ revokedAt: new Date(), updatedAt: new Date() })
    .where(and(eq(runnerTokens.id, id), eq(runnerTokens.runnerId, runnerId)))
    .returning({ id: runnerTokens.id });
  return rows.length > 0;
}

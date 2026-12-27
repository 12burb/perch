import {
  type Db,
  type Membership,
  type MembershipRole,
  schema,
  type User,
  type Workspace,
  type WorkspaceSettings,
} from "@perch/db";
import { and, count, eq, inArray, sql } from "drizzle-orm";

const { workspaces, memberships, users } = schema;

export async function insertWorkspace(
  db: Db,
  values: { slug: string; name: string },
): Promise<Workspace> {
  const [row] = await db.insert(workspaces).values(values).returning();
  if (!row) throw new Error("workspace insert returned no row");
  return row;
}

export async function findWorkspaceById(db: Db, id: string): Promise<Workspace | null> {
  const [row] = await db.select().from(workspaces).where(eq(workspaces.id, id)).limit(1);
  return row ?? null;
}

export async function findWorkspaceBySlug(db: Db, slug: string): Promise<Workspace | null> {
  const [row] = await db.select().from(workspaces).where(eq(workspaces.slug, slug)).limit(1);
  return row ?? null;
}

/**
 * Changes what is given and leaves the rest. Settings are one column and many settings: each stays as
 * it was unless the patch names it. `allowedModels` could be set once and limited nothing; policy.yaml
 * is what does (ADR-0220).
 */
export async function updateWorkspace(
  db: Db,
  id: string,
  patch: Partial<{ name: string; slug: string; settings: WorkspaceSettings }>,
): Promise<Workspace | null> {
  const { settings, ...rest } = patch;
  const [row] = await db
    .update(workspaces)
    .set({
      ...rest,
      ...(settings
        ? {
            settings: sql`(${workspaces.settings} - 'allowedModels') || ${sql.param(settings, workspaces.settings)}::jsonb`,
          }
        : {}),
    })
    .where(eq(workspaces.id, id))
    .returning();
  return row ?? null;
}

export async function insertMembership(
  db: Db,
  values: { workspaceId: string; userId: string; role: MembershipRole },
): Promise<Membership | null> {
  const [row] = await db.insert(memberships).values(values).onConflictDoNothing().returning();
  return row ?? null;
}

export async function findMembership(
  db: Db,
  workspaceId: string,
  userId: string,
): Promise<Membership | null> {
  const [row] = await db
    .select()
    .from(memberships)
    .where(and(eq(memberships.workspaceId, workspaceId), eq(memberships.userId, userId)))
    .limit(1);
  return row ?? null;
}

export type MemberRow = {
  membership: Membership;
  user: Pick<User, "id" | "name" | "handle" | "email" | "avatarFileId">;
};

/** Members with their profile, workspace-scoped (spec §9.1: scoping enforced in repositories). */
export async function listMembers(db: Db, workspaceId: string): Promise<MemberRow[]> {
  return db
    .select({
      membership: memberships,
      user: {
        id: users.id,
        name: users.name,
        handle: users.handle,
        email: users.email,
        avatarFileId: users.avatarFileId,
      },
    })
    .from(memberships)
    .innerJoin(users, eq(memberships.userId, users.id))
    .where(eq(memberships.workspaceId, workspaceId))
    .orderBy(memberships.createdAt);
}

/** Everybody in a workspace whose role is one of these. */
export async function membersWithRole(
  db: Db,
  workspaceId: string,
  roles: readonly MembershipRole[],
): Promise<string[]> {
  const rows = await db
    .select({ userId: memberships.userId })
    .from(memberships)
    .where(and(eq(memberships.workspaceId, workspaceId), inArray(memberships.role, [...roles])));
  return rows.map((row) => row.userId);
}

/** Holds the workspace's row until the transaction ends, so changes to who owns it take turns. */
export async function lockWorkspace(tx: Db, workspaceId: string): Promise<void> {
  await tx
    .select({ id: workspaces.id })
    .from(workspaces)
    .where(eq(workspaces.id, workspaceId))
    .for("update");
}

export async function countOwners(db: Db, workspaceId: string): Promise<number> {
  const [row] = await db
    .select({ n: count() })
    .from(memberships)
    .where(and(eq(memberships.workspaceId, workspaceId), eq(memberships.role, "owner")));
  return row?.n ?? 0;
}

export async function updateMembershipRole(
  db: Db,
  workspaceId: string,
  userId: string,
  role: MembershipRole,
): Promise<Membership | null> {
  const [row] = await db
    .update(memberships)
    .set({ role })
    .where(and(eq(memberships.workspaceId, workspaceId), eq(memberships.userId, userId)))
    .returning();
  return row ?? null;
}

export async function deleteMembership(
  db: Db,
  workspaceId: string,
  userId: string,
): Promise<boolean> {
  const rows = await db
    .delete(memberships)
    .where(and(eq(memberships.workspaceId, workspaceId), eq(memberships.userId, userId)))
    .returning({ id: memberships.id });
  return rows.length > 0;
}

export async function listWorkspacesForUser(
  db: Db,
  userId: string,
): Promise<Array<{ workspace: Workspace; role: MembershipRole }>> {
  return db
    .select({ workspace: workspaces, role: memberships.role })
    .from(memberships)
    .innerJoin(workspaces, eq(memberships.workspaceId, workspaces.id))
    .where(eq(memberships.userId, userId));
}

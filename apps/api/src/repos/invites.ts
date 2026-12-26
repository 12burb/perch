import { type Db, type Invite, type MembershipRole, schema } from "@perch/db";
import { and, desc, eq, gt, inArray, isNull, not, or, sql } from "drizzle-orm";

const { invites, memberships, users } = schema;

export async function insertInvite(
  db: Db,
  values: {
    workspaceId: string;
    email: string;
    role: MembershipRole;
    invitedBy: string;
    tokenHash: string;
    expiresAt: Date;
  },
): Promise<Invite> {
  const [row] = await db.insert(invites).values(values).returning();
  if (!row) throw new Error("invite insert returned no row");
  return row;
}

export async function findInviteByHash(db: Db, tokenHash: string): Promise<Invite | null> {
  const [row] = await db.select().from(invites).where(eq(invites.tokenHash, tokenHash)).limit(1);
  return row ?? null;
}

/** Spends an invite; false when it is not there to be spent, or already was. */
export async function markInviteAccepted(db: Db, id: string, at: Date): Promise<boolean> {
  const rows = await db
    .update(invites)
    .set({ acceptedAt: at })
    .where(and(eq(invites.id, id), isNull(invites.acceptedAt)))
    .returning({ id: invites.id });
  return rows.length > 0;
}

export type PendingInvite = { invite: Invite; inviter: { id: string; name: string } | null };

/** The invites a workspace is still waiting on, newest first: neither used nor run out. */
export async function listPendingInvites(
  db: Db,
  workspaceId: string,
  now: Date,
): Promise<PendingInvite[]> {
  return db
    .select({ invite: invites, inviter: { id: users.id, name: users.name } })
    .from(invites)
    .leftJoin(users, eq(invites.invitedBy, users.id))
    .where(
      and(
        eq(invites.workspaceId, workspaceId),
        isNull(invites.acceptedAt),
        gt(invites.expiresAt, sql.param(now, invites.expiresAt)),
      ),
    )
    .orderBy(desc(invites.createdAt), desc(invites.id));
}

/** Cancels one that nobody has used; false when there is no such invite in this workspace. */
export async function deletePendingInvite(
  db: Db,
  workspaceId: string,
  id: string,
): Promise<boolean> {
  const rows = await db
    .delete(invites)
    .where(
      and(eq(invites.id, id), eq(invites.workspaceId, workspaceId), isNull(invites.acceptedAt)),
    )
    .returning({ id: invites.id });
  return rows.length > 0;
}

/** Ends the unused invites a workspace has out for one address. */
export async function deleteInvitesFor(db: Db, workspaceId: string, email: string): Promise<void> {
  await db
    .delete(invites)
    .where(
      and(
        eq(invites.workspaceId, workspaceId),
        eq(invites.email, email),
        isNull(invites.acceptedAt),
      ),
    );
}

/** Ends the unused invites of somebody who has left: the ones to them, and the ones they sent. */
export async function deleteInvitesOf(
  db: Db,
  workspaceId: string,
  person: { id: string; email: string },
): Promise<void> {
  await db
    .delete(invites)
    .where(
      and(
        eq(invites.workspaceId, workspaceId),
        or(eq(invites.email, person.email), eq(invites.invitedBy, person.id)),
        isNull(invites.acceptedAt),
      ),
    );
}

/** Ends the unused invites somebody sent, but for the ones to a role they may still give. */
export async function deleteInvitesBeyond(
  db: Db,
  workspaceId: string,
  invitedBy: string,
  grantable: readonly MembershipRole[],
): Promise<void> {
  await db
    .delete(invites)
    .where(
      and(
        eq(invites.workspaceId, workspaceId),
        eq(invites.invitedBy, invitedBy),
        isNull(invites.acceptedAt),
        ...(grantable.length > 0 ? [not(inArray(invites.role, [...grantable]))] : []),
      ),
    );
}

/** Whether an address already belongs to somebody in the workspace. */
export async function isMemberAddress(
  db: Db,
  workspaceId: string,
  email: string,
): Promise<boolean> {
  const [row] = await db
    .select({ id: memberships.id })
    .from(memberships)
    .innerJoin(users, eq(memberships.userId, users.id))
    .where(and(eq(memberships.workspaceId, workspaceId), eq(users.email, email)))
    .limit(1);
  return row !== undefined;
}

import type { Bus } from "@perch/bus";
import {
  type Db,
  type Invite,
  MEMBERSHIP_ROLES,
  type MembershipRole,
  type User,
  type Workspace,
} from "@perch/db";
import { ROLE_MATRIX } from "@perch/policy";
import type { ActorContext } from "../auth/authorize.ts";
import { isHandleTaken, PerchError } from "../errors.ts";
import { botByHandle } from "../repos/bots.ts";
import { leaveEveryChannel } from "../repos/channels.ts";
import {
  deleteInvitesFor,
  deletePendingInvite,
  findInviteByHash,
  insertInvite,
  isMemberAddress,
  listPendingInvites,
  markInviteAccepted,
  type PendingInvite,
} from "../repos/invites.ts";
import { updateUser } from "../repos/users.ts";
import {
  findMembership,
  findWorkspaceById,
  insertMembership,
  listWorkspacesForUser,
  lockWorkspace,
} from "../repos/workspaces.ts";
import { hashToken } from "./tokens.ts";
import { profileChanged, uniqueHandle } from "./users.ts";

export const INVITE_TTL_MS = 7 * 24 * 60 * 60 * 1000;

function randomInviteToken(): string {
  return `inv_${Buffer.from(crypto.getRandomValues(new Uint8Array(24))).toString("base64url")}`;
}

/**
 * The roles somebody may hand out by inviting: nothing without `members.invite`, and only an owner
 * makes another owner. Asked when an invite is made, when its sender's role changes, and again when
 * it is used (ADR-0199).
 */
export function grantableRoles(inviter: MembershipRole): readonly MembershipRole[] {
  if (!ROLE_MATRIX["members.invite"].includes(inviter)) return [];
  return MEMBERSHIP_ROLES.filter((role) => role !== "owner" || inviter === "owner");
}

export type CreatedInvite = { invite: Invite; token: string; acceptUrl: string };

/**
 * Creates an invite. The handler has already authorized `members.invite`; the one rule left here is
 * that only an owner can invite another owner. The accept link goes back to the inviter (ADR-0046).
 * Somebody who is already a member is not invited again: a link they have no use for today would
 * let them back in after they are removed (ADR-0199). Their role is changed instead.
 */
export async function createInvite(
  db: Db,
  bus: Bus,
  input: {
    workspaceId: string;
    email: string;
    role: MembershipRole;
    inviter: { id: string; role: MembershipRole };
    publicUrl: string;
    by: ActorContext;
    now?: Date;
  },
): Promise<CreatedInvite> {
  if (!grantableRoles(input.inviter.role).includes(input.role)) {
    throw PerchError.forbidden("only an owner can invite another owner", { reason: "role" });
  }
  const email = input.email.trim();
  if (await isMemberAddress(db, input.workspaceId, email)) {
    throw PerchError.conflict("that person is already a member: change their role instead", {
      reason: "already_member",
    });
  }
  const token = randomInviteToken();
  const now = input.now ?? new Date();
  const invite = await insertInvite(db, {
    workspaceId: input.workspaceId,
    email,
    role: input.role,
    invitedBy: input.inviter.id,
    tokenHash: hashToken(token),
    expiresAt: new Date(now.getTime() + INVITE_TTL_MS),
  });
  await bus.publish(
    "invite.created",
    { workspaceId: invite.workspaceId, inviteId: invite.id, role: invite.role },
    input.by,
  );
  return { invite, token, acceptUrl: `${input.publicUrl}/invite/${token}` };
}

/** What the workspace is still waiting on. The link itself is nobody's to see again. */
export function pendingInvites(
  db: Db,
  workspaceId: string,
  now = new Date(),
): Promise<PendingInvite[]> {
  return listPendingInvites(db, workspaceId, now);
}

/**
 * Cancels a pending invite: its link stops working at once. It takes its turn with whoever is
 * accepting it (ADR-0199), so the two never both succeed: one that has just been used is not there
 * to cancel any more, and the answer says so.
 */
export async function cancelInvite(
  db: Db,
  bus: Bus,
  input: { workspaceId: string; inviteId: string; by: ActorContext },
): Promise<void> {
  const { workspaceId, inviteId } = input;
  const cancelled = await db.transaction(async (tx) => {
    await lockWorkspace(tx, workspaceId);
    return await deletePendingInvite(tx, workspaceId, inviteId);
  });
  if (!cancelled) throw PerchError.notFound("invite");
  await bus.publish("invite.cancelled", { workspaceId, inviteId }, input.by);
}

export type InvitePreview = {
  workspace: Pick<Workspace, "id" | "name" | "slug">;
  email: string;
  role: MembershipRole;
  expiresAt: Date;
  status: "pending" | "accepted" | "expired";
};

function maskEmail(email: string): string {
  const [local = "", domain = ""] = email.split("@");
  const shown = local.slice(0, 1);
  return `${shown}${"*".repeat(Math.max(1, local.length - 1))}@${domain}`;
}

export async function previewInvite(
  db: Db,
  token: string,
  now = new Date(),
): Promise<InvitePreview> {
  const invite = await findInviteByHash(db, hashToken(token));
  if (!invite) throw PerchError.notFound("invite");
  const workspace = await findWorkspaceById(db, invite.workspaceId);
  if (!workspace) throw PerchError.notFound("workspace");
  const status = invite.acceptedAt ? "accepted" : invite.expiresAt < now ? "expired" : "pending";
  return {
    workspace: { id: workspace.id, name: workspace.name, slug: workspace.slug },
    email: maskEmail(invite.email),
    role: invite.role,
    expiresAt: invite.expiresAt,
    status,
  };
}

const nameOfABot = (user: User) =>
  PerchError.conflict(
    `a bot in that workspace is called @${user.handle} too: change your handle in Settings and accept again`,
    { reason: "handle" },
  );

/**
 * A name means one thing in a workspace, and a bot there may have this person's (ADR-0220). Somebody
 * who is in no workspace yet gets the next free one, since nobody has written to them by theirs. For
 * anybody else it is a name they are known by, and theirs to change. Answers whether it is another one.
 */
async function takeName(tx: Db, workspaceId: string, user: User): Promise<boolean> {
  if (!(await botByHandle(tx, workspaceId, user.handle))) return false;
  if ((await listWorkspacesForUser(tx, user.id)).length > 0) throw nameOfABot(user);
  await updateUser(tx, user.id, { handle: await uniqueHandle(tx, user.handle, workspaceId) });
  return true;
}

/**
 * Accepting binds the invite to the signed-in user whose email matches; membership is created once.
 *
 * It takes the workspace's row first, as removing somebody and cancelling do, so they take turns: an
 * invite that one of them is about to end is never accepted behind its back. Joining ends every other invite
 * for that address here, which would otherwise be a way back in after a removal (ADR-0199).
 */
export async function acceptInvite(
  db: Db,
  bus: Bus,
  input: { token: string; user: User; by: ActorContext; now?: Date },
): Promise<{ workspace: Workspace; role: MembershipRole }> {
  const now = input.now ?? new Date();
  const hash = hashToken(input.token);
  const found = await findInviteByHash(db, hash);
  if (!found) throw PerchError.notFound("invite");
  const joining = db.transaction(async (tx) => {
    await lockWorkspace(tx, found.workspaceId);
    const invite = await findInviteByHash(tx, hash);
    if (!invite) throw PerchError.notFound("invite");
    if (invite.acceptedAt) throw PerchError.conflict("invite already accepted");
    if (invite.expiresAt < now) throw PerchError.conflict("invite expired");
    if (invite.email.toLowerCase() !== input.user.email.toLowerCase()) {
      throw PerchError.forbidden("this invite was sent to a different email address");
    }
    if (invite.invitedBy) {
      const inviter = await findMembership(tx, invite.workspaceId, invite.invitedBy);
      if (!inviter || !grantableRoles(inviter.role).includes(invite.role)) {
        throw PerchError.conflict("whoever sent this invite can no longer give that role", {
          reason: "inviter",
        });
      }
    }
    const workspace = await findWorkspaceById(tx, invite.workspaceId);
    if (!workspace) throw PerchError.notFound("workspace");
    const membership = { workspaceId: workspace.id, userId: input.user.id };
    const already = await findMembership(tx, workspace.id, input.user.id);
    const renamed = !already && (await takeName(tx, workspace.id, input.user));
    const created = already
      ? null
      : await insertMembership(tx, { ...membership, role: invite.role });
    // Somebody adding them to a channel as they were being removed can leave a place behind; it does
    // not come back with a new membership.
    if (created) await leaveEveryChannel(tx, workspace.id, input.user.id);
    // Already a member: the role is the one they have, not the one the invite offered.
    const role = created?.role ?? already?.role ?? invite.role;
    // Gone in the meantime, whatever took it: nobody comes in on an invite that is not there.
    if (!(await markInviteAccepted(tx, invite.id, now))) throw PerchError.notFound("invite");
    await deleteInvitesFor(tx, workspace.id, invite.email);
    return { workspace, role, created: created !== null, renamed };
  });
  // A bot that was given their name while they were joining is found by the database.
  const joined = await joining.catch((error: unknown) => {
    throw isHandleTaken(error) ? nameOfABot(input.user) : error;
  });
  if (joined.renamed) await profileChanged(bus, input.user.id, ["handle"], input.by);
  if (joined.created) {
    await bus.publish(
      "member.added",
      { workspaceId: joined.workspace.id, userId: input.user.id, role: joined.role },
      input.by,
    );
  }
  return { workspace: joined.workspace, role: joined.role };
}

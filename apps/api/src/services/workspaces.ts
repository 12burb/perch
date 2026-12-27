import type { Bus } from "@perch/bus";
import type { Db, MembershipRole, Workspace, WorkspaceSettings } from "@perch/db";
import type { ActorContext } from "../auth/authorize.ts";
import { isUniqueViolation, orConflict, PerchError } from "../errors.ts";
import { leaveEveryChannel } from "../repos/channels.ts";
import { deleteInvitesBeyond, deleteInvitesOf } from "../repos/invites.ts";
import { deleteRunnersOf, listRunnersVisibleTo } from "../repos/runners.ts";
import { oweShells } from "../repos/shells.ts";
import { findUserById } from "../repos/users.ts";
import {
  countOwners,
  deleteMembership,
  findMembership,
  findWorkspaceById,
  findWorkspaceBySlug,
  insertMembership,
  insertWorkspace,
  listMembers,
  listWorkspacesForUser,
  lockWorkspace,
  updateMembershipRole,
  updateWorkspace as updateWorkspaceRow,
} from "../repos/workspaces.ts";
import { grantableRoles } from "./invites.ts";

export const SLUG_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/;

/**
 * Slugs a workspace cannot have, because a path of that name is already something else: the web
 * app's top-level routes (a workspace at `/settings` or `/welcome` would be shadowed by the route,
 * or taken for it) and the prefixes the server keeps for itself (`isReservedPath`, `/assets`).
 */
export const RESERVED_SLUGS: ReadonlySet<string> = new Set([
  "settings",
  "welcome",
  "connections",
  "setup",
  "sign-in",
  "sign-up",
  "invite",
  "api",
  "p",
  "hooks",
  "mcp",
  "v1",
  "assets",
]);

/** A slug a workspace may have: the pattern, and not a path the app already uses. */
function checkSlug(slug: string): void {
  if (!SLUG_PATTERN.test(slug)) {
    throw PerchError.validation("slug must be 1-40 lowercase letters, digits, or dashes");
  }
  if (RESERVED_SLUGS.has(slug)) {
    throw PerchError.validation("slug is reserved: a page of Perch already has that path", {
      slug,
    });
  }
}

export function slugify(name: string): string {
  const slug = name
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40)
    .replace(/-+$/g, "");
  return slug.length >= 1 ? slug : "workspace";
}

async function uniqueSlug(db: Db, base: string): Promise<string> {
  // A reserved slug is as good as taken: the name "Settings" becomes `settings-2`.
  if (!RESERVED_SLUGS.has(base) && !(await findWorkspaceBySlug(db, base))) return base;
  for (let i = 2; i < 1000; i++) {
    const candidate = `${base.slice(0, 40 - String(i).length - 1)}-${i}`;
    if (!(await findWorkspaceBySlug(db, candidate))) return candidate;
  }
  return `${base.slice(0, 30)}-${Bun.randomUUIDv7().slice(-8)}`;
}

const SLUG_INDEX = "workspaces_slug_unique";
const slugTaken = (slug: string) => PerchError.conflict("slug is taken", { slug });

/** Made under the first free slug like this one, and the next when somebody else was quicker. */
async function derived(
  db: Db,
  base: string,
  make: (slug: string) => Promise<Workspace>,
): Promise<Workspace> {
  for (let tries = 0; ; tries++) {
    try {
      return await make(await uniqueSlug(db, base));
    } catch (error) {
      if (!isUniqueViolation(error, SLUG_INDEX)) throw error;
      if (tries >= 20) throw slugTaken(base);
    }
  }
}

export async function createWorkspace(
  db: Db,
  bus: Bus,
  input: { name: string; slug?: string; by: ActorContext },
): Promise<Workspace> {
  const userId = input.by.actor.id;
  if (!userId) throw PerchError.forbidden("authentication required");
  const requested = input.slug ?? slugify(input.name);
  if (input.slug) checkSlug(requested);
  else if (!SLUG_PATTERN.test(requested)) {
    throw PerchError.validation("slug must be 1-40 lowercase letters, digits, or dashes");
  }
  // A workspace and its owner, or neither: one with nobody in it is nobody's to find again.
  const make = (slug: string) =>
    db.transaction(async (tx) => {
      const made = await insertWorkspace(tx, { slug, name: input.name.trim() });
      await insertMembership(tx, { workspaceId: made.id, userId, role: "owner" });
      return made;
    });
  let workspace: Workspace;
  if (input.slug) {
    // An explicit slug must be free; a slug derived from the name gets a numeric suffix instead.
    if (await findWorkspaceBySlug(db, requested)) throw slugTaken(requested);
    workspace = await orConflict(make(requested), SLUG_INDEX, () => slugTaken(requested));
  } else {
    workspace = await derived(db, requested, make);
  }
  await bus.publish("member.added", { workspaceId: workspace.id, userId, role: "owner" }, input.by);
  return workspace;
}

export function listMyWorkspaces(db: Db, userId: string) {
  return listWorkspacesForUser(db, userId);
}

export async function getWorkspace(db: Db, workspaceId: string): Promise<Workspace> {
  const workspace = await findWorkspaceById(db, workspaceId);
  if (!workspace) throw PerchError.notFound("workspace");
  return workspace;
}

export async function updateWorkspace(
  db: Db,
  bus: Bus,
  input: {
    workspaceId: string;
    patch: { name?: string; slug?: string; settings?: WorkspaceSettings };
    by: ActorContext;
  },
): Promise<Workspace> {
  const patch: Partial<{ name: string; slug: string; settings: WorkspaceSettings }> = {};
  if (input.patch.name !== undefined) patch.name = input.patch.name.trim();
  if (input.patch.settings !== undefined) patch.settings = input.patch.settings;
  if (input.patch.slug !== undefined) {
    checkSlug(input.patch.slug);
    const holder = await findWorkspaceBySlug(db, input.patch.slug);
    if (holder && holder.id !== input.workspaceId) {
      throw slugTaken(input.patch.slug);
    }
    patch.slug = input.patch.slug;
  }
  const changes = Object.keys(patch);
  const current = await getWorkspace(db, input.workspaceId);
  if (changes.length === 0) return current;
  const updated = await orConflict(
    updateWorkspaceRow(db, input.workspaceId, patch),
    SLUG_INDEX,
    () => slugTaken(input.patch.slug ?? ""),
  );
  if (!updated) throw PerchError.notFound("workspace");
  await bus.publish("workspace.updated", { workspaceId: updated.id, changes }, input.by);
  return updated;
}

export function listWorkspaceMembers(db: Db, workspaceId: string) {
  return listMembers(db, workspaceId);
}

/**
 * Takes the workspace's row for the length of `change`, which is given up if it would leave nobody
 * owning the workspace. Counting first is not enough: two owners letting go at the same moment
 * would each count the other.
 */
async function lettingGo<T>(
  db: Db,
  input: { workspaceId: string; userId: string },
  change: (tx: Db) => Promise<T>,
): Promise<T> {
  return await db.transaction(async (tx) => {
    await lockWorkspace(tx, input.workspaceId);
    const membership = await findMembership(tx, input.workspaceId, input.userId);
    if (!membership) throw PerchError.notFound("member");
    if (membership.role === "owner" && (await countOwners(tx, input.workspaceId)) <= 1) {
      throw PerchError.conflict("a workspace needs at least one owner", { reason: "last_owner" });
    }
    return await change(tx);
  });
}

/**
 * Changes a member's role. The last owner cannot be demoted (the workspace would be orphaned). The
 * invites they have out for a role they can no longer give end with it (ADR-0199).
 */
export async function changeMemberRole(
  db: Db,
  bus: Bus,
  input: { workspaceId: string; userId: string; role: MembershipRole; by: ActorContext },
): Promise<MembershipRole> {
  const membership = await findMembership(db, input.workspaceId, input.userId);
  if (!membership) throw PerchError.notFound("member");
  if (membership.role === input.role) return membership.role;
  const updated = await lettingGo(db, input, async (tx) => {
    await deleteInvitesBeyond(tx, input.workspaceId, input.userId, grantableRoles(input.role));
    return await updateMembershipRole(tx, input.workspaceId, input.userId, input.role);
  });
  if (!updated) throw PerchError.notFound("member");
  await bus.publish(
    "member.role_changed",
    {
      workspaceId: input.workspaceId,
      userId: input.userId,
      role: input.role,
      previousRole: membership.role,
    },
    input.by,
  );
  return updated.role;
}

/**
 * Removes a member (or lets one leave). The last owner cannot be removed.
 *
 * What the membership gave goes in the same transaction (ADR-0199): their place in every channel, so
 * an invite back is not a key to the private ones; the invites that would let them back in, sent to
 * them or by them; and the machines of their own that serve the workspace, with the tokens those
 * connect with. Everything that is open right now ends on `member.removed`. A runner may be away and
 * not hear that, so what it has to end is written down here too (services/shells.ts); somebody else's
 * own machine runs nothing for them.
 */
export async function removeMember(
  db: Db,
  bus: Bus,
  input: { workspaceId: string; userId: string; by: ActorContext },
): Promise<void> {
  const { workspaceId, userId } = input;
  const channels = await lettingGo(db, input, async (tx) => {
    const person = await findUserById(tx, userId);
    if (person) await deleteInvitesOf(tx, workspaceId, person);
    await deleteRunnersOf(tx, workspaceId, userId);
    const runners = await listRunnersVisibleTo(tx, workspaceId);
    const shared = runners.filter((runner) => !runner.ownerUserId).map((runner) => runner.id);
    await oweShells(tx, shared, { workspaceId, userId });
    await deleteMembership(tx, workspaceId, userId);
    return await leaveEveryChannel(tx, workspaceId, userId);
  });
  await bus.publish("member.removed", { workspaceId, userId }, input.by);
  for (const channelId of channels) {
    await bus.publish(
      "channel.updated",
      { workspaceId, channelId, changes: ["members"] },
      input.by,
    );
  }
}

import type { Bus } from "@perch/bus";
import type { Db, User } from "@perch/db";
import type { ActorContext } from "../auth/authorize.ts";
import { isHandleTaken, PerchError } from "../errors.ts";
import { botByHandle } from "../repos/bots.ts";
import {
  botNamedBeside,
  findUserByAuthUserId,
  handleTaken,
  hasAccount,
  insertUser,
  updateUser,
} from "../repos/users.ts";

/** A handle from an email's local part: lowercase letters, digits, dashes; 2..32 characters. */
export function handleFromEmail(email: string): string {
  const local = email.split("@")[0] ?? "user";
  const cleaned = local
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32);
  return cleaned.length >= 2 ? cleaned : `user-${cleaned}`.slice(0, 32);
}

export const HANDLE_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$/;

/** The first free handle like this one: nobody's, and no bot's in `workspaceId` when there is one. */
export async function uniqueHandle(db: Db, base: string, workspaceId?: string): Promise<string> {
  const free = async (handle: string) =>
    !(await handleTaken(db, handle)) &&
    !(workspaceId && (await botByHandle(db, workspaceId, handle)));
  if (await free(base)) return base;
  for (let i = 2; i < 1000; i++) {
    const candidate = `${base.slice(0, 32 - String(i).length - 1)}-${i}`;
    if (await free(candidate)) return candidate;
  }
  return `${base.slice(0, 20)}-${Bun.randomUUIDv7().slice(-8)}`;
}

/** How often a handle is looked for again when somebody else was quicker to take the free one. */
const HANDLE_TRIES = 20;

/**
 * The profile of whoever a session is for. An account whose sign-up stopped halfway gets its profile
 * here; a cookie can also vouch for an account that is not there any more, and that is nobody.
 */
export async function profileOf(
  db: Db,
  input: Parameters<typeof ensureProfile>[1],
): Promise<User | null> {
  const existing = await findUserByAuthUserId(db, input.authUserId);
  if (existing) return existing;
  return (await hasAccount(db, input.authUserId)) ? ensureProfile(db, input) : null;
}

/**
 * The Perch profile row of an auth user, made once: as they sign up (better-auth's databaseHooks), or
 * at their next request if that went wrong, so nobody has an account that opens nothing.
 */
export async function ensureProfile(
  db: Db,
  input: { authUserId: string; email: string; name: string | null | undefined },
): Promise<User> {
  const existing = await findUserByAuthUserId(db, input.authUserId);
  if (existing) return existing;
  const { authUserId, email } = input;
  const name = input.name?.trim() || (email.split("@")[0] ?? "user");
  for (let i = 0; i < HANDLE_TRIES; i++) {
    const handle = await uniqueHandle(db, handleFromEmail(email));
    const inserted = await insertUser(db, { authUserId, email, name, handle });
    // Nothing went in: this same person's other request was first, or somebody with the handle was.
    const row = inserted ?? (await findUserByAuthUserId(db, authUserId));
    if (row) return row;
  }
  throw new Error("no profile could be made for this account");
}

export async function updateProfile(
  { db, bus }: { db: Db; bus: Bus },
  user: User,
  patch: { name?: string; handle?: string; locale?: string; tz?: string },
  by: ActorContext,
): Promise<User> {
  if (patch.handle !== undefined && patch.handle !== user.handle) {
    if (!HANDLE_PATTERN.test(patch.handle)) {
      throw PerchError.validation("handle must be 2-32 lowercase letters, digits, or dashes");
    }
    const taken =
      (await handleTaken(db, patch.handle)) || (await botNamedBeside(db, user.id, patch.handle));
    if (taken) throw PerchError.conflict("handle is taken");
  }
  const updated = await updateUser(db, user.id, patch).catch((error: unknown) => {
    throw isHandleTaken(error) ? PerchError.conflict("handle is taken") : error;
  });
  if (!updated) throw PerchError.notFound("user");
  const fields = ["name", "handle", "locale", "tz"] as const;
  const changes = fields.filter((one) => updated[one] !== user[one]);
  if (changes.length > 0) await profileChanged(bus, user.id, changes, by);
  return updated;
}

/** What somebody is called is another name now, which is told to them alone. */
export async function profileChanged(
  bus: Bus,
  userId: string,
  changes: string[],
  by: ActorContext,
): Promise<void> {
  await bus.publish("user.updated", { userId, changes }, { ...by, topics: [`inbox:${userId}`] });
}

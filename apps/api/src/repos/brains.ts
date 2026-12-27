/**
 * Credentials and model profiles (spec §6 provider_credentials, model_profiles; task 1.15). The
 * ciphertext never leaves this file except to the vault: every read a caller gets goes through the
 * service, which strips it.
 */
import {
  type CredentialKind,
  type CredentialScope,
  type CredentialStatus,
  type Db,
  type ModelProfile,
  type ProfileDefault,
  type ProviderCredential,
  schema,
} from "@perch/db";
import { and, asc, eq, isNull, ne, notExists, or, sql } from "drizzle-orm";

const { modelProfiles, providerCredentials } = schema;

export async function insertCredential(
  db: Db,
  values: {
    workspaceId: string;
    scope: CredentialScope;
    ownerId: string;
    provider: string;
    kind: CredentialKind;
    ciphertext: Uint8Array;
    label: string;
    hint: string | null;
    baseUrl: string | null;
  },
): Promise<ProviderCredential> {
  const [row] = await db.insert(providerCredentials).values(values).returning();
  if (!row) throw new Error("insert provider_credentials returned no row");
  return row;
}

/** Everything the person may use here: the workspace's shared credentials plus their own, none removed. */
export function listCredentials(
  db: Db,
  workspaceId: string,
  userId: string,
): Promise<ProviderCredential[]> {
  return db
    .select()
    .from(providerCredentials)
    .where(
      and(
        eq(providerCredentials.workspaceId, workspaceId),
        ne(providerCredentials.status, "revoked"),
        or(
          eq(providerCredentials.scope, "workspace"),
          and(eq(providerCredentials.scope, "user"), eq(providerCredentials.ownerId, userId)),
        ),
      ),
    )
    .orderBy(asc(providerCredentials.provider), asc(providerCredentials.label));
}

/**
 * The credentials here that are somebody's own, and not this person's: what a caller has to do
 * without. Null is a caller who is nobody in particular, to whom every personal one is another's.
 */
export async function othersCredentials(
  db: Db,
  workspaceId: string,
  userId: string | null,
): Promise<Set<string>> {
  const rows = await db
    .select({ id: providerCredentials.id })
    .from(providerCredentials)
    .where(
      and(
        eq(providerCredentials.workspaceId, workspaceId),
        eq(providerCredentials.scope, "user"),
        ...(userId ? [ne(providerCredentials.ownerId, userId)] : []),
      ),
    );
  return new Set(rows.map((row) => row.id));
}

export async function getCredential(db: Db, id: string): Promise<ProviderCredential | null> {
  const [row] = await db
    .select()
    .from(providerCredentials)
    .where(eq(providerCredentials.id, id))
    .limit(1);
  return row ?? null;
}

/**
 * What a test of the key said. One that was removed meanwhile stays removed. Answers whether that is
 * news, so that whoever noticed first is the one to say so.
 */
export async function setCredentialStatus(
  db: Db,
  id: string,
  status: CredentialStatus,
): Promise<boolean> {
  const rows = await db
    .update(providerCredentials)
    .set({ status, updatedAt: new Date() })
    .where(
      and(
        eq(providerCredentials.id, id),
        ne(providerCredentials.status, "revoked"),
        ne(providerCredentials.status, status),
      ),
    )
    .returning({ id: providerCredentials.id });
  return rows.length > 0;
}

/**
 * Takes a credential away, and answers with the profiles that named it. A profile without one is on
 * the engine's own login, so while any names it the row stays, `revoked` and with nothing in it but
 * its name: the brain can then say what happened to it (ADR-0204). The lock keeps a profile from
 * being made on it meanwhile.
 */
export function removeCredential(db: Db, id: string): Promise<ModelProfile[]> {
  return db.transaction(async (tx) => {
    await tx
      .select({ id: providerCredentials.id })
      .from(providerCredentials)
      .where(eq(providerCredentials.id, id))
      .for("update");
    const using = await tx
      .select()
      .from(modelProfiles)
      .where(eq(modelProfiles.credentialId, id))
      .orderBy(asc(modelProfiles.name));
    if (using.length === 0) {
      await tx.delete(providerCredentials).where(eq(providerCredentials.id, id));
      return using;
    }
    await tx
      .update(providerCredentials)
      .set({
        status: "revoked",
        ciphertext: new Uint8Array(0),
        hint: null,
        baseUrl: null,
        updatedAt: new Date(),
      })
      .where(eq(providerCredentials.id, id));
    return using;
  });
}

/** Which of a workspace's credentials were removed from under a brain. */
export async function removedCredentials(db: Db, workspaceId: string): Promise<Set<string>> {
  const rows = await db
    .select({ id: providerCredentials.id })
    .from(providerCredentials)
    .where(
      and(
        eq(providerCredentials.workspaceId, workspaceId),
        eq(providerCredentials.status, "revoked"),
      ),
    );
  return new Set(rows.map((row) => row.id));
}

export async function insertProfile(
  db: Db,
  values: {
    workspaceId: string;
    name: string;
    provider: string;
    modelId: string;
    credentialId: string | null;
    defaultFor: ProfileDefault | null;
    /** The profiles to try when this one will not answer, by name (task 4.1). */
    fallbacks?: string[];
  },
): Promise<ModelProfile> {
  const [row] = await db.insert(modelProfiles).values(values).returning();
  if (!row) throw new Error("insert model_profiles returned no row");
  return row;
}

export function listProfiles(db: Db, workspaceId: string): Promise<ModelProfile[]> {
  return db
    .select()
    .from(modelProfiles)
    .where(eq(modelProfiles.workspaceId, workspaceId))
    .orderBy(asc(modelProfiles.name));
}

export async function getProfile(db: Db, id: string): Promise<ModelProfile | null> {
  const [row] = await db.select().from(modelProfiles).where(eq(modelProfiles.id, id)).limit(1);
  return row ?? null;
}

/** Removes a profile, and what was left of its credential when it was the last to name it. */
export async function deleteProfile(db: Db, id: string): Promise<boolean> {
  return db.transaction(async (tx) => {
    const [row] = await tx.delete(modelProfiles).where(eq(modelProfiles.id, id)).returning();
    if (row?.credentialId) {
      const { credentialId } = row;
      const others = tx
        .select({ id: modelProfiles.id })
        .from(modelProfiles)
        .where(eq(modelProfiles.credentialId, credentialId));
      await tx
        .delete(providerCredentials)
        .where(
          and(
            eq(providerCredentials.id, credentialId),
            eq(providerCredentials.status, "revoked"),
            notExists(others),
          ),
        );
    }
    return row !== undefined;
  });
}

/**
 * Hands the title to one profile: only one per workspace may be the default for a kind. One that is
 * not here (any more) gets null, and whoever had the title keeps it.
 */
export async function makeDefault(
  db: Db,
  workspaceId: string,
  id: string,
  defaultFor: ProfileDefault,
): Promise<ModelProfile | null> {
  return db.transaction(async (tx) => {
    const here = and(eq(modelProfiles.id, id), eq(modelProfiles.workspaceId, workspaceId));
    const [taker] = await tx
      .select({ id: modelProfiles.id })
      .from(modelProfiles)
      .where(here)
      .for("update");
    if (!taker) return null;
    await tx
      .update(modelProfiles)
      .set({ defaultFor: null, updatedAt: new Date() })
      .where(
        and(eq(modelProfiles.workspaceId, workspaceId), eq(modelProfiles.defaultFor, defaultFor)),
      );
    const [row] = await tx
      .update(modelProfiles)
      .set({ defaultFor, updatedAt: new Date() })
      .where(here)
      .returning();
    return row ?? null;
  });
}

/** The workspace's default profile for a kind, when it has one. */
export async function defaultProfile(
  db: Db,
  workspaceId: string,
  defaultFor: ProfileDefault,
): Promise<ModelProfile | null> {
  const [row] = await db
    .select()
    .from(modelProfiles)
    .where(
      and(eq(modelProfiles.workspaceId, workspaceId), eq(modelProfiles.defaultFor, defaultFor)),
    )
    .limit(1);
  return row ?? null;
}

/** Profiles with no credential run on whatever the engine is configured with (spec §3.6 lanes B, C). */
export function enginesOwnProfiles(db: Db, workspaceId: string): Promise<ModelProfile[]> {
  return db
    .select()
    .from(modelProfiles)
    .where(and(eq(modelProfiles.workspaceId, workspaceId), isNull(modelProfiles.credentialId)))
    .orderBy(sql`${modelProfiles.name} asc`);
}

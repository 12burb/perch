import { type Db, type DeployKey, schema } from "@perch/db";
import { and, eq } from "drizzle-orm";

const { deployKeys } = schema;

export async function findDeployKey(db: Db, workspaceId: string): Promise<DeployKey | null> {
  const [row] = await db
    .select()
    .from(deployKeys)
    .where(eq(deployKeys.workspaceId, workspaceId))
    .limit(1);
  return row ?? null;
}

type NewDeployKey = {
  workspaceId: string;
  publicKey: string;
  fingerprint: string;
  privateKeyCiphertext: Uint8Array;
};

/** The workspace's first key, or the one that was there a moment before it. */
export async function insertDeployKey(db: Db, values: NewDeployKey): Promise<DeployKey> {
  const [row] = await db
    .insert(deployKeys)
    .values(values)
    .onConflictDoNothing({ target: deployKeys.workspaceId })
    .returning();
  const kept = row ?? (await findDeployKey(db, values.workspaceId));
  if (!kept) throw new Error("insert deploy_keys left no row");
  return kept;
}

/** Takes one key away and not whatever has come in its place since. */
export async function deleteDeployKey(db: Db, key: DeployKey): Promise<void> {
  await db
    .delete(deployKeys)
    .where(and(eq(deployKeys.id, key.id), eq(deployKeys.fingerprint, key.fingerprint)));
}

/** One key per workspace: inserting again replaces it (rotation). */
export async function upsertDeployKey(db: Db, values: NewDeployKey): Promise<DeployKey> {
  const [row] = await db
    .insert(deployKeys)
    .values(values)
    .onConflictDoUpdate({
      target: deployKeys.workspaceId,
      set: {
        publicKey: values.publicKey,
        fingerprint: values.fingerprint,
        privateKeyCiphertext: values.privateKeyCiphertext,
        updatedAt: new Date(),
      },
    })
    .returning();
  if (!row) throw new Error("upsert deploy_keys returned no row");
  return row;
}

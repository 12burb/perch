/**
 * Whether what is sealed in the database opens with the master key this Perch was started with
 * (ADR-0222). Every ciphertext carries its key's id, so it is asked at boot, in one query a table and
 * without opening anything. A process that starts with another key looks fine and reads nothing: every
 * connection fails on its first use, what people connect meanwhile is sealed under the second key,
 * and the first one, when it is found, no longer opens everything.
 */
import { join } from "node:path";
import { type Db, schema } from "@perch/db";
import type { Vault } from "@perch/vault";
import { and, inArray, sql } from "drizzle-orm";
import type { AnyPgColumn, PgTable } from "drizzle-orm/pg-core";
import type { Logger } from "pino";
import { type Env, EnvError } from "../env.ts";
import { sealedPushKey } from "./push.ts";
import { getSetting, setSetting } from "./setup.ts";

const {
  connections,
  deployKeys,
  oauthClients,
  outboundWebhooks,
  projectEnv,
  providerCredentials,
  webhooks,
} = schema;

/** Keys an operator has said are gone for good, so what they sealed keeps no Perch from starting. */
const LOST_KEYS = "vault.lost_keys";

/** Where the id of the key is in a ciphertext: after two letters and the version (`@perch/vault`). */
const keyIdOf = (column: AnyPgColumn) =>
  sql<string>`encode(substring(${column} from 4 for 8), 'hex')`;

/** Every column the vault seals; `restart.test.ts` holds this against the schema. */
export const SEALED: readonly (readonly [PgTable, AnyPgColumn])[] = [
  [connections, connections.ciphertext],
  [oauthClients, oauthClients.ciphertextSecret],
  [webhooks, webhooks.ciphertext],
  [outboundWebhooks, outboundWebhooks.ciphertext],
  [providerCredentials, providerCredentials.ciphertext],
  [deployKeys, deployKeys.privateKeyCiphertext],
  [projectEnv, projectEnv.ciphertext],
];

/** How many things each key has sealed here, by the key's id. */
async function sealedBy(db: Db, vault: Vault): Promise<Map<string, number>> {
  const counts = new Map<string, number>();
  const add = (key: string, count: number) => counts.set(key, (counts.get(key) ?? 0) + count);
  for (const [table, column] of SEALED) {
    const key = keyIdOf(column);
    const rows = await db
      .select({ key, count: sql<number>`count(*)::int` })
      .from(table)
      // A model key that was removed from under a brain is a row with nothing in it.
      .where(sql`octet_length(${column}) > 0`)
      .groupBy(key);
    for (const row of rows) add(row.key, row.count);
  }
  const push = await sealedPushKey(db);
  if (push)
    add(vault.owns(push) ? vault.keyId : Buffer.from(push.subarray(3, 11)).toString("hex"), 1);
  return counts;
}

type KeyAt = { db: Db; vault: Vault; env: Pick<Env, "mode" | "dataDir"> };

/**
 * What stands between this key and the credentials that are here: the other keys they need, those of
 * them that nobody has given up, and the reason not to start when none of it opens.
 */
export async function lookAtKey(
  deps: KeyAt,
): Promise<{ others: string[]; missing: string[]; reason: string | null }> {
  const { db, vault, env } = deps;
  const counts = await sealedBy(db, vault);
  const opens = counts.has(vault.keyId);
  counts.delete(vault.keyId);
  const known = (await getSetting<string[]>(db, LOST_KEYS)) ?? [];
  const others = [...counts.keys()].sort();
  const missing = others.filter((key) => !known.includes(key));
  if (missing.length === 0 || opens) return { others, missing, reason: null };
  const count = missing.reduce((sum, key) => sum + (counts.get(key) ?? 0), 0);
  const where =
    env.mode === "laptop"
      ? `Put the file back at ${join(env.dataDir, "master.key")} (it was beside the database; a backup made with its key has it too)`
      : "Set PERCH_MASTER_KEY to the one this database was used with";
  return {
    others,
    missing,
    reason: `the master key is not the one this Perch's stored credentials were sealed with: ${count} of them need key ${missing.join(", ")}, and this one is ${vault.keyId}. ${where}. If it is gone for good, start once with PERCH_MASTER_KEY_LOST=on: everything else is kept, and each of those credentials has to be entered again`,
  };
}

/**
 * Refuses to start when nothing that is sealed here opens, unless the operator says that the key is
 * lost. What opens and what does not can be mixed, after a key was lost once already: then the
 * connections that do not are marked, and say so on their page.
 */
export async function requireKey(
  deps: KeyAt & { env: Pick<Env, "masterKeyLost">; log: Logger },
): Promise<void> {
  const { db, vault, env, log } = deps;
  const { others, missing, reason } = await lookAtKey(deps);
  if (reason && !env.masterKeyLost) throw new EnvError(reason);
  if (others.length === 0) return;
  if (env.masterKeyLost && missing.length > 0) await setSetting(db, LOST_KEYS, others);
  for (const table of [connections, providerCredentials]) {
    const column = table.ciphertext;
    await db
      .update(table)
      .set({ status: "invalid", updatedAt: new Date() })
      .where(and(inArray(keyIdOf(column), others), sql`${table.status} <> 'revoked'`));
  }
  if (missing.length > 0) {
    log.warn(
      { keys: others, key: vault.keyId },
      "some stored credentials were sealed with another master key and cannot be opened",
    );
  }
}

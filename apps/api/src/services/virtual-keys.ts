/**
 * Minting, listing and revoking the keys `/v1` is reached with (spec §3.4, §7.1; task 4.1).
 *
 * A key is a secret that spends money, so it follows the same rules an api token does: generated
 * here, hashed before it is stored, shown exactly once, and revocable without deleting what it
 * spent. The calling half — resolving a key and paying for a call — is `ModelGatewayService`.
 */
import type { Bus } from "@perch/bus";
import type { Db, DbHandle, KeyBudget, KeySubject, VirtualKey } from "@perch/db";
import type { Logger } from "pino";
import type { ActorContext } from "../auth/authorize.ts";
import { PerchError } from "../errors.ts";
import { listProfiles } from "../repos/brains.ts";
import {
  getVirtualKey,
  insertVirtualKey,
  listVirtualKeys,
  revokeVirtualKey,
} from "../repos/virtual-keys.ts";
import { hashKey, isHere, mintKey } from "./model-gateway.ts";

export type VirtualKeysDeps = { db: DbHandle; bus: Bus; log: Logger };

export type MintedKey = { key: string; row: VirtualKey };

export class VirtualKeysService {
  constructor(private readonly deps: VirtualKeysDeps) {}

  private get db(): Db {
    return this.deps.db.db;
  }

  list(workspaceId: string): Promise<VirtualKey[]> {
    return listVirtualKeys(this.db, workspaceId);
  }

  /**
   * A new `pk_…`. The plaintext is in the answer and nowhere else, ever again. It is shown once, so
   * whatever would make every call with it fail is said now: somebody who is not here, or a brain
   * that is not.
   */
  async mint(input: {
    workspaceId: string;
    name: string;
    subjectType: KeySubject;
    subjectId?: string;
    budget: KeyBudget;
    models: string[];
    expiresAt?: Date;
    createdBy: string;
    by: ActorContext;
  }): Promise<MintedKey> {
    if (input.expiresAt && input.expiresAt.getTime() <= Date.now()) {
      throw PerchError.validation("a key cannot expire in the past");
    }
    await this.requireSubject(input);
    await this.requireModels(input.workspaceId, input.models);
    const { key, prefix } = mintKey();
    const row = await insertVirtualKey(this.db, {
      workspaceId: input.workspaceId,
      subjectType: input.subjectType,
      ...(input.subjectId ? { subjectId: input.subjectId } : {}),
      name: input.name,
      keyHash: hashKey(key),
      prefix,
      budget: input.budget,
      models: input.models,
      ...(input.expiresAt ? { expiresAt: input.expiresAt } : {}),
      createdBy: input.createdBy,
    });
    await this.deps.bus.publish(
      "virtual_key.created",
      {
        workspaceId: row.workspaceId,
        virtualKeyId: row.id,
        subjectType: row.subjectType,
        ...(row.subjectId ? { subjectId: row.subjectId } : {}),
        ...(row.budget.limitUsd === undefined ? {} : { limitUsd: row.budget.limitUsd }),
      },
      input.by,
    );
    return { key, row };
  }

  /** Who a key speaks for is in the workspace, and a key for nobody in particular names nobody. */
  private async requireSubject(input: {
    workspaceId: string;
    subjectType: KeySubject;
    subjectId?: string;
  }): Promise<void> {
    const { workspaceId, subjectType: type, subjectId: id } = input;
    if (type === "external") {
      if (!id) return;
      throw PerchError.validation(
        "an external key speaks for nobody, so it takes no subject_id; name a subject_type with it",
        { field: "subject_id" },
      );
    }
    if (!id) throw PerchError.validation(`a ${type} key needs a subject_id`);
    if (await isHere(this.db, workspaceId, { type, id })) return;
    throw PerchError.validation(
      type === "user"
        ? "that person is not a member of this workspace"
        : `that ${type} is not in this workspace`,
      { field: "subject_id" },
    );
  }

  /** Every brain a key is narrowed to is one there is, by the name a call would match it by. */
  private async requireModels(workspaceId: string, models: readonly string[]): Promise<void> {
    if (models.length === 0) return;
    const names = new Set(
      (await listProfiles(this.db, workspaceId)).map((profile) => profile.name.toLowerCase()),
    );
    const missing = models.filter((name) => !names.has(name.toLowerCase()));
    if (missing.length === 0) return;
    throw PerchError.validation(`there is no brain here called ${missing.join(", ")}`, {
      field: "models",
      missing,
    });
  }

  /** Revoking is a one-way door, and the ledger keeps what the key spent. */
  async revoke(workspaceId: string, id: string, by: ActorContext): Promise<VirtualKey> {
    const row = await getVirtualKey(this.db, id);
    if (!row || row.workspaceId !== workspaceId) throw PerchError.notFound("virtual key");
    const revoked = await revokeVirtualKey(this.db, id, new Date());
    // Already revoked is not an error: the caller wanted it gone and it is gone.
    if (!revoked) return row;
    await this.deps.bus.publish("virtual_key.revoked", { workspaceId, virtualKeyId: id }, by);
    return revoked;
  }
}

/**
 * The model gateway at `/v1` (spec §3.4, §7.4; task 4.1).
 *
 * Anything that can talk to OpenAI can talk to a Perch: a virtual key in the `Authorization`
 * header, a model profile's name where the model goes, and the workspace's own credential doing
 * the work. The credential never leaves this process — that is the whole point of a gateway — and
 * every call leaves a row in `usage_events` saying what it cost.
 *
 * The fidelity rule of §3.4 still holds: engines get native provider credentials, and this serves
 * chat bots and external consumers. Nothing here is in a session's path.
 */
import type { Bus } from "@perch/bus";
import type {
  Db,
  DbHandle,
  KeySubject,
  ModelProfile,
  UsageActor,
  UsageEvent,
  VirtualKey,
} from "@perch/db";
import { type CallUsage, costOf, type LanguageModel, modelFor } from "@perch/gateway";
import type { Logger } from "pino";
import type { ActorContext } from "../auth/authorize.ts";
import { PerchError } from "../errors.ts";
import { getBot } from "../repos/bots.ts";
import { listProfiles, othersCredentials } from "../repos/brains.ts";
import {
  findVirtualKeyByHash,
  insertUsageEvent,
  spentByKey,
  touchVirtualKey,
} from "../repos/virtual-keys.ts";
import { findMembership } from "../repos/workspaces.ts";
import type { BrainsService } from "./brains.ts";
import { getRunner, mayServe } from "./runners.ts";

export type ModelGatewayDeps = {
  db: DbHandle;
  bus: Bus;
  log: Logger;
  brains: BrainsService;
};

/** `pk_…`: the prefix §3.4 gives a virtual key. */
export const KEY_PREFIX = "pk_";

export function hashKey(key: string): string {
  return new Bun.CryptoHasher("sha256").update(key).digest("hex");
}

export function mintKey(): { key: string; prefix: string } {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  const key = `${KEY_PREFIX}${Buffer.from(bytes).toString("base64url")}`;
  // Enough to tell two keys apart in a list, not enough to be one.
  return { key, prefix: key.slice(0, 11) };
}

/** A key that may make a call right now, with what it is allowed to spend. */
export type ResolvedKey = {
  row: VirtualKey;
  workspaceId: string;
  subjectType: KeySubject;
  subjectId: string | null;
  /**
   * Whose own credentials it reaches, or null for nobody's. A person's, only when that person minted
   * it: an admin may give anybody a key, and what it spends is filed under them, but nobody can lend
   * somebody else's provider account (ADR-0206).
   */
  speaker: string | null;
  /** Whose bot it is a key for, when it is one: what it spends is on their budget too. */
  ownerId: string | null;
};

/** What a request asks for that decides which of a provider's APIs it goes to. */
export type CallOptions = { chat?: boolean };

/** The model to call, and the profile it came from. */
export type Chosen = {
  profile: ModelProfile;
  model: LanguageModel;
  provider: string;
  modelId: string;
};

/**
 * Whether a person, a bot or a runner is in the workspace right now: what a key may be minted for,
 * and how long it answers.
 */
export async function isHere(
  db: Db,
  workspaceId: string,
  subject: { type: Exclude<KeySubject, "external">; id: string },
): Promise<boolean> {
  if (subject.type === "user") return (await findMembership(db, workspaceId, subject.id)) !== null;
  if (subject.type === "bot") return (await getBot(db, subject.id))?.workspaceId === workspaceId;
  const runner = await getRunner(db, subject.id);
  // The shared runner belongs to no workspace and serves every one.
  if (runner?.workspaceId && runner.workspaceId !== workspaceId) return false;
  return await mayServe(db, runner);
}

const DAY_MS = 86_400_000;

function windowStart(period: string | undefined, now: Date): Date | null {
  if (period === "day") return new Date(now.getTime() - DAY_MS);
  if (period === "month") return new Date(now.getTime() - 30 * DAY_MS);
  return null;
}

export class ModelGatewayService {
  constructor(private readonly deps: ModelGatewayDeps) {}

  private get db(): Db {
    return this.deps.db.db;
  }

  /**
   * The key behind a `Bearer pk_…`, or null. Expired, revoked, unknown and speaking for somebody
   * who is not here any more are one answer on purpose: a caller learns whether their key works,
   * not which of them it is.
   */
  async resolve(key: string): Promise<ResolvedKey | null> {
    if (!key.startsWith(KEY_PREFIX)) return null;
    const row = await findVirtualKeyByHash(this.db, hashKey(key));
    if (!row) return null;
    const now = new Date();
    if (row.revokedAt) return null;
    if (row.expiresAt && row.expiresAt.getTime() < now.getTime()) return null;
    if (!(await this.subjectIsHere(row))) return null;
    const bot =
      row.subjectType === "bot" && row.subjectId ? await getBot(this.db, row.subjectId) : null;
    if (!row.lastUsedAt || now.getTime() - row.lastUsedAt.getTime() > 60_000) {
      await touchVirtualKey(this.db, row.id, now);
    }
    return {
      row,
      workspaceId: row.workspaceId,
      subjectType: row.subjectType,
      subjectId: row.subjectId,
      speaker: row.subjectType === "user" && row.createdBy === row.subjectId ? row.subjectId : null,
      ownerId: bot?.ownerId ?? null,
    };
  }

  /**
   * Whether whoever a key speaks for is in the workspace right now (ADR-0199). Asked on every call,
   * as an api token's membership is, so leaving ends the key without anybody having to revoke it. An
   * external key is nobody in particular: revoking it is the only way it ends.
   */
  private async subjectIsHere(row: VirtualKey): Promise<boolean> {
    if (row.subjectType === "external") return true;
    if (!row.subjectId) return false;
    return isHere(this.db, row.workspaceId, { type: row.subjectType, id: row.subjectId });
  }

  /** What is left of a key's budget, or null when it has no ceiling. */
  async remaining(row: VirtualKey, now = new Date()): Promise<number | null> {
    const limit = row.budget.limitUsd;
    if (limit === undefined) return null;
    const spent = await spentByKey(this.db, row.id, windowStart(row.budget.period, now));
    return Math.round((limit - spent) * 1e6) / 1e6;
  }

  /**
   * The profiles this key may name: the workspace's, narrowed by the key's own list, without the
   * ones on a personal credential it does not reach. Those are left out here rather than refused
   * later, so that a model id finds the brain that can answer and a list has only brains that do.
   */
  async allowed(key: ResolvedKey): Promise<ModelProfile[]> {
    const others = await othersCredentials(this.db, key.workspaceId, key.speaker);
    const wanted = new Set(key.row.models.map((one) => one.toLowerCase()));
    return (await listProfiles(this.db, key.workspaceId)).filter(
      (profile) =>
        !(profile.credentialId && others.has(profile.credentialId)) &&
        (wanted.size === 0 || wanted.has(profile.name.toLowerCase())),
    );
  }

  /** The profile a request named, on this key's allow-list, or a 404. */
  async named(key: ResolvedKey, name: string): Promise<ModelProfile> {
    const profile = pick(await this.allowed(key), name);
    if (profile) return profile;
    throw PerchError.notFound("model", { detail: `${name} is not a model this key may use` });
  }

  /**
   * The model a request named (spec §7.4: "model = profile name or provider/model_id on the
   * allow-list"), resolved through this key's allow-list and into something callable.
   */
  async choose(key: ResolvedKey, name: string, options: CallOptions = {}): Promise<Chosen> {
    return await this.callable(await this.named(key, name), key, options);
  }

  /** A profile as something to call, with its credential decrypted for this call alone. */
  private async callable(
    profile: ModelProfile,
    key: ResolvedKey,
    options: CallOptions,
  ): Promise<Chosen> {
    const model = await this.deps.brains.languageModel(profile, key.speaker ?? "", options);
    return { profile, model, provider: profile.provider, modelId: profile.modelId };
  }

  /**
   * The chain to try, in order: the profile itself, then whatever its `fallbacks` name that this
   * key may also use (ADR-0147). A name that is not on the allow-list, or whose credential is not
   * this caller's to spend, is skipped rather than refused — a chain is a preference, not a promise
   * about somebody else's key.
   */
  async chain(key: ResolvedKey, first: Chosen, options: CallOptions = {}): Promise<Chosen[]> {
    if (first.profile.fallbacks.length === 0) return [first];
    const profiles = await this.allowed(key);
    const chain: Chosen[] = [first];
    for (const name of first.profile.fallbacks) {
      const next = pick(profiles, name);
      if (!next || next.id === first.profile.id) continue;
      try {
        chain.push(await this.callable(next, key, options));
      } catch (error) {
        if (!(error instanceof PerchError)) throw error;
      }
    }
    return chain;
  }

  /**
   * Writes what a call cost and says so on the bus. Every caller of a model ends up here — the
   * gateway, and in time the bots and the sessions — so one query answers "what did this cost".
   */
  async record(input: {
    workspaceId: string;
    actorType: UsageActor;
    actorId?: string | null;
    /** Whose bot it is, when a bot spent it. */
    ownerId?: string | null;
    virtualKeyId?: string | null;
    sessionId?: string | null;
    botRunId?: string | null;
    provider: string;
    modelId: string;
    inputTokens: number;
    outputTokens: number;
    cachedTokens?: number;
    /** The tokens are an estimate, because the provider did not say (ADR-0206). */
    estimated?: boolean;
    costUsd: number;
    by: ActorContext;
  }): Promise<UsageEvent> {
    const row = await insertUsageEvent(this.db, input);
    await this.deps.bus.publish(
      "usage.recorded",
      {
        workspaceId: input.workspaceId,
        usageEventId: row.id,
        // §7.7's actor kinds are the four a person can be in this workspace; a key that is nobody
        // in particular says `system` on the bus and stays `external` in the ledger.
        actorType: input.actorType === "external" ? "system" : input.actorType,
        ...(input.actorId ? { actorId: input.actorId } : {}),
        provider: input.provider,
        modelId: input.modelId,
        inputTokens: row.inputTokens,
        outputTokens: row.outputTokens,
        costUsd: Number(row.costUsd),
        ...(input.estimated ? { estimated: true } : {}),
      },
      { ...input.by, topics: [`ws:${input.workspaceId}`] },
    );
    return row;
  }

  /** What a call cost, from its tokens — the same table a bot run is priced with. */
  cost(model: { provider: string; modelId: string }, usage: CallUsage): number {
    return costOf(model, usage);
  }

  /**
   * Embeddings through the gateway (spec §3.4: 1024 dimensions everywhere). The profile says which
   * model; the credential is this process's business and nobody else's.
   */
  async embed(
    key: ResolvedKey,
    profile: ModelProfile,
    texts: readonly string[],
  ): Promise<{ vectors: number[][]; usage: CallUsage }> {
    return await this.deps.brains.embed(profile, key.speaker ?? "", texts);
  }

  /** The model list `/v1/models` answers with: the profiles this key may name. */
  async models(key: ResolvedKey): Promise<ModelProfile[]> {
    return await this.allowed(key);
  }
}

/** `chat`, `openai/gpt-4o` or a profile's own name — all three name one profile. */
function pick(profiles: readonly ModelProfile[], name: string): ModelProfile | null {
  const wanted = name.trim().toLowerCase();
  const byName = profiles.find((one) => one.name.toLowerCase() === wanted);
  if (byName) return byName;
  const byQualified = profiles.find(
    (one) => `${one.provider}/${one.modelId}`.toLowerCase() === wanted,
  );
  if (byQualified) return byQualified;
  // Bare model ids are how most clients are configured; the first profile serving it wins.
  return profiles.find((one) => one.modelId.toLowerCase() === wanted) ?? null;
}

/** So a route can keep the `modelFor` import in one place when it needs a raw model. */
export { modelFor };

/**
 * Brains (spec §3.4, §3.6 lane A; task 1.15): the credentials a workspace can run models on, the
 * profiles that name a model to run, and the catalog each credential can actually reach.
 *
 * The invariant this file exists to keep (AGENTS.md §1.6): a secret goes vault → here → either the
 * provider's own Authorization header or an engine's environment, and nowhere else. Nothing a
 * caller receives, and no log line, ever carries one — the API answers with a hint like `sk…4f2a`.
 */
import type { Bus } from "@perch/bus";
import type {
  Bot,
  BotInstall,
  CredentialKind,
  CredentialScope,
  Db,
  ModelProfile,
  ProfileDefault,
  ProviderCredential,
} from "@perch/db";
import {
  type CallUsage,
  CatalogError,
  type CatalogModel,
  detectOllama,
  embedCounted,
  type LanguageModel,
  listModels,
  modelFor,
  PROVIDERS,
  providerInfo,
  sendableKey,
  UNSENDABLE_KEY,
} from "@perch/gateway";
import type { Vault } from "@perch/vault";
import type { Logger } from "pino";
import type { ActorContext } from "../auth/authorize.ts";
import { isUniqueViolation, PerchError } from "../errors.ts";
import {
  type FetchLike,
  OUTBOUND_WORK,
  type OutboundPolicy,
  outboundFetch,
  PUBLIC_ONLY,
  requireReachable,
  sameUrl,
} from "../net/outbound.ts";
import {
  defaultProfile,
  deleteProfile,
  getCredential,
  getProfile,
  insertCredential,
  insertProfile,
  listCredentials,
  listProfiles,
  makeDefault,
  removeCredential,
  removedCredentials,
  setCredentialStatus,
} from "../repos/brains.ts";

export type BrainsDeps = {
  db: Db;
  bus: Bus;
  vault: Vault;
  log: Logger;
  /** Where a local Ollama might be, beyond the default port (PERCH_OLLAMA_URL). */
  ollamaUrls?: readonly string[];
  /**
   * What a base URL a member typed may reach (ADR-0173). Absent means public addresses only; boot
   * passes laptop mode's (or the operator's) allowance.
   */
  outbound?: OutboundPolicy | undefined;
  /** What makes the catalog request under the outbound checks (tests stand in for a provider). */
  fetch?: FetchLike | undefined;
};

/** A credential as a caller may see it: everything except the secret. */
export type CredentialView = {
  id: string;
  provider: string;
  providerName: string;
  kind: CredentialKind;
  scope: CredentialScope;
  label: string;
  baseUrl: string | null;
  status: string;
  ownerId: string;
  /** The last few characters of a key, so a person can tell two apart. Never the whole thing. */
  hint: string | null;
  createdAt: string;
};

/** What a person sees of a key: the first two and last four characters of anything long enough. */
export function secretHint(secret: string): string | null {
  const trimmed = secret.trim();
  if (trimmed.length < 8) return null;
  return `${trimmed.slice(0, 2)}…${trimmed.slice(-4)}`;
}

/** What somebody on a brain with another person's key is told, whichever door they came by. */
const NOT_YOURS =
  "this brain's credential is not yours to use; pick another brain, or ask an admin for one on a workspace key";

const SYSTEM: ActorContext = { actor: { type: "system" }, meta: {} };

const AAD = (workspaceId: string) => `provider_credential:${workspaceId}`;

/** Somebody's own key is nobody else's business, as their own connection is not. */
function topicsOf(row: ProviderCredential): string[] {
  return [row.scope === "user" ? `inbox:${row.ownerId}` : `ws:${row.workspaceId}`];
}

export class BrainsService {
  constructor(private readonly deps: BrainsDeps) {}

  /** The providers Perch knows, plus a local Ollama if one is answering right now. */
  async providers(): Promise<{
    providers: typeof PROVIDERS;
    ollama: { baseUrl: string; models: CatalogModel[] } | null;
  }> {
    const ollama = await detectOllama({
      ...(this.deps.ollamaUrls ? { urls: this.deps.ollamaUrls } : {}),
    }).catch(() => null);
    return { providers: PROVIDERS, ollama };
  }

  credentials(workspaceId: string, userId: string): Promise<ProviderCredential[]> {
    return listCredentials(this.deps.db, workspaceId, userId);
  }

  view(row: ProviderCredential): CredentialView {
    return {
      id: row.id,
      provider: row.provider,
      providerName: providerInfo(row.provider)?.name ?? row.provider,
      kind: row.kind,
      scope: row.scope,
      label: row.label,
      baseUrl: row.baseUrl,
      status: row.status,
      ownerId: row.ownerId,
      hint: row.hint,
      createdAt: row.createdAt.toISOString(),
    };
  }

  /**
   * Adds a key or an endpoint. An endpoint may have no secret at all (a laptop's Ollama); a key
   * provider must have one. The secret is encrypted before it touches the database.
   */
  async addCredential(input: {
    workspaceId: string;
    userId: string;
    provider: string;
    kind: CredentialKind;
    scope: CredentialScope;
    label: string;
    secret?: string;
    baseUrl?: string;
    by: ActorContext;
  }): Promise<ProviderCredential> {
    const info = providerInfo(input.provider);
    if (!info) {
      throw PerchError.validation(`unknown provider ${input.provider}`, {
        provider: input.provider,
        known: PROVIDERS.map((p) => p.id),
      });
    }
    const secret = input.secret?.trim() ?? "";
    if (input.kind === "api_key" && !secret) {
      throw PerchError.validation("an API key credential needs a key");
    }
    if (secret && !sendableKey(secret)) throw PerchError.validation(UNSENDABLE_KEY);
    const baseUrl = input.baseUrl?.trim() || null;
    if (input.kind === "endpoint" && !baseUrl && !info.baseUrl) {
      throw PerchError.validation("an endpoint credential needs a base URL");
    }
    // A base URL is where every call on this credential goes, from the api's own network: one a
    // member typed has to be somewhere public, unless it is one the operator configured (ADR-0173).
    if (baseUrl && !this.operatorConfigured(input.provider, baseUrl)) {
      await requireReachable(baseUrl, "base_url", { policy: this.policy() });
    }
    const row = await insertCredential(this.deps.db, {
      workspaceId: input.workspaceId,
      scope: input.scope,
      ownerId: input.userId,
      provider: input.provider,
      kind: input.kind,
      ciphertext: await this.deps.vault.encrypt(secret, AAD(input.workspaceId)),
      label: input.label.trim(),
      hint: secret ? secretHint(secret) : null,
      baseUrl,
    });
    await this.deps.bus.publish(
      "connection.created",
      { workspaceId: row.workspaceId, connectionId: row.id, provider: row.provider },
      { ...input.by, topics: topicsOf(row) },
    );
    return row;
  }

  /** A credential the person may use here, or nothing. */
  async credentialFor(
    workspaceId: string,
    userId: string,
    id: string,
  ): Promise<ProviderCredential | null> {
    const row = await getCredential(this.deps.db, id);
    if (!row || row.workspaceId !== workspaceId || row.status === "revoked") return null;
    if (row.scope === "user" && row.ownerId !== userId) return null;
    return row;
  }

  async removeCredential(
    row: ProviderCredential,
    by: ActorContext,
  ): Promise<{ profiles: string[] }> {
    const affected = await removeCredential(this.deps.db, row.id);
    await this.deps.bus.publish(
      "connection.revoked",
      { workspaceId: row.workspaceId, connectionId: row.id, provider: row.provider },
      { ...by, topics: topicsOf(row) },
    );
    return { profiles: affected.map((profile) => profile.name) };
  }

  /** Refuses a brain whose credential was taken away: without it, it would mean another one. */
  async standing(profile: ModelProfile): Promise<void> {
    if (!profile.credentialId) return;
    const row = await getCredential(this.deps.db, profile.credentialId);
    if (row?.status !== "revoked") return;
    throw PerchError.validation(
      `the credential of the brain ${profile.name} was removed; pick another brain, or have an admin remove this one and make it again on a credential that is there`,
      { profile: profile.name, reason: "credential_removed" },
    );
  }

  /**
   * The credential calls on this brain are made with, or null for one that names none. A brain
   * whose credential was removed, or is somebody else's, is refused, and never gone on with as if
   * it had been made without one.
   */
  async credentialOf(profile: ModelProfile, userId: string): Promise<ProviderCredential | null> {
    if (!profile.credentialId) return null;
    await this.standing(profile);
    const row = await this.credentialFor(profile.workspaceId, userId, profile.credentialId);
    if (!row) throw PerchError.validation(NOT_YOURS, { profile: profile.name });
    return row;
  }

  /** Which of these credentials' brains have to be made again, for the list that shows them. */
  removed(workspaceId: string): Promise<Set<string>> {
    return removedCredentials(this.deps.db, workspaceId);
  }

  /**
   * What this credential can reach, asked of the provider. The answer doubles as the test button:
   * a provider that lists models is a provider that took the key.
   */
  async models(row: ProviderCredential): Promise<CatalogModel[]> {
    const secret = await this.secret(row);
    const about = { workspaceId: row.workspaceId, connectionId: row.id, provider: row.provider };
    const topics = topicsOf(row);
    // The catalog request goes through the outbound checks unless the URL is the operator's own.
    const guarded =
      row.baseUrl && !this.operatorConfigured(row.provider, row.baseUrl)
        ? outboundFetch({ policy: this.policy(), transport: this.deps.fetch })
        : this.deps.fetch;
    try {
      const models = await listModels({
        provider: row.provider,
        baseUrl: row.baseUrl,
        apiKey: secret || null,
        ...(guarded ? { fetch: guarded } : {}),
      });
      if (row.status !== "active" && (await setCredentialStatus(this.deps.db, row.id, "active"))) {
        await this.deps.bus.publish("connection.refreshed", about, { ...SYSTEM, topics });
      }
      return models;
    } catch (error) {
      if (error instanceof CatalogError) {
        // 401/403 means the key is wrong; anything else may be the network, so the row stands.
        if (error.status === 401 || error.status === 403) {
          if (await setCredentialStatus(this.deps.db, row.id, "invalid")) {
            const why = "the provider refused it";
            await this.deps.bus.publish(
              "connection.failed",
              { ...about, error: why },
              { ...SYSTEM, topics },
            );
          }
        }
        throw new PerchError("upstream_failed", error.message, undefined, 502);
      }
      throw error;
    }
  }

  profiles(workspaceId: string): Promise<ModelProfile[]> {
    return listProfiles(this.deps.db, workspaceId);
  }

  async addProfile(input: {
    workspaceId: string;
    userId: string;
    name: string;
    provider: string;
    modelId: string;
    credentialId?: string;
    defaultFor?: ProfileDefault;
    /** Other profiles to try when this one's provider will not answer (task 4.1). */
    fallbacks?: string[];
    by: ActorContext;
  }): Promise<ModelProfile> {
    if (input.credentialId) {
      const credential = await this.credentialFor(
        input.workspaceId,
        input.userId,
        input.credentialId,
      );
      if (!credential) throw PerchError.notFound("credential");
      if (credential.provider !== input.provider) {
        throw PerchError.validation("the credential is for another provider", {
          credential: credential.provider,
          profile: input.provider,
        });
      }
    }
    const name = input.name.trim();
    const row = await insertProfile(this.deps.db, {
      workspaceId: input.workspaceId,
      name,
      provider: input.provider,
      modelId: input.modelId.trim(),
      credentialId: input.credentialId ?? null,
      defaultFor: null,
      fallbacks: input.fallbacks ?? [],
    }).catch((error: unknown) => {
      if (!isUniqueViolation(error, "model_profiles_workspace_name_idx")) throw error;
      throw PerchError.conflict(`there is already a brain called ${name}`);
    });
    const promoted = input.defaultFor
      ? await makeDefault(this.deps.db, input.workspaceId, row.id, input.defaultFor)
      : null;
    await this.deps.bus.publish(
      "model_profile.created",
      {
        workspaceId: row.workspaceId,
        modelProfileId: row.id,
        provider: row.provider,
        modelId: row.modelId,
        ...(promoted?.defaultFor ? { defaultFor: promoted.defaultFor } : {}),
      },
      input.by,
    );
    return promoted ?? row;
  }

  async profileFor(workspaceId: string, id: string): Promise<ModelProfile | null> {
    const row = await getProfile(this.deps.db, id);
    return row && row.workspaceId === workspaceId ? row : null;
  }

  /**
   * The brain a bot was given: the one the room picked where its maker lets it be picked (spec §5.2
   * "model picker per DM when the bot allows"), else the one its spec names, else none, and then it
   * is the workspace's default for whatever it does.
   */
  async namedBy(
    bot: Pick<Bot, "workspaceId" | "spec">,
    install?: Pick<BotInstall, "scopes"> | null,
  ): Promise<ModelProfile | null> {
    const picked = bot.spec.brain?.pick ? install?.scopes.brain : undefined;
    const wanted = picked ?? bot.spec.brain?.profile;
    if (!wanted) return null;
    const profile = (await this.profiles(bot.workspaceId)).find((row) => row.name === wanted);
    if (!profile) {
      throw PerchError.validation(
        picked
          ? `the brain picked here (${picked}) is not here any more; pick another, or go back to the bot's own`
          : `this bot's brain (${wanted}) is not here; its owner can name another in its spec (brain.profile)`,
      );
    }
    return profile;
  }

  /** Whether this person (or bot) may run on this brain: its key is the workspace's, or theirs. */
  async usable(profile: ModelProfile, userId: string): Promise<boolean> {
    if (!profile.credentialId) return true;
    return (await this.credentialFor(profile.workspaceId, userId, profile.credentialId)) !== null;
  }

  /**
   * Whether `engineEnv` hands an agent a provider's key for this brain. One without a credential
   * does not, and neither does an endpoint that needs no key: an agent with a sign-in of its own is
   * then on that, whatever the brain is called (ADR-0196).
   */
  async handsKey(profile: ModelProfile): Promise<boolean> {
    if (!profile.credentialId) return false;
    const row = await getCredential(this.deps.db, profile.credentialId);
    const info = row ? providerInfo(row.provider) : null;
    // An agent that is not told of an Ollama has no use for its key.
    if (!row || !info?.envVar || info.local) return false;
    return row.kind === "api_key" || row.hint !== null;
  }

  async setDefault(
    workspaceId: string,
    id: string,
    kind: ProfileDefault,
    by: ActorContext,
  ): Promise<ModelProfile | null> {
    const row = await makeDefault(this.deps.db, workspaceId, id, kind);
    if (row) {
      await this.deps.bus.publish(
        "model_profile.updated",
        { workspaceId, modelProfileId: row.id, defaultFor: kind },
        by,
      );
    }
    return row;
  }

  async removeProfile(row: ModelProfile, by: ActorContext): Promise<void> {
    await deleteProfile(this.deps.db, row.id);
    await this.deps.bus.publish(
      "model_profile.deleted",
      { workspaceId: row.workspaceId, modelProfileId: row.id },
      by,
    );
  }

  defaultFor(workspaceId: string, kind: ProfileDefault): Promise<ModelProfile | null> {
    return defaultProfile(this.deps.db, workspaceId, kind);
  }

  /**
   * What an engine needs in its environment to run this profile (spec §3.4 fidelity rule: engines
   * get native provider credentials). The only place a secret leaves this service, and it goes
   * straight into `session.create {env}` — never to a client, never to a log line.
   */
  async engineEnv(profile: ModelProfile, userId: string): Promise<Record<string, string>> {
    const credential = await this.credentialOf(profile, userId);
    if (!credential) return {};
    const info = providerInfo(credential.provider);
    const secret = await this.secret(credential);
    const env: Record<string, string> = {};
    if (info?.envVar && secret) env[info.envVar] = secret;
    const own = (credential.baseUrl ?? "").trim().replace(/\/+$/, "");
    // The base URL goes into the variable the provider's own agents read, the way they read it:
    // without the version for the ones that add it. In another provider's, the key would go to the
    // provider's public address, whatever stands in front of it here.
    switch (credential.provider) {
      case "ollama":
        if (own) env.OLLAMA_HOST = own.replace(/\/v1$/, "");
        break;
      case "anthropic":
        if (own) env.ANTHROPIC_BASE_URL = own.replace(/\/v1$/, "");
        break;
      case "google":
        if (own) env.GOOGLE_GEMINI_BASE_URL = own.replace(/\/v1beta$/, "");
        break;
      default: {
        // An OpenAI key always comes with the address it is for. A project may have an
        // OPENAI_API_KEY of its own beside a brain without one, and not this (`reservedEnv`), so it
        // is how a runner knows whose the key is.
        const base = own || (credential.provider === "openai" && secret ? info?.baseUrl : "");
        if (base) env.OPENAI_BASE_URL = base;
      }
    }
    return env;
  }

  /**
   * The brain as something that can be called (task 2.6). The key is decrypted here, handed to the
   * gateway, and held by the model object for the length of the call — it never reaches a bot, a
   * prompt, a log line or a client (AGENTS §1.6).
   *
   * `userId` is who the call is on behalf of: a bot's owner, or the person asking. A user-scoped
   * credential is theirs alone, which is what stops a shared bot spending somebody's personal key.
   * `chat` is for a caller that asks for what only `chat/completions` has (`ModelRequest.chat`).
   */
  async languageModel(
    profile: ModelProfile,
    userId: string,
    options: { chat?: boolean } = {},
  ): Promise<LanguageModel> {
    const credential = await this.credentialOf(profile, userId);
    if (!credential) {
      // No credential: an endpoint that needs none (a local Ollama on its default port).
      return modelFor({ provider: profile.provider, modelId: profile.modelId, ...options });
    }
    return modelFor({
      provider: credential.provider,
      modelId: profile.modelId,
      baseUrl: credential.baseUrl,
      apiKey: await this.secret(credential),
      fetch: this.fetchFor(credential),
      ...options,
    });
  }

  /**
   * Text as vectors on this brain, with what it used. A credential that is somebody else's is a
   * refusal, as it is for a chat: going on without it would send the text to the provider's own
   * address instead of the one the brain is for.
   */
  async embed(
    profile: ModelProfile,
    userId: string,
    input: readonly string[],
  ): Promise<{ vectors: number[][]; usage: CallUsage }> {
    const credential = await this.credentialOf(profile, userId);
    if (!credential) {
      return embedCounted({ provider: profile.provider, model: profile.modelId, input });
    }
    return embedCounted({
      provider: credential.provider,
      model: profile.modelId,
      input,
      baseUrl: credential.baseUrl,
      apiKey: await this.secret(credential),
      fetch: this.fetchFor(credential),
    });
  }

  /**
   * What makes the requests on this credential. A base URL a member typed is checked on every call
   * and every redirect, not only when it was saved: its name can move and its server can redirect
   * (ADR-0173). The operator's own URLs and the providers' defaults use the platform's fetch.
   */
  private fetchFor(credential: ProviderCredential): FetchLike | undefined {
    const { provider, baseUrl } = credential;
    if (!baseUrl || this.operatorConfigured(provider, baseUrl)) return this.deps.fetch;
    return outboundFetch({
      policy: this.policy(),
      transport: this.deps.fetch,
      ...OUTBOUND_WORK,
    });
  }

  private policy(): OutboundPolicy {
    return this.deps.outbound ?? PUBLIC_ONLY;
  }

  /**
   * Whether a base URL is one the operator put there rather than one a member typed: the provider's
   * own default, or a PERCH_OLLAMA_URL. Those are not a member's say-so, so they are exempt from the
   * outbound checks (ADR-0173).
   */
  private operatorConfigured(provider: string, baseUrl: string): boolean {
    const known = [providerInfo(provider)?.baseUrl, ...(this.deps.ollamaUrls ?? [])];
    return known.some((url) => sameUrl(url, baseUrl));
  }

  private async secret(row: ProviderCredential): Promise<string> {
    let secret: string;
    try {
      secret = await this.deps.vault.decryptString(row.ciphertext, AAD(row.workspaceId));
    } catch (error) {
      this.deps.log.error(
        { err: error, credentialId: row.id },
        "a credential could not be decrypted",
      );
      throw new PerchError("upstream_failed", "this credential could not be read", undefined, 502);
    }
    // One kept from before that was asked when it was added.
    if (secret && !sendableKey(secret)) throw PerchError.upstream(UNSENDABLE_KEY);
    return secret;
  }
}

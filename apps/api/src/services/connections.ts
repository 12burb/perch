/**
 * Connections (spec §3.5; task 1.16): how Perch reaches a service on someone's behalf.
 *
 * The invariant this file exists to keep (AGENTS.md §1.6): a connection's token goes vault → here
 * → the one upstream request that needs it, and nowhere else. No caller, engine, bot, transcript,
 * or log line ever sees one. `tokenFor` is the single door, and everything that needs to call a
 * provider goes through it. What is about a repository goes through `gitCredential` or
 * `repositoryToken` in front of it: a repository's URL is a member's to type, so whether the
 * connection is for that host is asked before there is a token (ADR-0200).
 */

import { type Dirent, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { namesChannel } from "@perch/bots";
import type { Bus } from "@perch/bus";
import {
  accountFrom,
  apiBaseOf,
  authorizationServer,
  CIMD_PATH,
  callbackUrl,
  chooseClient,
  clientMetadata,
  DiscoveryError,
  deleteGitHubGrant,
  exchangeCode,
  exchangeCodeAt,
  type FetchLike,
  GitHubAppError,
  gitOriginsOf,
  installationAccount,
  installationToken,
  listUpstreamTools,
  type Manifest,
  McpError,
  mcpTokenHeaders,
  mcpUrlOf,
  OAuthError,
  openUpstream,
  parseManifest,
  protectedResource,
  type RegistrationLane,
  refreshTokens,
  refusalStatus,
  revokeToken,
  sendable,
  startAuthorization,
  startAuthorizationAt,
  tokenHeaders,
} from "@perch/connect";
import { MANIFESTS } from "@perch/connectors";
import type {
  Connection,
  ConnectionGrant,
  ConnectionKind,
  ConnectionMetadata,
  ConnectionOwner,
  Db,
  GrantSubject,
  OauthClient,
  Project,
} from "@perch/db";
import { errorText } from "@perch/db";
import {
  hostnameOf,
  originText,
  type RemoteOrigin,
  remoteOrigin,
  sameHost,
  sameOrigin,
} from "@perch/events";
import type { Vault } from "@perch/vault";
import type { Logger } from "pino";
import { z } from "zod";
import type { ActorContext } from "../auth/authorize.ts";
import { PerchError } from "../errors.ts";
import {
  OUTBOUND_WORK,
  type OutboundPolicy,
  outboundFetch,
  PUBLIC_ONLY,
  requireReachable,
  sameUrl,
} from "../net/outbound.ts";
import { getBot } from "../repos/bots.ts";
import {
  allConnections,
  deleteConnection,
  deleteGrant,
  deleteOauthClient,
  findGrant,
  findOauthClient,
  getConnection,
  hasSiblingSignIn,
  insertConnection,
  leaversConnections,
  listConnections,
  listGrants,
  listOauthClients,
  markRefreshed,
  nameConnectionServer,
  personalConnections,
  setConnectionStatus,
  topicsOf,
  updateConnectionSecret,
  upsertGrant,
  upsertOauthClient,
} from "../repos/connections.ts";
import { findRunnerByLink } from "../repos/runners.ts";
import { findMembership } from "../repos/workspaces.ts";
import { decryptDeployKey } from "./deploy-keys.ts";
import { toolFailure } from "./mcp.ts";

export type ConnectionsDeps = {
  db: Db;
  bus: Bus;
  vault: Vault;
  log: Logger;
  /** Every callback, the CIMD document, and a webhook URL is built from this (spec §3.1). */
  publicUrl: string;
  /** Overridable so a test can stand in for a provider. */
  fetch?: FetchLike;
  /**
   * What a URL a member supplied may reach (ADR-0173): a connection's `api_base` or `mcp_url`, and
   * everything MCP discovery finds from one. Absent means public addresses only; boot passes laptop
   * mode's (or the operator's) allowance. The manifest's own endpoints are the operator's, and exempt.
   */
  outbound?: OutboundPolicy | undefined;
  /**
   * A directory of `<id>/manifest.yaml` to read on top of the built-in connectors (spec §5.5
   * "Everything else via manifests"; task 3.11, PERCH_CONNECTORS_DIR).
   */
  connectorsDir?: string | undefined;
};

/**
 * The manifests in a directory, by id (task 3.11). A self-hoster adds a provider by dropping a
 * file in: no rebuild, and nothing about it is special afterwards. Anything unreadable is logged
 * and skipped — one bad file does not cost an instance its other connectors.
 */
export function readConnectorsDir(dir: string | undefined, log: Logger): Record<string, string> {
  if (!dir) return {};
  const out: Record<string, string> = {};
  let entries: Dirent[];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch (error) {
    log.warn({ err: error, dir }, "the connectors directory could not be read");
    return out;
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const file = join(dir, entry.name, "manifest.yaml");
    try {
      out[entry.name] = readFileSync(file, "utf8");
    } catch (error) {
      log.warn({ err: error, connector: entry.name }, "a connector manifest could not be read");
    }
  }
  return out;
}

/** A connection as a caller may see it: everything except the secret. */
export type ConnectionView = {
  id: string;
  provider: string;
  providerName: string;
  kind: ConnectionKind;
  ownerType: ConnectionOwner;
  ownerId: string;
  scopes: string[];
  status: string;
  account: string | null;
  /** The last few characters of a pasted token, so two are tellable apart. Never the whole thing. */
  hint: string | null;
  /** Whether Test has anything to ask: some providers have no call that proves a pasted token. */
  testable: boolean;
  expiresAt: string | null;
  createdAt: string;
};

/** What a person sees of a token: the first two and last four characters of anything long enough. */
export function tokenHint(token: string): string | null {
  const trimmed = token.trim();
  if (trimmed.length < 8) return null;
  return `${trimmed.slice(0, 2)}…${trimmed.slice(-4)}`;
}

/** What a GitHub App connection stores instead of a token: the app's id and its private key. */
export type AppSecret = { appId: string; privateKey: string };

const AAD = (workspaceId: string) => `connection:${workspaceId}`;

/** How close to expiry a token is refreshed at: a minute, so a call in flight does not run out. */
const REFRESH_SKEW_MS = 60_000;

/**
 * What an OAuth connection keeps in the vault: both tokens, and — for a client a server registered
 * on the spot (RFC 7591) — the secret it issued, which a refresh and a revocation need again.
 */
const tokenPairSchema = z.object({
  access: z.string(),
  refresh: z.string().optional(),
  client_secret: z.string().optional(),
});
type TokenPair = z.infer<typeof tokenPairSchema>;

function hasRunOut(row: Connection): boolean {
  return row.expiresAt !== null && row.expiresAt.getTime() <= Date.now();
}

/** Whether a token is close enough to expiry to be swapped before it is used. */
function dueForRefresh(row: Connection): boolean {
  const expires = row.expiresAt?.getTime();
  return expires !== undefined && expires - Date.now() <= REFRESH_SKEW_MS;
}

/** How long Test waits for a provider. */
const TEST_MS = 15_000;

/** What is said of a token that no header can carry. Never the token. */
const UNSENDABLE =
  "this token has a space, a line break or an invisible character in it that no request can carry; copy it again";

/**
 * Whether an error is the provider's no to the credential. Anything else says nothing about it: the
 * provider was down, or slow, or had been asked too often.
 */
function isRefusal(error: unknown): boolean {
  if (error instanceof PerchError) return error.details?.reason === "refused";
  const status = (...refused: number[]) =>
    refused.includes((error as { status?: number }).status ?? 0);
  // An installation that was taken away is not there any more, and that is as final as a no.
  if (error instanceof GitHubAppError) return status(401, 403, 404);
  if (error instanceof OAuthError) return status(400, 401, 403);
  return error instanceof McpError && status(401);
}

/** What Slack calls its own trouble, where any other `error` is about the token or its owner. */
const UNWELL = /internal|unavailable|timeout|ratelimited|fatal/;

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) if (a[i] !== b[i]) return false;
  return true;
}

const SYSTEM: ActorContext = { actor: { type: "system" }, meta: {} };

/** What git is given of a connection, for one clone or one push. */
export type GitCredential = {
  token: string;
  username: string;
  /** Where it may be shown: the only origins the runner lets a push with it reach. */
  origins: string[];
};

/** Where and as whom a connection's tokens are refreshed and handed back. */
type ClientFor = {
  tokenUrl: string;
  clientId: string;
  clientSecret: string | null;
  resource?: string | undefined;
  fetcher: FetchLike;
};

export class ConnectionsService {
  private readonly manifests = new Map<string, Manifest>();
  /** Authorizations in flight, by state (see Pending below). */
  private readonly pending = new Map<string, Pending>();
  /** Refreshes in flight, by connection id: one at a time per connection (ADR-0173). */
  private readonly refreshing = new Map<string, Promise<string | null>>();
  /** What is being handed back to its provider after the row is gone. */
  private readonly handingBack = new Set<Promise<void>>();

  constructor(private readonly deps: ConnectionsDeps) {
    // The ones this build ships, then any this instance was given a directory of. A manifest that
    // does not parse is a build problem, not a request problem: say so loudly and carry on without
    // that provider rather than refusing to boot.
    const sources = { ...MANIFESTS, ...readConnectorsDir(deps.connectorsDir, deps.log) };
    for (const [id, source] of Object.entries(sources)) {
      try {
        this.manifests.set(id, parseManifest(source));
      } catch (error) {
        deps.log.error({ err: error, connector: id }, "a connector manifest could not be read");
      }
    }
  }

  /**
   * What somebody connected as themselves goes when they do (ADR-0199). Returns the way to stop.
   */
  start(): () => void {
    return this.deps.bus.subscribe("member.removed", async ({ payload, actor, meta }) => {
      const { workspaceId, userId } = payload;
      const by = { actor: actor ?? SYSTEM.actor, meta: meta ?? {} };
      await this.forget(await personalConnections(this.deps.db, workspaceId, userId), by);
    });
  }

  /** The same for a removal that nobody was there to hear. */
  async forgetLeavers(): Promise<void> {
    const rows = await leaversConnections(this.deps.db);
    if (rows.length === 0) return;
    await this.forget(rows, SYSTEM);
    this.deps.log.info({ connections: rows.length }, "connections of people who left removed");
  }

  /**
   * Gone here at once, and handed back to the provider without anybody waiting for that: whoever
   * removed the person has no use for how long somebody else's servers take.
   */
  private async forget(rows: Connection[], by: ActorContext): Promise<void> {
    for (const row of rows) await this.drop(row, by);
    for (const row of rows) {
      const work = this.handBack(row).finally(() => this.handingBack.delete(work));
      this.handingBack.add(work);
    }
  }

  /** Resolves when nothing is being handed back any more. */
  async settled(): Promise<void> {
    await Promise.all(this.handingBack);
  }

  /** Every provider this instance can connect to. */
  providers(): Manifest[] {
    return [...this.manifests.values()];
  }

  manifest(provider: string): Manifest {
    const found = this.manifests.get(provider);
    if (!found) {
      throw PerchError.validation(`unknown provider ${provider}`, {
        provider,
        known: [...this.manifests.keys()],
      });
    }
    return found;
  }

  /** Where this provider sends someone back (spec §7.1), and where it posts events. */
  callback(provider: string): string {
    return callbackUrl(this.deps.publicUrl, provider);
  }

  connections(workspaceId: string, userId: string): Promise<Connection[]> {
    return listConnections(this.deps.db, workspaceId, userId);
  }

  view(row: Connection): ConnectionView {
    return {
      id: row.id,
      provider: row.provider,
      providerName: this.manifests.get(row.provider)?.name ?? row.provider,
      kind: row.kind,
      ownerType: row.ownerType,
      ownerId: row.ownerId,
      scopes: row.scopes,
      status: row.status,
      account: row.metadata.account ?? null,
      hint: row.metadata.hint ?? null,
      testable: this.testable(row),
      expiresAt: row.expiresAt?.toISOString() ?? null,
      createdAt: row.createdAt.toISOString(),
    };
  }

  /**
   * The paste lane (spec §3.5, "always available"): a personal access token or an API key. It is
   * checked against the provider before it is kept, so a typo is caught here rather than at the
   * first clone. A provider with nothing to check it against (`testable`) is asked nothing.
   */
  async addToken(input: {
    workspaceId: string;
    userId: string;
    provider: string;
    token: string;
    ownerType: ConnectionOwner;
    apiBase?: string;
    mcpUrl?: string;
    by: ActorContext;
  }): Promise<Connection> {
    const manifest = this.manifest(input.provider);
    const token = input.token.trim();
    if (!token) throw PerchError.validation("a token connection needs a token");
    if (!sendable(token)) throw PerchError.validation(UNSENDABLE, { field: "token" });
    if (
      manifest.token_prefix.length > 0 &&
      !manifest.token_prefix.some((prefix: string) => token.startsWith(prefix))
    ) {
      // Not a hard refusal in the provider's eyes, but almost always a paste from the wrong field.
      throw PerchError.validation(`that does not look like a ${manifest.name} token`, {
        expected: manifest.token_prefix,
      });
    }
    await this.checkOverrides(manifest, input);
    const checked = await this.check(manifest, token, "pasted", input.apiBase);
    return this.store({
      ...input,
      kind: "token",
      secret: token,
      scopes: checked.scopes,
      expiresAt: null,
      metadata: {
        ...(checked.account ? { account: checked.account } : {}),
        ...(tokenHint(token) ? { hint: tokenHint(token) as string } : {}),
        ...(input.apiBase ? { apiBase: input.apiBase } : {}),
        ...(input.mcpUrl ? { mcpUrl: input.mcpUrl } : {}),
      },
    });
  }

  /**
   * The GitHub App lane (spec §3.5): Perch keeps the app's private key and mints a short-lived
   * installation token for each call. The key is the only long-lived secret, and it never leaves
   * the vault except inside `tokenFor`.
   */
  async addGitHubApp(input: {
    workspaceId: string;
    userId: string;
    provider: string;
    appId: string;
    privateKey: string;
    installationId: string;
    ownerType: ConnectionOwner;
    apiBase?: string;
    mcpUrl?: string;
    by: ActorContext;
  }): Promise<Connection> {
    const manifest = this.manifest(input.provider);
    if (!manifest.auth.includes("github_app")) {
      throw PerchError.validation(`${manifest.name} has no app lane`);
    }
    const secret: AppSecret = { appId: input.appId.trim(), privateKey: input.privateKey };
    if (!secret.appId) throw PerchError.validation("an app connection needs the app id");
    await this.checkOverrides(manifest, input);
    // Minting once proves the key, the app id, and the installation all line up before it is kept.
    try {
      await installationToken({
        appId: secret.appId,
        privateKeyPem: secret.privateKey,
        installationId: input.installationId,
        apiBase: apiBaseOf(manifest, input.apiBase),
        fetch: this.restFetch(manifest, input.apiBase),
      });
    } catch (error) {
      throw this.upstream(error, manifest);
    }
    const account = await installationAccount({
      appId: secret.appId,
      privateKeyPem: secret.privateKey,
      installationId: input.installationId,
      apiBase: apiBaseOf(manifest, input.apiBase),
      fetch: this.restFetch(manifest, input.apiBase),
    }).catch(() => null);
    return this.store({
      ...input,
      kind: "github_app",
      secret: JSON.stringify(secret),
      scopes: [],
      expiresAt: null,
      metadata: {
        installationId: input.installationId,
        ...(account ? { account } : {}),
        ...(input.apiBase ? { apiBase: input.apiBase } : {}),
        ...(input.mcpUrl ? { mcpUrl: input.mcpUrl } : {}),
      },
    });
  }

  /**
   * The OAuth2 lane (spec §3.5): where to send someone, remembering the state and verifier the
   * callback will be checked against. The app's own credentials come from oauth_clients.
   */
  async startOAuth(input: {
    workspaceId: string;
    userId: string;
    provider: string;
    ownerType: ConnectionOwner;
    scopes?: string[];
  }): Promise<{ url: string; state: string }> {
    const manifest = this.manifest(input.provider);
    if (!manifest.oauth) {
      throw PerchError.validation(`${manifest.name} has no OAuth lane; paste a token instead`);
    }
    const client = await findOauthClient(this.deps.db, input.workspaceId, input.provider);
    if (!client) {
      throw PerchError.validation(
        `no ${manifest.name} app is registered here; add one under Use my own app`,
        { provider: input.provider },
      );
    }
    const started = startAuthorization({
      manifest,
      clientId: client.clientId,
      redirectUri: this.callback(input.provider),
      ...(input.scopes ? { scopes: input.scopes } : {}),
    });
    this.pending.set(started.state, {
      workspaceId: input.workspaceId,
      userId: input.userId,
      provider: input.provider,
      codeVerifier: started.codeVerifier,
      ownerType: input.ownerType,
      expiresAt: Date.now() + PENDING_MS,
    });
    this.sweep();
    return { url: started.url, state: started.state };
  }

  /** Where somebody started what a callback is about, for them alone; asked before it is finished. */
  startedIn(state: string | undefined, userId: string | null): string | null {
    const pending = state ? this.pending.get(state) : undefined;
    return pending && userId !== null && pending.userId === userId ? pending.workspaceId : null;
  }

  /**
   * The other half: the code comes back, is traded for tokens, and becomes a connection. The state
   * is single-use — a replayed callback finds nothing, which is the point of keeping it.
   *
   * The state is bound to the person who started the flow and the provider it was started for
   * (RFC 6749 §10.12). A callback that arrives in a browser signed in as somebody else — someone
   * handed another person's authorize link — or on another provider's path is refused, and the
   * state is spent either way, so an account can never be attached to a connection its owner did
   * not start. Who the connection is recorded as having been made by is the starter, from the
   * state, never whoever's browser it happens to be.
   */
  async finishOAuth(input: {
    state: string;
    code: string;
    /** The provider named in the callback's path. */
    provider: string;
    /** Who is signed in to Perch in the browser that came back, or null for nobody. */
    userId: string | null;
    /** The request's own id and address, for the audit row. */
    meta: ActorContext["meta"];
  }): Promise<Connection> {
    const pending = this.pending.get(input.state);
    this.pending.delete(input.state);
    if (!pending || pending.expiresAt < Date.now()) {
      throw PerchError.validation("this authorization is not one Perch is waiting for");
    }
    if (pending.provider !== input.provider) {
      throw PerchError.validation("this authorization was started for another service");
    }
    if (input.userId !== pending.userId) {
      throw PerchError.forbidden(
        "finish connecting in a browser signed in to Perch as the person who started it",
        { reason: "authorization_started_by_someone_else" },
      );
    }
    // Starting it was a member's to do, and so is finishing it (ADR-0199).
    if (!(await findMembership(this.deps.db, pending.workspaceId, pending.userId))) {
      throw PerchError.notFound("workspace");
    }
    const by: ActorContext = { actor: { type: "user", id: pending.userId }, meta: input.meta };
    const manifest = this.manifest(pending.provider);
    // The MCP lane traded at endpoints discovery found, not at the manifest's (task 2.14).
    if (pending.mcp) return this.finishMcpOAuth(manifest, pending, { code: input.code, by });
    const client = await findOauthClient(this.deps.db, pending.workspaceId, pending.provider);
    if (!client) throw PerchError.validation("the app this started with is gone");
    const secret = client.ciphertextSecret
      ? await this.deps.vault
          .decryptString(client.ciphertextSecret, AAD(pending.workspaceId))
          .catch(() => null)
      : null;
    const tokens = await exchangeCode({
      manifest,
      clientId: client.clientId,
      clientSecret: secret,
      redirectUri: this.callback(pending.provider),
      code: input.code,
      codeVerifier: pending.codeVerifier,
      fetcher: this.direct(),
    }).catch((error: unknown) => {
      throw this.refusedCode(manifest, error);
    });
    const checked = await this.check(manifest, tokens.accessToken, "signed_in").catch(() => ({
      account: null,
      scopes: [] as string[],
    }));
    return this.store({
      workspaceId: pending.workspaceId,
      userId: pending.userId,
      provider: pending.provider,
      kind: "oauth2",
      ownerType: pending.ownerType,
      // Both halves together: a refresh needs the pair, and neither is ever read back out.
      secret: JSON.stringify({
        access: tokens.accessToken,
        ...(tokens.refreshToken ? { refresh: tokens.refreshToken } : {}),
      } satisfies TokenPair),
      scopes: tokens.scopes.length > 0 ? tokens.scopes : checked.scopes,
      expiresAt: tokens.expiresAt ?? null,
      metadata: checked.account ? { account: checked.account } : {},
      by,
    });
  }

  /**
   * Why a sign-in came to nothing at the last step. The person is told on the page they come back
   * to, and whoever runs this in the log: a client secret with a typo in it is theirs to put right.
   */
  private refusedCode(manifest: Manifest, error: unknown): PerchError {
    this.deps.log.warn({ err: error, provider: manifest.id }, "a sign-in could not be finished");
    return PerchError.validation(
      `${manifest.name} did not finish the sign-in: ${errorText(error)}`,
    );
  }

  /**
   * The MCP lane's other half: the code is traded at the token endpoint discovery found, with the
   * resource indicator that says which MCP server the token is for (RFC 8707).
   */
  private async finishMcpOAuth(
    manifest: Manifest,
    pending: Pending,
    input: { code: string; by: ActorContext },
  ): Promise<Connection> {
    const mcp = pending.mcp;
    if (!mcp) throw PerchError.validation("this authorization is not one Perch is waiting for");
    const tokens = await exchangeCodeAt({
      tokenUrl: mcp.tokenEndpoint,
      clientId: mcp.clientId,
      clientSecret: mcp.clientSecret ?? null,
      redirectUri: this.callback(pending.provider),
      code: input.code,
      codeVerifier: pending.codeVerifier,
      resource: mcp.resource,
      fetcher: mcp.override ? this.guarded() : this.direct(),
    }).catch((error: unknown) => {
      throw this.refusedCode(manifest, error);
    });
    return this.store({
      workspaceId: pending.workspaceId,
      userId: pending.userId,
      provider: pending.provider,
      kind: "mcp_oauth",
      ownerType: pending.ownerType,
      secret: JSON.stringify({
        access: tokens.accessToken,
        ...(tokens.refreshToken ? { refresh: tokens.refreshToken } : {}),
        // A client registered on the spot is this connection's alone: its secret is sealed with
        // it, for the refreshes and the revocation that need it again. A workspace's own app's
        // secret stays with the app.
        ...(mcp.lane === "dcr" && mcp.clientSecret ? { client_secret: mcp.clientSecret } : {}),
      } satisfies TokenPair),
      scopes: tokens.scopes,
      expiresAt: tokens.expiresAt ?? null,
      // Everything here is public: which lane, which server, which client. The secret is vaulted.
      // The MCP server is the one the member typed, if they typed one — never whatever a metadata
      // document said it was.
      metadata: {
        lane: mcp.lane,
        issuer: mcp.issuer,
        tokenEndpoint: mcp.tokenEndpoint,
        clientId: mcp.clientId,
        resource: mcp.resource,
        ...(mcp.override ? { mcpUrl: mcp.override } : {}),
        ...(mcp.revocationEndpoint ? { revocationEndpoint: mcp.revocationEndpoint } : {}),
      },
      by: input.by,
    });
  }

  /**
   * The MCP lane (spec §3.5 "MCP OAuth discovery via RFC 9728 → RFC 8414/OIDC metadata → PKCE";
   * task 2.14). Ask the provider's MCP server which authorization server guards it, ask that server
   * where its endpoints are, and be somebody it will talk to — an app registered here, this
   * instance's own metadata document, or a client registered on the spot.
   *
   * An MCP server a member typed is somewhere the operator never vouched for (ADR-0173): every
   * request discovery makes from it goes through the outbound checks, and the workspace's own
   * registered app — whose secret would travel to whatever token endpoint that server names — is
   * used only with the manifest's own MCP server. A typed server gets CIMD or a client of its own.
   */
  async startMcpOAuth(input: {
    workspaceId: string;
    userId: string;
    provider: string;
    ownerType: ConnectionOwner;
    scopes?: string[];
    /** A self-hosted instance of this provider, the way `api_base` overrides its REST host. */
    mcpUrl?: string | undefined;
  }): Promise<{ url: string; state: string; lane: RegistrationLane }> {
    const manifest = this.manifest(input.provider);
    const override = this.mcpOverride(manifest, input.mcpUrl);
    const mcpUrl = override ?? mcpUrlOf(manifest);
    if (!mcpUrl) {
      throw PerchError.validation(`${manifest.name} has no MCP server; paste a token instead`);
    }
    if (override) await requireReachable(override, "mcp_url", { policy: this.policy() });
    const fetcher = override ? this.guarded() : this.direct();
    const resource = await protectedResource(mcpUrl, fetcher);
    const issuer = resource?.authorization_servers[0];
    if (!issuer) {
      throw PerchError.validation(
        `${manifest.name}'s MCP server does not say how to authorize; paste a token instead`,
      );
    }
    const server = await authorizationServer(issuer, fetcher);
    if (!server) {
      throw PerchError.validation(`${issuer} does not publish its endpoints`);
    }
    const registered = override
      ? null
      : await findOauthClient(this.deps.db, input.workspaceId, input.provider);
    const secret = registered?.ciphertextSecret
      ? await this.deps.vault
          .decryptString(registered.ciphertextSecret, AAD(input.workspaceId))
          .catch(() => null)
      : null;
    const choice = await chooseClient({
      server,
      ...(registered
        ? { preRegistered: { clientId: registered.clientId, clientSecret: secret } }
        : {}),
      cimdUrl: `${this.deps.publicUrl.replace(/\/+$/, "")}${CIMD_PATH}`,
      registration: registrationFor(
        clientMetadata({
          publicUrl: this.deps.publicUrl,
          version: "1",
          providers: [input.provider],
        }),
      ),
      fetcher,
    }).catch((error: unknown) => {
      if (error instanceof DiscoveryError) throw PerchError.validation(error.message);
      throw error;
    });
    // The resource the token is asked for: the document's own spelling of it, which RFC 9728 has
    // already checked names the server asked about.
    const resourceId = resource?.resource ?? mcpUrl;
    const started = startAuthorizationAt({
      authorizeUrl: server.authorization_endpoint,
      clientId: choice.clientId,
      redirectUri: this.callback(input.provider),
      scopes: input.scopes ?? resource?.scopes_supported ?? server.scopes_supported ?? [],
      resource: resourceId,
    });
    this.pending.set(started.state, {
      workspaceId: input.workspaceId,
      userId: input.userId,
      provider: input.provider,
      codeVerifier: started.codeVerifier,
      ownerType: input.ownerType,
      expiresAt: Date.now() + PENDING_MS,
      mcp: {
        lane: choice.lane,
        clientId: choice.clientId,
        ...(choice.clientSecret ? { clientSecret: choice.clientSecret } : {}),
        issuer,
        tokenEndpoint: server.token_endpoint,
        resource: resourceId,
        ...(server.revocation_endpoint ? { revocationEndpoint: server.revocation_endpoint } : {}),
        ...(override ? { override } : {}),
      },
    });
    this.sweep();
    return { url: started.url, state: started.state, lane: choice.lane };
  }

  /**
   * The pre-registered lane (spec §3.5): an app this workspace registered with a provider. Saving
   * the same app again without its secret keeps the one it has, since every refresh needs it.
   */
  async registerApp(input: {
    workspaceId: string;
    provider: string;
    clientId: string;
    clientSecret?: string;
    by: ActorContext;
  }): Promise<OauthClient> {
    this.manifest(input.provider);
    const { workspaceId, provider } = input;
    const clientId = input.clientId.trim();
    const secret = input.clientSecret?.trim();
    for (const [field, value] of [
      ["client_id", clientId],
      ["client_secret", secret],
    ] as const) {
      if (value !== undefined && !sendable(value)) {
        throw PerchError.validation(
          `the ${field} is empty, or has a space or an invisible character in it; copy it again`,
          { field },
        );
      }
    }
    const before = (await this.apps(workspaceId)).find(
      (one) => one.provider === provider && one.workspaceId === workspaceId,
    );
    const kept = before?.clientId === clientId ? before.ciphertextSecret : null;
    const row = await upsertOauthClient(this.deps.db, {
      workspaceId,
      provider,
      clientId,
      ciphertextSecret: secret ? await this.deps.vault.encrypt(secret, AAD(workspaceId)) : kept,
      redirectUri: this.callback(provider),
    });
    await this.appsChanged(workspaceId, provider, input.by);
    return row;
  }

  /** The apps a sign-in here can use: the workspace's own, and the instance's behind them. */
  apps(workspaceId: string): Promise<OauthClient[]> {
    return listOauthClients(this.deps.db, workspaceId);
  }

  /** Forgets the workspace's app. What was signed in to through it can no longer be renewed. */
  async forgetApp(workspaceId: string, provider: string, by: ActorContext): Promise<boolean> {
    const gone = await deleteOauthClient(this.deps.db, workspaceId, provider);
    if (gone) await this.appsChanged(workspaceId, `-${provider}`, by);
    return gone;
  }

  /** Which one, as an environment's change has its key: `oauth_clients:github`, `-github` for one gone. */
  private async appsChanged(workspaceId: string, which: string, by: ActorContext): Promise<void> {
    await this.deps.bus.publish(
      "workspace.updated",
      { workspaceId, changes: ["oauth_clients", `oauth_clients:${which}`] },
      by,
    );
  }

  /** Forgets authorizations nobody came back from, so the map cannot grow without bound. */
  private sweep(): void {
    const now = Date.now();
    for (const [state, pending] of this.pending) {
      if (pending.expiresAt < now) this.pending.delete(state);
    }
  }

  /** A connection the person may use here, or nothing (§3.5: personal ones are theirs alone). */
  async connectionFor(workspaceId: string, userId: string, id: string): Promise<Connection | null> {
    const row = await getConnection(this.deps.db, id);
    if (!row || row.workspaceId !== workspaceId) return null;
    if (row.ownerType === "workspace") return row;
    // Theirs while they are here: what leaves with them may still be on its way out.
    if (row.ownerId !== userId) return null;
    return (await findMembership(this.deps.db, workspaceId, userId)) ? row : null;
  }

  /**
   * A new access token, when the one stored is about to expire (spec §3.5 "refresh jobs on the
   * Postgres queue"; task 3.11). Null when nothing needed doing, which is the usual answer.
   *
   * It happens on use rather than on a timer: a connection nobody is using does not need a live
   * token, and one that is being used gets a fresh one at the moment it matters. A refresh the
   * provider refuses marks the connection invalid and says so, rather than handing back a token that
   * will be refused a moment later. One that got no answer marks it unreachable, and what is left of
   * the old token's life is used.
   *
   * One refresh at a time per connection (ADR-0173): callers that arrive while one is running wait
   * for its answer instead of spending the same refresh token a second time — a provider that
   * rotates refresh tokens refuses the second use, and that refusal is not a dead connection.
   */
  private async refreshed(
    manifest: Manifest,
    row: Connection,
    pair: TokenPair,
  ): Promise<string | null> {
    if (!pair.refresh || !dueForRefresh(row)) return null;
    const running = this.refreshing.get(row.id);
    if (running) return running;
    const work = this.refreshOnce(manifest, row).finally(() => {
      this.refreshing.delete(row.id);
    });
    this.refreshing.set(row.id, work);
    return work;
  }

  private async refreshOnce(manifest: Manifest, seen: Connection): Promise<string | null> {
    // Start from what is stored now, not from the row the caller read: another api process may
    // have refreshed this connection in between, and then its token is the one to use.
    const row = (await getConnection(this.deps.db, seen.id)) ?? seen;
    const pair = await this.pairOf(row);
    if (!dueForRefresh(row)) return pair.access;
    if (!pair.refresh) return null;
    const client = await this.clientFor(manifest, row, pair);
    if (!client) return null;
    try {
      const tokens = await refreshTokens({
        tokenUrl: client.tokenUrl,
        clientId: client.clientId,
        clientSecret: client.clientSecret,
        refreshToken: pair.refresh,
        resource: client.resource,
        fetcher: client.fetcher,
      });
      await updateConnectionSecret(this.deps.db, row.id, {
        ciphertext: await this.deps.vault.encrypt(
          JSON.stringify({
            access: tokens.accessToken,
            // `refreshTokens` hands back the one it was given when the provider does not rotate,
            // so this is always the refresh token to keep.
            ...(tokens.refreshToken ? { refresh: tokens.refreshToken } : {}),
            ...(pair.client_secret ? { client_secret: pair.client_secret } : {}),
          } satisfies TokenPair),
          AAD(row.workspaceId),
        ),
        expiresAt: tokens.expiresAt ?? null,
        ...(tokens.scopes.length > 0 ? { scopes: tokens.scopes } : {}),
      });
      await markRefreshed(this.deps.db, row.id);
      await this.deps.bus.publish(
        "connection.refreshed",
        { workspaceId: row.workspaceId, connectionId: row.id, provider: row.provider },
        { ...SYSTEM, topics: topicsOf(row) },
      );
      return tokens.accessToken;
    } catch (error) {
      // Refused — but if what is stored changed while this refresh was out, another process's
      // refresh landed first (and spent the refresh token this one used). Its token is good.
      const latest = await getConnection(this.deps.db, row.id);
      if (latest && !sameBytes(latest.ciphertext, row.ciphertext)) {
        return (await this.pairOf(latest)).access;
      }
      // When the provider said no, somebody has to sign in again, and a card that says so is more
      // use than a call that fails a second later for a reason nobody sees.
      await this.failed(row, error);
      this.deps.log.warn(
        { err: error, connectionId: row.id, provider: row.provider },
        "a connection could not be refreshed",
      );
      if (!isRefusal(error) && !hasRunOut(row)) return pair.access;
      throw this.upstream(error, manifest);
    }
  }

  /**
   * Where a connection's tokens are refreshed and handed back, and as which client — or null when
   * this connection has no such place.
   *
   * The MCP lane uses the token endpoint and client stored with it. Its client secret depends on
   * the lane: a client registered on the spot has its own, sealed with the connection; the
   * workspace's own app's secret is used only against the manifest's own MCP server (ADR-0173) and
   * only while that app is still the one registered; a CIMD client has none.
   */
  private async clientFor(
    manifest: Manifest,
    row: Connection,
    pair: TokenPair,
  ): Promise<ClientFor | null> {
    if (row.kind === "mcp_oauth") {
      const tokenUrl = row.metadata.tokenEndpoint;
      const clientId = row.metadata.clientId;
      if (!tokenUrl || !clientId) return null;
      const override = this.mcpOverride(manifest, row.metadata.mcpUrl);
      const clientSecret =
        row.metadata.lane === "dcr"
          ? (pair.client_secret ?? null)
          : row.metadata.lane === "pre_registered" && !override
            ? await this.registeredSecret(row.workspaceId, row.provider, clientId)
            : null;
      // Rows made before the resource was stored kept it as their MCP server's URL.
      const resource = row.metadata.resource ?? row.metadata.mcpUrl;
      return {
        tokenUrl,
        clientId,
        clientSecret,
        ...(resource ? { resource } : {}),
        fetcher: override ? this.guarded() : this.direct(),
      };
    }
    if (row.kind === "oauth2" && manifest.oauth) {
      const client = await findOauthClient(this.deps.db, row.workspaceId, row.provider);
      if (!client) return null;
      return {
        tokenUrl: manifest.oauth.token_url,
        clientId: client.clientId,
        clientSecret: await this.registeredSecret(row.workspaceId, row.provider, client.clientId),
        fetcher: this.direct(),
      };
    }
    return null;
  }

  /** The workspace's registered app's secret, while `clientId` is still that app's id. */
  private async registeredSecret(
    workspaceId: string,
    provider: string,
    clientId: string,
  ): Promise<string | null> {
    const client = await findOauthClient(this.deps.db, workspaceId, provider);
    if (!client?.ciphertextSecret || client.clientId !== clientId) return null;
    return this.deps.vault
      .decryptString(client.ciphertextSecret, AAD(workspaceId))
      .catch(() => null);
  }

  /**
   * The token to call this provider with, right now. For a pasted token that is what was pasted;
   * for an app it is an installation token minted for this call. The only place a secret leaves
   * the vault, and it is never returned to a caller — only handed to the code making the request.
   */
  async tokenFor(row: Connection): Promise<string> {
    const token = await this.currentToken(row);
    // One kept from before that was asked when it was added.
    if (!sendable(token)) throw PerchError.upstream(UNSENDABLE);
    return token;
  }

  private async currentToken(row: Connection): Promise<string> {
    const manifest = this.manifest(row.provider);
    // Both OAuth kinds store the pair (`{ access, refresh }`); only the access token ever leaves.
    if (row.kind === "oauth2" || row.kind === "mcp_oauth") {
      const pair = await this.pairOf(row);
      const fresher = await this.refreshed(manifest, row, pair);
      if (fresher !== null || !hasRunOut(row)) return fresher ?? pair.access;
      // Nothing to renew it with, or nobody to renew it as: the provider would only say no to it.
      await this.lost(row, "expired", "it has run out and cannot be renewed");
      throw PerchError.upstream(
        `this ${manifest.name} sign-in has run out and cannot be renewed; connect it again in Settings, Connections`,
        { reason: "expired" },
      );
    }
    const secret = await this.secret(row);
    if (row.kind !== "github_app") return secret;
    const app = this.installation(manifest, row, secret);
    try {
      const minted = await installationToken(app);
      await this.worked(row);
      return minted.token;
    } catch (error) {
      await this.failed(row, error);
      throw this.upstream(error, manifest);
    }
  }

  /** How GitHub is asked about an app connection's installation, as the app. */
  private installation(manifest: Manifest, row: Connection, secret: string) {
    let app: AppSecret;
    try {
      app = JSON.parse(secret) as AppSecret;
    } catch {
      throw new PerchError("upstream_failed", "this connection could not be read", undefined, 502);
    }
    const installationId = row.metadata.installationId;
    if (!installationId) {
      throw PerchError.validation("this app connection has no installation");
    }
    return {
      appId: app.appId,
      privateKeyPem: app.privateKey,
      installationId,
      apiBase: apiBaseOf(manifest, row.metadata.apiBase),
      fetch: this.restFetch(manifest, row.metadata.apiBase),
    };
  }

  /** The provider took the credential just now, whatever it was thought to be worth before. */
  async worked(row: Connection, account?: string | null): Promise<void> {
    const named = account && account !== row.metadata.account ? account : undefined;
    if (row.status === "active" && !named) return;
    const known = await setConnectionStatus(this.deps.db, row.id, "active", named);
    if (!known || (row.status !== "invalid" && row.status !== "expired")) return;
    await this.deps.bus.publish(
      "connection.refreshed",
      { workspaceId: row.workspaceId, connectionId: row.id, provider: row.provider },
      { ...SYSTEM, topics: topicsOf(row) },
    );
  }

  /** It did not work, and the state says which of the two it was: a no, or no answer. */
  async failed(row: Connection, error: unknown): Promise<void> {
    if (isRefusal(error)) await this.lost(row, "invalid", "the provider refused it");
    else await setConnectionStatus(this.deps.db, row.id, "unreachable");
  }

  /**
   * It is no use until somebody connects it again, which is told once, by whoever noticed first: to
   * the audit log, and to a webhook that asked (ADR-0221). `why` is ours, never the provider's words.
   */
  private async lost(row: Connection, state: "invalid" | "expired", why: string): Promise<void> {
    if (!(await setConnectionStatus(this.deps.db, row.id, state))) return;
    await this.deps.bus.publish(
      "connection.failed",
      { workspaceId: row.workspaceId, connectionId: row.id, provider: row.provider, error: why },
      { ...SYSTEM, topics: topicsOf(row) },
    );
  }

  /**
   * The token for the provider's REST API. One that was signed in for at a server somebody typed is
   * that server's alone (RFC 8707), and the provider in the manifest has no business seeing it.
   */
  async apiToken(row: Connection): Promise<string> {
    this.assertForApi(row);
    return this.tokenFor(row);
  }

  private assertForApi(row: Connection): void {
    const manifest = this.manifest(row.provider);
    const elsewhere = this.signedInElsewhere(manifest, row);
    if (!elsewhere) return;
    throw PerchError.validation(
      `this connection was signed in to at ${elsewhere}, and its token is not sent to ${manifest.name} itself; connect ${manifest.name} for this`,
      { reason: "signed_in_elsewhere" },
    );
  }

  /** The host of the server somebody typed that this sign-in is for, when it is not the provider's. */
  private signedInElsewhere(manifest: Manifest, row: Connection): string | null {
    const typed = this.mcpOverride(manifest, row.metadata.mcpUrl);
    if (row.kind !== "mcp_oauth" || !typed) return null;
    const at = new URL(typed);
    return sameUrl(`${at.origin}${at.pathname}`, manifest.mcp_url) ? null : at.host;
  }

  /**
   * The origins this connection's repositories are on: its manifest's `git_hosts`, or the host of
   * its own `api_base` when it has one. From the connection alone, never from a project: a
   * project's `repo_url` is any member's to change. None for a sign-in at a server somebody typed,
   * whose token is for nothing else.
   */
  private gitOrigins(row: Connection): RemoteOrigin[] {
    const manifest = this.manifests.get(row.provider);
    if (!manifest || this.signedInElsewhere(manifest, row)) return [];
    return gitOriginsOf(manifest, this.apiOverride(manifest, row.metadata.apiBase)).flatMap(
      (one) => remoteOrigin(one) ?? [],
    );
  }

  /** Whether this connection's provider hosts git repositories at all. */
  hostsRepositories(row: Connection): boolean {
    return this.gitOrigins(row).length > 0;
  }

  /** Whether the repository at `repoUrl`, https or ssh, is on a host this connection is for. */
  isForRepository(row: Connection, repoUrl: string): boolean {
    const at = remoteOrigin(repoUrl);
    return at !== null && this.gitOrigins(row).some((one) => sameHost(one, at));
  }

  /**
   * The one question before a connection's token goes anywhere on a repository's account. A member
   * may use a workspace connection and may name any repository, so without it the token goes
   * wherever they say (ADR-0200). Asked before the token is minted, and answered as a 422.
   */
  private repositoryAt(
    row: Connection,
    repoUrl: string,
    same: (a: RemoteOrigin, b: RemoteOrigin) => boolean,
  ): RemoteOrigin {
    this.assertForApi(row);
    const { name } = this.manifest(row.provider);
    const origins = this.gitOrigins(row);
    if (origins.length === 0) {
      throw PerchError.validation(
        `${name} is not a git host (its connector names no git_hosts), so this connection cannot be used for a repository`,
        { provider: row.provider },
      );
    }
    const at = remoteOrigin(repoUrl);
    if (!at) {
      throw PerchError.validation(
        "this repository's URL does not say for certain which host it is on; use its https URL",
        { field: "repo_url" },
      );
    }
    if (!origins.some((one) => same(one, at))) {
      const own = origins.map(originText);
      // `github.com-work` is as good a host as any other to Perch: only the ssh config it is in says
      // that it is GitHub.
      const alias =
        at.scheme === "ssh"
          ? `. If ${hostnameOf(at)} is a name from an ssh config, Perch cannot know which host it stands for: use the repository's https address (a project's is changed in its Git panel)`
          : "";
      throw PerchError.validation(
        `this ${name} connection is for ${own.join(", ")}, and the repository is on ${originText(at)}; its token is not sent there${alias}`,
        { provider: row.provider, connection_is_for: own, repository_is_on: originText(at) },
      );
    }
    return at;
  }

  /**
   * Whether git may be given this connection's token for the repository at `repoUrl`: over the
   * connection's own scheme, on its own host and port. Throws a 422 that says why not; no token is
   * minted to find out, so a route can ask before it makes anything.
   *
   * A clone goes to `repoUrl` itself, so an ssh one is refused. A push goes to the checkout's
   * remote, which may well be the https one of a repository the project knows by its ssh address:
   * the right host is enough here, and the runner holds the push to the connection's origins.
   */
  assertGitCredential(row: Connection, repoUrl: string, use: "clone" | "push"): void {
    const ssh = remoteOrigin(repoUrl)?.scheme === "ssh";
    this.repositoryAt(row, repoUrl, ssh ? sameHost : sameOrigin);
    if (!ssh || use === "push") return;
    throw PerchError.validation(
      `a connection's token goes over https, and this repository's URL is an ssh one; use its https URL, or the workspace's deploy key`,
      { field: "repo_url" },
    );
  }

  /**
   * Whether this connection's token may be handed to the runner behind a link. A machine a member
   * connected (`perch runner connect`) is another host as far as a token goes: what it is sent is
   * its owner's to read. So it holds the tokens of its owner's connections and nobody else's, the
   * workspace's included (ADR-0200).
   */
  async mayHold(row: Connection, runnerId: string): Promise<boolean> {
    const owner = (await findRunnerByLink(this.deps.db, runnerId))?.ownerUserId ?? null;
    return owner === null || owner === row.ownerId;
  }

  /**
   * What git is given to clone or push one repository on this connection, on the runner it runs on.
   * The origins go with the token, because what a push reaches is up to the checkout and not to
   * `repoUrl`: the runner holds it to them. A project nobody told where its repository is (null)
   * has only that check.
   */
  async gitCredential(
    row: Connection,
    repoUrl: string | null,
    runnerId: string,
    use: "clone" | "push",
  ): Promise<GitCredential> {
    const origins = this.gitOrigins(row);
    if (repoUrl !== null || origins.length === 0) this.assertGitCredential(row, repoUrl ?? "", use);
    if (!(await this.mayHold(row, runnerId))) {
      throw PerchError.forbidden(
        "this project is on a member's own machine, and this connection's token is not given to it; use a connection of your own, or none to push with that machine's git sign-in",
        { reason: "runner_is_personal" },
      );
    }
    return {
      token: await this.tokenFor(row),
      // GitHub takes an installation or personal token as the password with any username; the
      // documented one for an app is x-access-token.
      username: "x-access-token",
      origins: origins.map(originText),
    };
  }

  /**
   * The workspace's deploy key, for pushing a project that is known by its ssh address: what it was
   * cloned with is what it goes back on. Null when there is none, and on a machine a member
   * connected, which is not given what is the workspace's.
   */
  async deployKeyFor(
    project: Pick<Project, "workspaceId" | "repoUrl">,
    runnerId: string,
  ): Promise<string | null> {
    if (remoteOrigin(project.repoUrl ?? "")?.scheme !== "ssh") return null;
    if ((await findRunnerByLink(this.deps.db, runnerId))?.ownerUserId) return null;
    return decryptDeployKey(this.deps, project.workspaceId);
  }

  /**
   * The token for the provider's own API about one repository: its pull requests, their checks. It
   * goes to the API's host whatever the URL says, but a repository from elsewhere would be answered
   * for by a stranger of the same name.
   */
  async repositoryToken(row: Connection, repoUrl: string): Promise<string> {
    this.repositoryAt(row, repoUrl, sameHost);
    return this.apiToken(row);
  }

  /**
   * Whether Test has anything to ask. An app is asked for a token and a sign-in's MCP server for its
   * tools; a token that is only for the REST API needs a call there that proves one.
   */
  private testable(row: Connection): boolean {
    if (row.kind === "github_app" || row.kind === "mcp_oauth") return true;
    return this.manifests.get(row.provider)?.test_path !== undefined;
  }

  /**
   * Does it still work? Asked of whoever the credential is for, the way that provider wants it, and
   * what it says is what the connection's state says from then on. This is the card's Test button.
   */
  async test(row: Connection): Promise<{ account: string | null; scopes: string[] }> {
    const manifest = this.manifest(row.provider);
    if (!this.testable(row)) {
      throw PerchError.validation(
        `${manifest.name} has no call that proves a token, so there is nothing to test; it is checked the first time it is used`,
      );
    }
    const token = await this.tokenFor(row);
    const known = row.metadata.account ?? null;
    if (row.kind === "github_app") {
      // Minting was the test, and says itself what came of it. Whose it is, is only asked.
      const app = this.installation(manifest, row, await this.secret(row));
      const account = await installationAccount(app).catch(() => null);
      if (account && account !== known) await this.worked(row, account);
      return { account: account ?? known, scopes: row.scopes };
    }
    try {
      const signedIn = row.kind === "oauth2" ? "signed_in" : "pasted";
      const checked =
        row.kind === "mcp_oauth"
          ? await this.checkServer(manifest, row, token)
          : await this.check(manifest, token, signedIn, row.metadata.apiBase);
      await this.worked(row, checked.account);
      return { account: checked.account ?? known, scopes: checked.scopes };
    } catch (error) {
      await this.failed(row, error);
      if (error instanceof PerchError) throw error;
      throw toolFailure(error, { server: `${manifest.name}'s MCP server`, limitMs: TEST_MS });
    }
  }

  /** Asks a connection's own MCP server for its tools, which is what its token is for. */
  private async checkServer(
    manifest: Manifest,
    row: Connection,
    token: string,
  ): Promise<{ account: null; scopes: string[] }> {
    const url = mcpUrlOf(manifest, row.metadata.mcpUrl);
    if (!url) throw PerchError.validation(`${manifest.name} publishes no MCP server`);
    const typed = this.mcpOverride(manifest, row.metadata.mcpUrl) !== null;
    const client = await openUpstream({
      url,
      headers: mcpTokenHeaders(manifest, token),
      fetch: outboundFetch({
        policy: typed ? this.policy() : { allowPrivate: true },
        transport: this.deps.fetch,
        timeoutMs: TEST_MS,
      }),
    });
    try {
      await listUpstreamTools(client);
    } finally {
      void client.close().catch(() => undefined);
    }
    return { account: null, scopes: row.scopes };
  }

  /**
   * Who may use a connection, and for what (spec §3.5 "grants UI … on-behalf-of rule"; task 2.14).
   *
   * The rule this method exists for: a connection that belongs to a person is that person's. A bot
   * the whole workspace can talk to may not simply be handed it — whoever asked the bot would be
   * spending somebody else's access without either of them saying so. Such a bot may use it only
   * on that person's behalf (`obo`), and only when they are the one who invoked it; anything shared
   * that wants more runs on a workspace connection, which is what admins grant explicitly.
   *
   * Granting again changes what is named and keeps the rest: a limit somebody set is taken away by
   * saying so (`null`), never by somebody who did not know it was there.
   */
  async grant(input: {
    connection: Connection;
    subjectType: GrantSubject;
    subjectId: string;
    allowedTools?: string[] | null;
    /** Tools this subject may only use once a person has said yes (spec §3.5; task 3.6). */
    requiresPermission?: string[] | null;
    channels?: string[] | null;
    obo?: boolean;
    grantedBy: string;
    /** Whether the subject is anything but the connection's owner's own private bot. */
    shared: boolean;
    by: ActorContext;
  }): Promise<ConnectionGrant> {
    const personal = input.connection.ownerType === "user";
    if (input.channels && input.subjectType !== "bot") {
      throw PerchError.validation("only a bot's grant can be for some channels", {
        field: "channels",
      });
    }
    const { id } = input.connection;
    const before = await findGrant(this.deps.db, id, input.subjectType, input.subjectId);
    const kept = <T>(said: T | null | undefined, was: T | null | undefined) =>
      said === undefined ? (was ?? null) : said;
    // One from when the bot was its owner's alone is on their behalf now that others can ask it.
    const obo = input.obo ?? ((personal && input.shared) || (before?.obo ?? personal));
    if (personal && input.shared && !obo) {
      throw PerchError.forbidden(
        "this connection is one person's; a shared bot may use it only on their behalf",
        { rule: "obo" },
      );
    }
    if (!personal && obo && input.subjectType === "bot") {
      // A workspace connection has no one person to act for; obo would be a promise nobody keeps.
      throw PerchError.validation(
        "a workspace connection is used as itself, not on somebody's behalf",
      );
    }
    const row = await upsertGrant(this.deps.db, {
      connectionId: input.connection.id,
      subjectType: input.subjectType,
      subjectId: input.subjectId,
      allowedTools: kept(input.allowedTools, before?.allowedTools),
      requiresPermission: kept(input.requiresPermission, before?.requiresPermission),
      channels: kept(input.channels, before?.channels),
      obo,
      grantedBy: input.grantedBy,
    });
    await this.deps.bus.publish(
      "connection.grant_added",
      {
        workspaceId: input.connection.workspaceId,
        connectionId: input.connection.id,
        grantId: row.id,
        subjectType: input.subjectType,
        subjectId: input.subjectId,
        allowedTools: row.allowedTools ?? null,
        requiresPermission: row.requiresPermission ?? null,
        channels: row.channels ?? null,
        obo: row.obo,
      },
      { ...input.by, topics: topicsOf(input.connection) },
    );
    return row;
  }

  grants(connectionId: string): Promise<ConnectionGrant[]> {
    return listGrants(this.deps.db, connectionId);
  }

  async revoke(connection: Connection, grantId: string, by: ActorContext): Promise<boolean> {
    const gone = await deleteGrant(this.deps.db, connection.id, grantId);
    if (gone) {
      await this.deps.bus.publish(
        "connection.grant_removed",
        {
          workspaceId: connection.workspaceId,
          connectionId: connection.id,
          grantId,
        },
        { ...by, topics: topicsOf(connection) },
      );
    }
    return gone;
  }

  /**
   * Whether this subject may use this connection right now (task 2.14). Somebody's own connection is
   * good for that person's turn: a bot invoked by anybody else is refused, which is the rule §3.5
   * asks for, checked where it is used rather than only where it is given. The one exception is their
   * own private bot when nobody invoked it (its schedule), if that is what they granted; a bot that
   * has been shared since is not that any more, whatever the grant says.
   */
  async mayUse(input: {
    connection: Connection;
    subjectType: GrantSubject;
    subjectId: string;
    /**
     * Who set this off: the person whose turn it is, or `null` when nobody's — an external bot
     * with a token of its own is a program, not somebody's turn, and an `obo` grant is exactly
     * the grant that needs a somebody (task 3.3).
     */
    invokedBy: string | null;
    /**
     * The channel this is happening in, or `null` when it is happening in none — a call over the
     * Bot API names no channel, so a grant that is only for some of them does not cover it.
     */
    channel: { id: string; name: string | null } | null;
  }): Promise<
    | { ok: true; allowedTools: string[] | null; requiresPermission: string[] | null }
    | { ok: false; reason: string }
  > {
    const granted = await findGrant(
      this.deps.db,
      input.connection.id,
      input.subjectType,
      input.subjectId,
    );
    if (!granted) return { ok: false, reason: "this connection has not been granted to it" };
    if (input.connection.ownerType === "user" && !(await this.isTheirs(granted, input))) {
      return {
        ok: false,
        reason: "this connection is one person's, and they are not the one asking",
      };
    }
    if (granted.channels && !(input.channel && namesChannel(granted.channels, input.channel))) {
      return { ok: false, reason: "this connection is granted to it in other channels only" };
    }
    return {
      ok: true,
      allowedTools: granted.allowedTools ?? null,
      requiresPermission: granted.requiresPermission ?? null,
    };
  }

  /** Whether the use of somebody's own connection is their own. */
  private async isTheirs(
    granted: ConnectionGrant,
    use: { connection: Connection; subjectId: string; invokedBy: string | null },
  ): Promise<boolean> {
    const { ownerId } = use.connection;
    if (use.invokedBy !== null || granted.obo) return use.invokedBy === ownerId;
    const bot = granted.subjectType === "bot" ? await getBot(this.deps.db, use.subjectId) : null;
    return bot?.visibility === "private" && bot.ownerId === ownerId;
  }

  /**
   * Disconnects: the tokens are handed back to the provider first (spec §3.5 "revoke on
   * disconnect"; ADR-0173), then forgotten here. Handing back is best effort — a provider that is
   * down, or names nowhere to revoke at, is logged — and the connection goes either way.
   */
  async remove(row: Connection, by: ActorContext): Promise<void> {
    await this.handBack(row);
    await this.drop(row, by);
  }

  private async drop(row: Connection, by: ActorContext): Promise<void> {
    await deleteConnection(this.deps.db, row.id);
    await this.deps.bus.publish(
      "connection.revoked",
      { workspaceId: row.workspaceId, connectionId: row.id, provider: row.provider },
      { ...by, topics: topicsOf(row) },
    );
  }

  private async handBack(row: Connection): Promise<void> {
    await this.revokeUpstream(row).catch((error: unknown) => {
      this.deps.log.warn(
        { err: error, connectionId: row.id, provider: row.provider },
        "a connection's tokens could not be revoked at the provider",
      );
    });
  }

  /**
   * The provider's side of a disconnect. An MCP-lane connection revokes at the RFC 7009 endpoint
   * its authorization server named (discovered again for a connection made before it was kept); a
   * GitHub OAuth-app connection deletes its grant through GitHub's API, as the registered app, or
   * only its token while another connection is on the same grant.
   * Other OAuth providers' manifests name no revocation endpoint, so there is nothing to call.
   */
  private async revokeUpstream(row: Connection): Promise<void> {
    if (row.kind !== "oauth2" && row.kind !== "mcp_oauth") return;
    const manifest = this.manifests.get(row.provider);
    if (!manifest) return;
    const pair = await this.pairOf(row);
    if (row.kind === "mcp_oauth") {
      const clientId = row.metadata.clientId;
      if (!clientId) return;
      const override = this.mcpOverride(manifest, row.metadata.mcpUrl);
      const fetcher = override ? this.guarded() : this.direct();
      let endpoint = row.metadata.revocationEndpoint;
      if (!endpoint && row.metadata.issuer) {
        endpoint = (await authorizationServer(row.metadata.issuer, fetcher))?.revocation_endpoint;
      }
      if (!endpoint) return;
      const client = await this.clientFor(manifest, row, pair);
      await revokeToken({
        endpoint,
        // Revoking the refresh token ends the whole grant, access token included (RFC 7009 §2.1).
        token: pair.refresh ?? pair.access,
        tokenTypeHint: pair.refresh ? "refresh_token" : "access_token",
        clientId,
        clientSecret: client?.clientSecret ?? null,
        fetcher,
      });
      return;
    }
    if (manifest.id !== "github") return;
    const registered = await findOauthClient(this.deps.db, row.workspaceId, row.provider);
    if (!registered) return;
    const secret = await this.registeredSecret(row.workspaceId, row.provider, registered.clientId);
    if (!secret) return;
    await deleteGitHubGrant({
      apiBase: apiBaseOf(manifest, row.metadata.apiBase),
      clientId: registered.clientId,
      clientSecret: secret,
      accessToken: pair.access,
      what: (await hasSiblingSignIn(this.deps.db, row)) ? "token" : "grant",
      fetcher: this.restFetch(manifest, row.metadata.apiBase),
    });
  }

  private policy(): OutboundPolicy {
    return this.deps.outbound ?? PUBLIC_ONLY;
  }

  /**
   * The fetch for an endpoint the manifest names. That is the operator's say-so, so there are no
   * address checks (ADR-0173) — but the same deadline, redirect handling and size cap, so a
   * provider that hangs cannot hold a request, or a disconnect, open.
   */
  private direct(): FetchLike {
    return outboundFetch({ policy: { allowPrivate: true }, transport: this.deps.fetch });
  }

  /** The fetch for anything a member supplied, or that was found from it (ADR-0173). */
  private guarded(): FetchLike {
    return outboundFetch({ policy: this.policy(), transport: this.deps.fetch });
  }

  /**
   * What the MCP gateway's calls on this connection are made with, when a member typed where its
   * server is: checked on every call, since a name can move after it was checked (ADR-0173).
   */
  mcpFetch(row: Connection, timeoutMs: number): FetchLike | undefined {
    if (!this.mcpOverride(this.manifest(row.provider), row.metadata.mcpUrl)) return undefined;
    return outboundFetch({
      policy: this.policy(),
      transport: this.deps.fetch,
      ...OUTBOUND_WORK,
      timeoutMs,
    });
  }

  /**
   * What each connection's MCP server is called, by the connection's id. No two that one caller can
   * have have the same name, and a name stays with its connection for as long as that is there: the
   * first to a provider goes by the provider's id, and one after it by its account's name as well.
   */
  async serverNames(workspaceId: string): Promise<Map<string, string>> {
    const rows = await allConnections(this.deps.db, workspaceId);
    const names = new Map<string, string>();
    for (const { id, metadata } of rows)
      if (metadata.serverName) names.set(id, metadata.serverName);
    for (const row of rows) {
      if (names.has(row.id)) continue;
      // A workspace's connection is everybody's; two people's own never meet.
      const taken = new Set(
        rows
          .filter(
            (other) =>
              other.ownerType === "workspace" ||
              row.ownerType === "workspace" ||
              other.ownerId === row.ownerId,
          )
          .map((other) => names.get(other.id)),
      );
      const account = slug(row.metadata.account ?? "");
      const named = account ? `${row.provider}-${account}` : row.provider;
      let name = taken.has(row.provider) ? named : row.provider;
      for (let n = 2; taken.has(name); n += 1) name = `${named}-${n}`;
      names.set(row.id, name);
      await nameConnectionServer(this.deps.db, row.id, name);
    }
    return names;
  }

  /** A member's `api_base`, when it is not simply the manifest's own; null otherwise. */
  private apiOverride(manifest: Manifest, apiBase: string | null | undefined): string | null {
    const value = apiBase?.trim();
    return value && !sameUrl(value, manifest.api_base) ? value : null;
  }

  /** A member's `mcp_url`, when it is not simply the manifest's own; null otherwise. */
  private mcpOverride(manifest: Manifest, mcpUrl: string | null | undefined): string | null {
    const value = mcpUrl?.trim();
    return value && !sameUrl(value, manifest.mcp_url) ? value : null;
  }

  /** How the REST API behind this connection is called: checked when a member chose where it is. */
  private restFetch(manifest: Manifest, apiBase: string | null | undefined): FetchLike {
    return this.apiOverride(manifest, apiBase) ? this.guarded() : this.direct();
  }

  /** The URLs a member typed, checked before anything is called or kept (ADR-0173). */
  private async checkOverrides(
    manifest: Manifest,
    input: { apiBase?: string | undefined; mcpUrl?: string | undefined },
  ): Promise<void> {
    const api = this.apiOverride(manifest, input.apiBase);
    if (api) await requireReachable(api, "api_base", { policy: this.policy() });
    const mcp = this.mcpOverride(manifest, input.mcpUrl);
    if (mcp) await requireReachable(mcp, "mcp_url", { policy: this.policy() });
  }

  /** An OAuth connection's stored pair, read through its schema. */
  private async pairOf(row: Connection): Promise<TokenPair> {
    const secret = await this.secret(row);
    let raw: unknown = null;
    try {
      raw = JSON.parse(secret);
    } catch {
      raw = null;
    }
    const parsed = tokenPairSchema.safeParse(raw);
    if (!parsed.success) {
      throw new PerchError("upstream_failed", "this connection could not be read", undefined, 502);
    }
    return parsed.data;
  }

  /**
   * The manifest's test call, when it has one. The token goes out in one header and appears nowhere
   * else. What it throws says whether that was a refusal (`isRefusal`).
   */
  private async check(
    manifest: Manifest,
    token: string,
    how: "pasted" | "signed_in",
    apiBase?: string | null,
  ): Promise<{ account: string | null; scopes: string[] }> {
    if (manifest.test_path === undefined) return { account: null, scopes: [] };
    const base = apiBaseOf(manifest, apiBase);
    const call = this.restFetch(manifest, apiBase);
    const no = (reason: "refused" | "unreachable", said: string) =>
      PerchError.upstream(said, { reason });
    let response: Response;
    try {
      response = await call(`${base}${manifest.test_path}`, {
        headers: {
          accept: "application/json",
          "user-agent": "perch",
          // Which header, and behind which word, is the manifest's to say (task 3.11, task 3.25).
          ...tokenHeaders(manifest, token, how),
        },
        signal: AbortSignal.timeout(TEST_MS),
      });
    } catch (error) {
      const why = errorText(error);
      throw no("unreachable", `could not reach ${base}: ${why}`);
    }
    if (!response.ok) {
      // Cloudflare says a token is wrong with a 400. An address with nothing at it is no answer.
      const refused = [400, 401, 403].includes(refusalStatus(response));
      throw no(
        refused ? "refused" : "unreachable",
        `${base} answered ${response.status} ${response.statusText}`.trim(),
      );
    }
    const body = (await response.json().catch(() => null)) as Record<string, unknown> | null;
    if (manifest.ok_field && body?.[manifest.ok_field] !== true) {
      const said = typeof body?.error === "string" ? body.error : "";
      const why = /^[a-z_]{3,64}$/.test(said) ? `no: ${said}` : "something other than yes";
      const unwell = body === null || UNWELL.test(said);
      throw no(unwell ? "unreachable" : "refused", `${base} answered ${why}`);
    }
    const account = accountFrom(manifest, body);
    // GitHub reports a token's scopes in a header; providers that do not simply have none to show.
    const scopes = (response.headers.get("x-oauth-scopes") ?? "")
      .split(",")
      .map((scope) => scope.trim())
      .filter(Boolean);
    return { account, scopes };
  }

  private async store(input: {
    workspaceId: string;
    userId: string;
    provider: string;
    kind: ConnectionKind;
    ownerType: ConnectionOwner;
    secret: string;
    scopes: string[];
    expiresAt: Date | null;
    metadata: ConnectionMetadata;
    by: ActorContext;
  }): Promise<Connection> {
    const row = await insertConnection(this.deps.db, {
      workspaceId: input.workspaceId,
      ownerType: input.ownerType,
      ownerId: input.userId,
      provider: input.provider,
      kind: input.kind,
      ciphertext: await this.deps.vault.encrypt(input.secret, AAD(input.workspaceId)),
      scopes: input.scopes,
      expiresAt: input.expiresAt,
      metadata: input.metadata,
    });
    await this.deps.bus.publish(
      "connection.created",
      { workspaceId: row.workspaceId, connectionId: row.id, provider: row.provider },
      { ...input.by, topics: topicsOf(row) },
    );
    return row;
  }

  private async secret(row: Connection): Promise<string> {
    try {
      return await this.deps.vault.decryptString(row.ciphertext, AAD(row.workspaceId));
    } catch (error) {
      this.deps.log.error(
        { err: error, connectionId: row.id },
        "a connection could not be decrypted",
      );
      throw new PerchError("upstream_failed", "this connection could not be read", undefined, 502);
    }
  }

  /** A provider's refusal, without ever repeating the request that carried the secret. */
  private upstream(error: unknown, manifest: Manifest): PerchError {
    if (error instanceof GitHubAppError) {
      return new PerchError("upstream_failed", error.message, undefined, 502);
    }
    return new PerchError(
      "upstream_failed",
      `${manifest.name} refused: ${errorText(error)}`,
      undefined,
      502,
    );
  }
}

/**
 * A pending authorization (spec §3.5 PKCE): the state and verifier a callback is checked against.
 * In memory with a short life, like presence and rate limits (§3.1) — an authorization that
 * outlives an api restart is an authorization nobody is waiting on any more.
 */
export type Pending = {
  workspaceId: string;
  userId: string;
  provider: string;
  codeVerifier: string;
  ownerType: ConnectionOwner;
  expiresAt: number;
  /** The MCP lane (task 2.14): the endpoints discovery found, and the client it came by. */
  mcp?: {
    lane: RegistrationLane;
    clientId: string;
    clientSecret?: string | undefined;
    issuer: string;
    tokenEndpoint: string;
    resource: string;
    /** RFC 7009's endpoint, when the authorization server names one. */
    revocationEndpoint?: string | undefined;
    /** The MCP server the member typed, when it is not the manifest's own (ADR-0173). */
    override?: string | undefined;
  };
};

/** An account's name as part of a server's: letters, digits and dashes, and not much of it. */
function slug(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .slice(0, 20)
    .replace(/^-+|-+$/g, "");
}

/**
 * What RFC 7591 is sent: the same description the metadata document publishes, without the
 * `client_id` it declares — that one is ours to claim only in the CIMD lane.
 */
function registrationFor(metadata: Record<string, unknown>): Record<string, unknown> {
  const { client_id: _declared, ...rest } = metadata;
  return rest;
}

/** How long someone has to finish at the provider before the state is forgotten. */
export const PENDING_MS = 10 * 60_000;

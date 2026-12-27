import type { BotEvents } from "@perch/bots";
import type { Bus } from "@perch/bus";
import type { ApiTokenScopes, DbHandle, Runner, RunnerToken, User } from "@perch/db";
import type { EngineRegistry } from "@perch/engines";
import type { Queue } from "@perch/jobs";
import type { Vault } from "@perch/vault";
import type { Logger } from "pino";
import type { Auth } from "./auth/auth.ts";
import type { Credential, CredentialWatch } from "./auth/credential.ts";
import type { Env } from "./env.ts";
import type { Flags } from "./flags.ts";
import type { RunnerRegistry } from "./runners/registry.ts";
import type { AgentsService } from "./services/agents.ts";
import type { AuditService } from "./services/audit.ts";
import type { BackgroundService } from "./services/background.ts";
import type { BackupsService } from "./services/backups.ts";
import type { BotApiService, BotCaller } from "./services/bot-api.ts";
import type { BotsService } from "./services/bots.ts";
import type { BrainsService } from "./services/brains.ts";
import type { BudgetsService } from "./services/budgets.ts";
import type { ConnectionsService } from "./services/connections.ts";
import type { DbBrowser } from "./services/db-browser.ts";
import type { DeployService } from "./services/deploys.ts";
import type { LocalMcpService } from "./services/local-mcp.ts";
import type { McpGateway } from "./services/mcp.ts";
import type { McpListeners } from "./services/mcp-listeners.ts";
import type { MergeQueueService } from "./services/merge-queue.ts";
import type { ModelGatewayService } from "./services/model-gateway.ts";
import type { NestService } from "./services/nest.ts";
import type { OutboundWebhooksService } from "./services/outbound-webhooks.ts";
import type { PerchMcpService } from "./services/perch-mcp.ts";
import type { PlanningService } from "./services/planning.ts";
import type { PolicyService } from "./services/policy.ts";
import type { PreflightService } from "./services/preflight.ts";
import type { PreviewService } from "./services/previews.ts";
import type { PullRequestsService } from "./services/pull-requests.ts";
import type { RaceService } from "./services/races.ts";
import type { RepoIndexService } from "./services/repo-index.ts";
import type { SessionService } from "./services/sessions.ts";
import type { LeaversShells } from "./services/shells.ts";
import type { SpecBotsService } from "./services/spec-bots.ts";
import type { TestingLoopService } from "./services/testing-loop.ts";
import type { VirtualKeysService } from "./services/virtual-keys.ts";
import type { WebhooksService } from "./services/webhooks.ts";
import type { WorkService } from "./services/work.ts";

/** What every handler can reach through the Hono context. */
export type AppVariables = {
  requestId: string;
  log: Logger;
  workspaceId?: string;
  userId?: string;
  user?: User;
  authKind?: "session" | "token";
  /** Which session or api token that was: what a socket has to outlive its request with (ADR-0199). */
  credential?: Credential;
  tokenScopes?: ApiTokenScopes;
  /** The workspace an api token was bound to when it was made (ADR-0162); unset for a wide one. */
  tokenWorkspaceId?: string;
  /** The runner a connect token resolved to (the /api/runner upgrade only). */
  runner?: Runner;
  /** That token itself: a runner that uses it is one to renew it for (ADR-0205). */
  runnerToken?: RunnerToken;
  /** The bot a `pbot_…` token resolved to (the Bot API only). */
  botCaller?: BotCaller;
};

export type AppEnv = { Variables: AppVariables };

/** The wiring the app is built with (spec §9.1: services are pure functions over Db and Bus). */
export type Deps = {
  env: Env;
  db: DbHandle;
  bus: Bus;
  /** Where Bot API events are handed over (spec §7.3; task 2.5): not the bus, which is §7.7's own catalog. */
  botEvents: BotEvents;
  vault: Vault;
  queue: Queue;
  auth: Auth;
  /** Closes a socket when the session or api token that opened it ends (ADR-0199). */
  credentials: CredentialWatch;
  runners: RunnerRegistry;
  /** Ends the shells of whoever leaves a workspace, on a runner that was away too (ADR-0199). */
  shells: LeaversShells;
  /** The engines sessions can open on (task 1.8). */
  engines: EngineRegistry;
  sessions: SessionService;
  /** Credentials, model profiles, and the catalog behind them (task 1.15). */
  brains: BrainsService;
  /** The native bot runtime: triggers, tools, runs and their ledger (task 2.6). */
  bots: BotsService;
  /** Perch's own MCP server: the chat, search, sessions and connections as tools (task 3.12). */
  perchMcp: PerchMcpService;
  /** Work items and the board, moved by the sessions doing them (task 3.13). */
  work: WorkService;
  /** The `/v1` gateway and the keys it is reached with (task 4.1). */
  modelGateway: ModelGatewayService;
  virtualKeys: VirtualKeysService;
  /** The ceilings, and the ledger they are counted from (task 4.2). */
  budgets: BudgetsService;
  /** The instance's backups: taken on a schedule, restored into an empty Perch (task 4.4). */
  backups: BackupsService;
  /** Reading the audit log, exporting it, and how long it is kept (task 4.5). */
  audit: AuditService;
  /** Cycles, modules, saved views and relations (task 3.26). */
  planning: PlanningService;
  /** Branches landing one at a time, behind the project's own checks (task 3.15). */
  mergeQueue: MergeQueueService;
  /** The same task on several engines at once, and the choice between them (task 3.16). */
  races: RaceService;
  /** Sessions that run to a finish line and report as one card (task 3.17). */
  background: BackgroundService;
  /** The project's tests after a round, and a failure fed back as a turn (task 3.18). */
  testingLoop: TestingLoopService;
  /** What every session and bot is doing right now, and the Stop beside it (task 3.19). */
  agents: AgentsService;
  /** The connection's pull requests, their reviews, and the agent that answers one (task 3.20). */
  pullRequests: PullRequestsService;
  /** The project's own checks and a look at each route, before a push (task 3.21). */
  preflight: PreflightService;
  /** The Nest roster, installed into a workspace (spec §5.3; task 3.9). */
  nest: NestService;
  /** What may happen here: `.perch/policy.yaml`, merged and enforced (task 2.11). */
  policy: PolicyService;
  connections: ConnectionsService;
  mcp: McpGateway;
  /** The clients that hold a stream open at the MCP gateway, to be told of changes (ADR-0219). */
  mcpListeners: McpListeners;
  /** The MCP servers a runner hosts itself (task 3.24). */
  localMcp: LocalMcpService;
  previews: PreviewService;
  /** The Deploy button: a provider builds the project, and the card in a thread says so (2.15). */
  deploys: DeployService;
  /** The database panel, read-only by default (task 2.15). */
  dbBrowser: DbBrowser;
  /** What Perch knows about a repository: the index behind @codebase (task 2.17). */
  repoIndex: RepoIndexService;
  /** Bots that live in a project's repository (spec §5.3; task 3.1). */
  specBots: SpecBotsService;
  /** What a provider posts when something happens (spec §3.5; task 3.4). */
  webhooks: WebhooksService;
  /** Where a workspace's events are posted (spec §7.1; ADR-0221). */
  outboundWebhooks: OutboundWebhooksService;
  /** The Bot API seam (spec §7.3; task 2.19): what an external bot may do, and what it is told. */
  botApi: BotApiService;
  /** Feature flags (spec §9.1), default off. */
  flags: Flags;
  log: Logger;
  version: VersionInfo;
};

export type VersionInfo = {
  version: string;
  commit: string | undefined;
  apiVersion: string;
  runtime: string;
  mode: "laptop" | "team";
};

/** The current REST contract version, sent and accepted in the Perch-Version header (spec §7.1). */
export const API_VERSION = "2026-09-01";
export const SUPPORTED_API_VERSIONS: readonly string[] = [API_VERSION];

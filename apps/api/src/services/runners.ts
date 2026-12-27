/**
 * Runners and their connect tokens (spec §3.2, §7.6, ADR-0066). A connect token (`prt_…`) is minted
 * for one runner row, shown once, stored as a sha256 hash, and presented as a bearer on the
 * /api/runner upgrade; the supervisor mints them for hosted runners (task 1.2) and
 * `perch runner connect` for local ones (task 1.3).
 */
import type { Db, Runner, RunnerCapabilities, RunnerToken } from "@perch/db";
import {
  type ApiToRunnerMethod,
  JSON_RPC_ERRORS,
  type RunnerCallOptions,
  type RunnerCallParams,
  type RunnerLink,
} from "@perch/events";
import { PerchError } from "../errors.ts";
import { forgetRemovals } from "../repos/removals.ts";
import {
  deleteRunner,
  extendRunnerToken,
  findRunnerById,
  findRunnerTokenByHash,
  insertRunner,
  insertRunnerToken,
  listRunnersVisibleTo,
  revokeRunnerToken as revokeRow,
  tokenEndsOf,
} from "../repos/runners.ts";
import { forgetShells } from "../repos/shells.ts";
import { findMembership } from "../repos/workspaces.ts";
import { startStateOf } from "../runners/hosted.ts";
import type { RunnerRegistry } from "../runners/registry.ts";
import { hashToken } from "./tokens.ts";

export const RUNNER_TOKEN_PREFIX = "prt_";
/** Connect tokens last a month from the last time their machine was connected (ADR-0205). */
export const RUNNER_TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000;
/** How often the token of a machine that stays connected is renewed. */
export const RUNNER_TOKEN_RENEW_MS = 24 * 60 * 60 * 1000;

export function createRunner(
  db: Db,
  input: {
    workspaceId: string | null;
    kind: Runner["kind"];
    name: string;
    ownerUserId?: string | null;
    capabilities?: RunnerCapabilities;
  },
): Promise<Runner> {
  return insertRunner(db, input);
}

export function getRunner(db: Db, id: string): Promise<Runner | null> {
  return findRunnerById(db, id);
}

export type MintedRunnerToken = { token: string; row: RunnerToken };

/** Mints a connect token for a runner; the plaintext is returned exactly once. */
export async function mintRunnerToken(
  db: Db,
  runnerId: string,
  options: { ttlMs?: number } = {},
): Promise<MintedRunnerToken> {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  const token = `${RUNNER_TOKEN_PREFIX}${Buffer.from(bytes).toString("base64url")}`;
  const row = await insertRunnerToken(db, {
    runnerId,
    tokenHash: hashToken(token),
    expiresAt: new Date(Date.now() + (options.ttlMs ?? RUNNER_TOKEN_TTL_MS)),
  });
  return { token, row };
}

export function revokeRunnerToken(db: Db, runnerId: string, id: string): Promise<boolean> {
  return revokeRow(db, runnerId, id);
}

/**
 * Whether a machine may serve its workspace: it still has its row, and whoever's it is, is still a
 * member (ADR-0199). A hosted runner is the workspace's own and nobody's in particular.
 */
export async function mayServe(db: Db, runner: Runner | null): Promise<boolean> {
  if (!runner) return false;
  if (!runner.workspaceId || !runner.ownerUserId) return true;
  return (await findMembership(db, runner.workspaceId, runner.ownerUserId)) !== null;
}

/**
 * When a connect token ends: on its own date, or a month after its machine was last connected where that
 * is later, as it is for one that was connected for weeks before any api renewed it (ADR-0205).
 */
function tokenEnd(expiresAt: Date, lastSeenAt: Date | null): Date {
  const month = (lastSeenAt?.getTime() ?? 0) + RUNNER_TOKEN_TTL_MS;
  return new Date(Math.max(expiresAt.getTime(), month));
}

/**
 * What a connect token opens: the runner it belongs to and the token itself, or why nothing. Only a
 * token that has run out is told apart from one that was never any good: whoever has it had the
 * machine, and has to know what to do about it.
 */
export async function runnerCredential(
  db: Db,
  token: string,
  now: Date = new Date(),
): Promise<{ runner: Runner; token: RunnerToken } | "invalid" | "expired"> {
  if (!token.startsWith(RUNNER_TOKEN_PREFIX)) return "invalid";
  const found = await findRunnerTokenByHash(db, hashToken(token));
  if (!found || found.token.revokedAt) return "invalid";
  if (!(await mayServe(db, found.runner))) return "invalid";
  const ends = tokenEnd(found.token.expiresAt, found.runner.lastSeenAt);
  return ends.getTime() <= now.getTime() ? "expired" : found;
}

/**
 * The runner a connect token belongs to; null for an unknown, revoked, or expired token, and for a
 * machine whose owner has left the workspace.
 */
export async function authenticateRunnerToken(
  db: Db,
  token: string,
  now: Date = new Date(),
): Promise<Runner | null> {
  const found = await runnerCredential(db, token, now);
  return typeof found === "string" ? null : found.runner;
}

/** A machine that is in use keeps its token: a month more, from now. */
export function renewRunnerToken(db: Db, tokenId: string): Promise<void> {
  return extendRunnerToken(db, tokenId, new Date(Date.now() + RUNNER_TOKEN_TTL_MS));
}

export { requestRunner } from "../supervisor/queue.ts";

/** A runner as the Environments page sees it: the row plus what the registry knows right now. */
export type RunnerView = {
  id: string;
  workspaceId: string | null;
  kind: Runner["kind"];
  name: string;
  status: string;
  ownerUserId: string | null;
  capabilities: RunnerCapabilities;
  lastSeenAt: Date | null;
  /** When a machine of somebody's own can no longer connect, unless it does before (ADR-0205). */
  tokenExpiresAt: Date | null;
  createdAt: Date;
  connected: boolean;
  load: { cpu?: number; memoryMb?: number };
  sessions: number;
  ports: { port: number; pid?: number }[];
};

/** A runner's JSON-RPC refusal as the §7.8 error it means to the caller. */
export function runnerError(error: unknown): PerchError {
  const code = (error as { code?: unknown } | null)?.code;
  const message = error instanceof Error ? error.message : String(error);
  switch (code) {
    case JSON_RPC_ERRORS.policyViolation:
      return new PerchError("policy_violation", message);
    case JSON_RPC_ERRORS.forbidden:
    case JSON_RPC_ERRORS.unauthorized:
      return PerchError.forbidden(message);
    case JSON_RPC_ERRORS.conflict:
      // Not the only 409 a file route answers: the reason is how the editor knows to ask (ADR-0207).
      return PerchError.conflict(message, { reason: "file_changed" });
    case JSON_RPC_ERRORS.tooLarge:
      return new PerchError("upstream_failed", message, { reason: "too_large" });
    case JSON_RPC_ERRORS.methodNotFound:
      return new PerchError("upstream_failed", message, { reason: "method_not_found" });
    case JSON_RPC_ERRORS.invalidParams:
      return PerchError.validation(message);
    default:
      return new PerchError("upstream_failed", message);
  }
}

/** Room for the runner to finish and answer once the work's own budget has run out. */
const CALL_GRACE_MS = 30_000;
/**
 * Methods whose work is long and whose params carry no budget of their own (ADR-0163): a project's
 * setup is a clone and a postCreateCommand, each given ten minutes on the runner. A push has ten
 * minutes there too, a commit or a landing runs the project's own hooks, and a new worktree or a
 * snapshot, a diff's included, reads every file of a repository of any size.
 */
const LONG_CALLS: Partial<Record<ApiToRunnerMethod, number>> = {
  "project.setup": 2 * 600_000 + CALL_GRACE_MS,
  "git.push": 600_000 + CALL_GRACE_MS,
  "git.commit": 600_000 + CALL_GRACE_MS,
  "git.commit_branch": 600_000 + CALL_GRACE_MS,
  "git.diff": 120_000 + CALL_GRACE_MS,
  "git.merge": 600_000 + CALL_GRACE_MS,
  "worktree.create": 600_000 + CALL_GRACE_MS,
  "worktree.status": 600_000 + CALL_GRACE_MS,
  "worktree.commit": 600_000 + CALL_GRACE_MS,
  "worktree.remove": 600_000 + CALL_GRACE_MS,
  "session.checkpoint": 120_000 + CALL_GRACE_MS,
  "session.restore": 120_000 + CALL_GRACE_MS,
};

/**
 * How long to wait for this call: the work's own budget plus room to answer when the params carry
 * one (`exec`, the checks a queue or a race runs), a method's known length otherwise, else the
 * link's default. The link's 30 s default was aborting clones and check runs on every
 * socket-connected runner while the runner kept working.
 */
export function callBudget<M extends ApiToRunnerMethod>(
  method: M,
  params: RunnerCallParams<M>,
): number | undefined {
  const own = (params as { timeout?: unknown }).timeout;
  if (typeof own === "number" && Number.isFinite(own)) return own + CALL_GRACE_MS;
  return LONG_CALLS[method];
}

/** Calls a runner and turns its refusals into PerchErrors (task 1.5), waiting as long as the work. */
export async function runnerCall<M extends ApiToRunnerMethod>(
  link: RunnerLink,
  method: M,
  params: RunnerCallParams<M>,
  options: RunnerCallOptions = {},
): Promise<unknown> {
  const timeoutMs = options.timeoutMs ?? callBudget(method, params);
  try {
    return await link.call(method, params, timeoutMs === undefined ? {} : { timeoutMs });
  } catch (error) {
    throw runnerError(error);
  }
}

export async function listRunnersForWorkspace(
  db: Db,
  registry: RunnerRegistry,
  workspaceId: string,
): Promise<RunnerView[]> {
  const rows = await listRunnersVisibleTo(db, workspaceId);
  const tokens = await tokenEndsOf(
    db,
    rows.filter((row) => row.kind !== "hosted").map((row) => row.id),
  );
  const { hosted } = registry;
  /** A hosted runner nobody is connected to may be on its way; anybody else's machine is just away. */
  const away = (row: Runner): string => {
    if (!hosted?.isCurrent(row)) return "offline";
    return startStateOf(row) ?? (hosted.isAwaited(workspaceId) ? "starting" : "offline");
  };
  return rows.map((row) => {
    const live = registry.get(row.id);
    const ends = tokens.get(row.id);
    return {
      id: row.id,
      workspaceId: row.workspaceId,
      kind: row.kind,
      name: row.name,
      status: live ? "online" : away(row),
      ownerUserId: row.ownerUserId,
      capabilities: row.capabilities,
      lastSeenAt: row.lastSeenAt,
      tokenExpiresAt: ends ? tokenEnd(ends, row.lastSeenAt) : null,
      createdAt: row.createdAt,
      connected: live !== undefined,
      load: live?.load ?? {},
      sessions: live?.sessions.length ?? 0,
      ports: (live?.ports ?? []).map(({ port, pid }) => ({
        port,
        ...(pid === undefined ? {} : { pid }),
      })),
    };
  });
}

/** A member's own machine: a local (or remote) runner row and its connect token, shown once. */
export async function connectOwnRunner(
  db: Db,
  input: { workspaceId: string; ownerUserId: string; name: string; kind?: "local" | "remote" },
): Promise<{ runner: Runner; token: string }> {
  const runner = await insertRunner(db, {
    workspaceId: input.workspaceId,
    kind: input.kind ?? "local",
    name: input.name,
    ownerUserId: input.ownerUserId,
  });
  const { token } = await mintRunnerToken(db, runner.id);
  return { runner, token };
}

/** The command a person runs on their machine (docs/runners.md). */
export function connectCommand(publicUrl: string, token: string, name: string): string {
  return `perch runner connect ${publicUrl} --token ${token} --name ${JSON.stringify(name)}`;
}

/** Removes a runner: its tokens go with it (cascade) and a connected one is disconnected. */
export async function removeRunner(
  db: Db,
  registry: RunnerRegistry,
  runnerId: string,
): Promise<boolean> {
  await registry.detach(runnerId);
  await forgetShells(db, runnerId);
  await forgetRemovals(db, runnerId);
  return deleteRunner(db, runnerId);
}

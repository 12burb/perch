/**
 * Opening a pull request through a connection (task 1.16 acceptance: "clone via GitHub connection
 * → PR opened"; spec §5.5 "Open PR from diff card").
 *
 * Two steps, both on the connection's token and neither storing it: the branch is pushed through
 * the runner, then the provider is asked to open the PR. The token is minted for this one round
 * and never reaches the runner's disk, a transcript, or a log line (AGENTS.md §1.6).
 */
import { apiBaseOf, type FetchLike } from "@perch/connect";
import type { CodingSession, Db, Project } from "@perch/db";
import { gitBranchResultSchema, gitPushResultSchema, type RunnerLink } from "@perch/events";
import type { Logger } from "pino";
import type { ActorContext } from "../auth/authorize.ts";
import { PerchError } from "../errors.ts";
import { sessionsInWorktree, updateSession } from "../repos/sessions.ts";
import { findUserById } from "../repos/users.ts";
import type { RunnerRegistry } from "../runners/registry.ts";
import type { ConnectionsService, GitCredential } from "./connections.ts";
import type { PolicyOverride, PolicyService } from "./policy.ts";
import type { PreflightResult, PreflightService } from "./preflight.ts";
import { getProject, projectRunnerLink } from "./projects.ts";
import { runnerCall } from "./runners.ts";
import type { SessionService } from "./sessions.ts";
import type { ShipInput, Shipped } from "./ship.ts";

export type OpenPullRequestInput = {
  project: Project;
  link: RunnerLink;
  userId: string;
  by: ActorContext;
  connectionId: string;
  title: string;
  body?: string;
  /** The branch to open from; the project's current branch when it is not said. */
  head?: string;
  /** What to merge into; the project's default branch when it is not said. */
  base?: string;
};

export type PullRequest = { number: number; url: string; branch: string };

/** owner/repo out of any URL git would clone: https, ssh, or scp-like. */
export function repoSlug(repoUrl: string): { owner: string; repo: string } | null {
  const trimmed = repoUrl.trim().replace(/\.git$/, "");
  const scp = /^[A-Za-z0-9._-]+@[A-Za-z0-9.-]+:(?<path>[^\s]+)$/.exec(trimmed);
  const path = scp?.groups?.path ?? safePath(trimmed);
  if (!path) return null;
  const parts = path.split("/").filter(Boolean);
  const repo = parts.pop();
  const owner = parts.pop();
  return owner && repo ? { owner, repo } : null;
}

/** What git is given for one push: a connection's token, the deploy key, or nothing of Perch's. */
export type PushCredential = GitCredential | { privateKey: string } | null;

/**
 * What a push may go out on, in the order it is tried. A connection the member may use, minted for
 * this one push (ADR-0070): it is asked whether the project's repository is on a host it is for, and
 * `gitCredential` answers 422 when it is not (ADR-0200). For a project known by its ssh address the
 * workspace's deploy key, because a token does not go over ssh. And when nobody named a connection,
 * whatever git has where it runs. With `signIn`, a runner that is not given the token pushes with
 * its owner's own git sign-in instead of not at all.
 */
export async function pushCredentials(
  deps: { connections: Pick<ConnectionsService, PushesWith> },
  input: {
    project: Project;
    link: RunnerLink;
    userId: string;
    connectionId?: string | undefined;
    signIn?: boolean;
  },
): Promise<PushCredential[]> {
  const { connections } = deps;
  const { project, link } = input;
  const out: PushCredential[] = [];
  if (input.connectionId) {
    const connection = await connections.connectionFor(
      project.workspaceId,
      input.userId,
      input.connectionId,
    );
    if (!connection) throw PerchError.notFound("connection");
    if (input.signIn && !(await connections.mayHold(connection, link.id))) return [null];
    out.push(await connections.gitCredential(connection, project.repoUrl, link.id, "push"));
  }
  const privateKey = await connections.deployKeyFor(project, link.id);
  if (privateKey) out.push({ privateKey });
  if (!input.connectionId) out.push(null);
  return out;
}

type PushesWith = "connectionFor" | "gitCredential" | "deployKeyFor" | "mayHold";

/** What a runner from before `kind: "connection"` answers a push that has one (ADR-0200). */
const NOT_UNDERSTOOD = "invalid params for git.push";

type Push = { project: Project; link: RunnerLink; userId: string; branch: string };

/**
 * Every push Perch makes for somebody, on the first of these that gets it there. Only the runner
 * knows where the checkout's `origin` leads, and it refuses a credential that does not belong there
 * before git is asked to send anything; then the next one has its turn. So it has after the key,
 * which a repository may not know, or know for reading only.
 */
export async function pushOn(
  credentials: readonly PushCredential[],
  input: Push,
): Promise<{ remote: string; branch: string }> {
  const errors: unknown[] = [];
  const turnedAway = (error: unknown) => error instanceof PerchError && error.code === "validation";
  for (const credential of credentials) {
    const onKey = credential !== null && "privateKey" in credential;
    try {
      return await pushBranch({ ...input, credential });
    } catch (error) {
      errors.push(onKey ? aboutTheKey(error) : error);
      if (!onKey && !turnedAway(error)) break;
    }
  }
  // What git said about a push it tried says more than why another could not be tried.
  throw errors.find((one) => !turnedAway(one)) ?? errors[0];
}

/** git's refusal of a push on the deploy key, with what the key needs when that is what it is. */
function aboutTheKey(error: unknown): unknown {
  if (!(error instanceof PerchError) || error.code !== "upstream_failed") return error;
  if (!/read.only|denied|access rights|not granted/i.test(error.message)) return error;
  return new PerchError(
    error.code,
    `${error.message} (this was on the workspace's deploy key, which needs write access to the repository for a push)`,
  );
}

/**
 * One push on one credential. A connection's token goes to the runner with the origins it is for,
 * and the runner lets it reach no other, whatever the checkout's remote says by then. A runner too
 * old to be held to that refuses the request, and gets no token another way.
 */
export async function pushBranch(
  input: Push & { credential: PushCredential },
): Promise<{ remote: string; branch: string }> {
  const { credential } = input;
  const auth =
    credential === null
      ? {}
      : "privateKey" in credential
        ? { auth: { kind: "ssh" as const, privateKey: credential.privateKey } }
        : { auth: { kind: "connection" as const, ...credential } };
  try {
    return gitPushResultSchema.parse(
      await runnerCall(input.link, "git.push", {
        workspace_id: input.project.workspaceId,
        user_id: input.userId,
        project: input.project.id,
        branch: input.branch,
        ...auth,
      }),
    );
  } catch (error) {
    if (!(error instanceof PerchError) || error.message !== NOT_UNDERSTOOD) throw error;
    throw PerchError.conflict(
      "this project's runner is older than Perch and cannot be told which host a connection is for, so it is not given the token; update the runner and push again",
      { reason: "runner_outdated" },
    );
  }
}

/**
 * The branch a push is about to send, once the workspace's policy has let it go (spec §5.7; task
 * 2.11). Nobody naming one means the branch that is checked out, and that is the one to ask about:
 * asking about the project's default branch let a protected one through whenever it was checked out.
 */
export async function pushableBranch(
  deps: { policy: Pick<PolicyService, "enforce"> },
  input: {
    project: Project;
    link: RunnerLink;
    userId: string;
    by: ActorContext;
    branch?: string | undefined;
    /** An admin's word that it goes all the same; whoever passes it has asked who they are. */
    override?: PolicyOverride | undefined;
  },
): Promise<string> {
  let branch = input.branch;
  if (!branch) {
    const raw = await runnerCall(input.link, "git.branch", {
      workspace_id: input.project.workspaceId,
      user_id: input.userId,
      project: input.project.id,
    });
    branch = gitBranchResultSchema.parse(raw).current ?? "";
  }
  if (!branch) throw PerchError.conflict("no branch is checked out, so there is none to push");
  await deps.policy.enforce(
    { workspaceId: input.project.workspaceId, project: input.project },
    { kind: "git.push", branch },
    input.by,
    input.override,
  );
  return branch;
}

function safePath(url: string): string | null {
  try {
    return new URL(url).pathname;
  } catch {
    return null;
  }
}

/**
 * One request to a provider's API about one repository, on a token minted for it. Never retried: it
 * carried a credential, and a retry is a second place for that to go wrong (AGENTS.md §1.6).
 */
async function askProvider<T>(
  at: ProviderAt,
  path: string,
  init: { method?: string; body?: unknown } = {},
): Promise<T> {
  return (await askedProvider(at, path, init)).answer as T;
}

type ProviderAt = { name: string; repo: string; token: string; fetch?: FetchLike | undefined };

/** The same, with what the answer's headers say of the pages after it. */
async function askedProvider(
  at: ProviderAt,
  path: string,
  init: { method?: string; body?: unknown } = {},
): Promise<{ answer: unknown; link: string | null }> {
  const call: FetchLike = at.fetch ?? fetch;
  let response: Response;
  try {
    response = await call(`${at.repo}${path}`, {
      method: init.method ?? "GET",
      headers: {
        accept: "application/vnd.github+json",
        authorization: `Bearer ${at.token}`,
        "content-type": "application/json",
        "user-agent": "perch",
      },
      ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
      signal: AbortSignal.timeout(20_000),
    });
  } catch (error) {
    throw new PerchError(
      "upstream_failed",
      `could not reach ${at.repo}: ${error instanceof Error ? error.message : String(error)}`,
      undefined,
      502,
    );
  }
  const answer: unknown = await response.json().catch(() => null);
  if (!response.ok) {
    const { reason, exists } = refusalOf(answer);
    throw new PerchError(
      "upstream_failed",
      `${at.name} refused: ${reason || response.statusText}`,
      exists ? { reason: ALREADY_OPEN } : undefined,
      502,
    );
  }
  return { answer, link: response.headers.get("link") };
}

/** Rows a page, and the most pages one list is read for: a thousand is more than anybody reads. */
const PER_PAGE = 100;
const PAGES = 10;

/**
 * A list of the provider's, page after page. They come a page at a time whether that is said or not
 * (GitHub's own is 30), so a list read once shows a pull request with forty green checks and hides the
 * red one after them. `truncated` when there is more than the most Perch reads.
 */
async function askPages(
  at: ProviderAt,
  path: string,
  rowsOf: (answer: unknown) => { rows: unknown[]; total?: number | undefined },
): Promise<{ rows: unknown[]; truncated: boolean }> {
  const rows: unknown[] = [];
  for (let page = 1; page <= PAGES; page += 1) {
    const query = `${path.includes("?") ? "&" : "?"}per_page=${PER_PAGE}&page=${page}`;
    const { answer, link } = await askedProvider(at, `${path}${query}`);
    const got = rowsOf(answer);
    rows.push(...got.rows);
    // The provider's own word first: a host may give fewer than it is asked for, and still have more.
    const more =
      got.total !== undefined
        ? rows.length < got.total
        : link !== null
          ? /rel="?next"?/.test(link)
          : got.rows.length >= PER_PAGE;
    if (!more || got.rows.length === 0) return { rows, truncated: false };
  }
  return { rows, truncated: true };
}

const listed = (answer: unknown) => ({ rows: Array.isArray(answer) ? answer : [] });

const ALREADY_OPEN = "pull_request_exists";

/**
 * Why a provider said no, in its own words; they never contain the token. GitHub's `message` for a
 * request it could read and will not do is "Validation Failed", and what is wrong is in `errors`.
 */
function refusalOf(answer: unknown): { reason: string; exists: boolean } {
  const said = (answer ?? {}) as { message?: unknown; errors?: unknown };
  const errors = (Array.isArray(said.errors) ? said.errors : []).flatMap((one: unknown) => {
    const text = typeof one === "string" ? one : (one as { message?: unknown } | null)?.message;
    return typeof text === "string" && text ? [text] : [];
  });
  const message = typeof said.message === "string" ? said.message : "";
  return {
    reason: [message, ...errors].filter(Boolean).join(": "),
    exists: [message, ...errors].some((one) => /pull request already exists/i.test(one)),
  };
}

/** The repository a pull request is opened on, and the connection it is opened through. */
async function repositoryOf(
  connections: ConnectionsService,
  input: { project: Project; userId: string; connectionId: string },
) {
  const { repoUrl, workspaceId } = input.project;
  if (!repoUrl) {
    throw PerchError.validation("this project has no repository to open a pull request against");
  }
  const slug = repoSlug(repoUrl);
  if (!slug) {
    throw PerchError.validation("this project's repository URL has no owner and name", {
      repo_url: repoUrl,
    });
  }
  const connection = await connections.connectionFor(workspaceId, input.userId, input.connectionId);
  if (!connection) throw PerchError.notFound("connection");
  return { repoUrl, slug, connection };
}

export async function openPullRequest(
  deps: {
    connections: ConnectionsService;
    policy: Pick<PolicyService, "enforce">;
    preflight: Pick<PreflightService, "gate">;
    fetch?: FetchLike;
  },
  input: OpenPullRequestInput,
): Promise<PullRequest & { preflight: PreflightResult | null }> {
  const { project, link, userId } = input;
  const { repoUrl, connection } = await repositoryOf(deps.connections, input);
  // On a member's own machine the push goes out on that machine's git sign-in, and the token stays
  // here for the provider's API: opening the pull request is the api's to do either way.
  const credentials = await pushCredentials(deps, { ...input, signIn: true });
  const [first] = credentials;
  const token =
    first && "token" in first
      ? first.token
      : await deps.connections.repositoryToken(connection, repoUrl);

  const branch = await pushableBranch(deps, { ...input, branch: input.head });
  const preflight = await deps.preflight.gate({ project, link, userId, branch });
  // Push first: a pull request for a branch the remote has never seen is not a pull request.
  const pushed = await pushOn(credentials, { project, link, userId, branch });
  const opened = await createPullRequest(deps, { ...input, head: pushed.branch, token });
  return { ...opened, preflight };
}

/**
 * Asks the provider to open a pull request for a branch the remote has. When the branch has one
 * already, the push has just brought it up to date, and it is the answer.
 */
export async function createPullRequest(
  deps: { connections: ConnectionsService; fetch?: FetchLike },
  input: Pick<
    OpenPullRequestInput,
    "project" | "userId" | "connectionId" | "title" | "body" | "base"
  > & {
    head: string;
    /** The connection's token, when the push has just been given one. */
    token?: string | undefined;
  },
): Promise<PullRequest> {
  const { head, project } = input;
  const onto = input.base ?? project.defaultBranch;
  const { repoUrl, slug, connection } = await repositoryOf(deps.connections, input);
  const manifest = deps.connections.manifest(connection.provider);
  const base = apiBaseOf(manifest, connection.metadata.apiBase);
  const at = {
    name: manifest.name,
    repo: `${base}/repos/${slug.owner}/${slug.repo}`,
    token: input.token ?? (await deps.connections.repositoryToken(connection, repoUrl)),
    fetch: deps.fetch,
  };
  let answer: { number?: unknown; html_url?: unknown } | null;
  try {
    answer = await askProvider(at, "/pulls", {
      method: "POST",
      body: {
        title: input.title,
        head,
        base: onto,
        ...(input.body ? { body: input.body } : {}),
      },
    });
  } catch (error) {
    if (!(error instanceof PerchError) || error.details?.reason !== ALREADY_OPEN) throw error;
    const query = new URLSearchParams({ state: "open", head: `${slug.owner}:${head}`, base: onto });
    const rows = await askProvider<unknown>(at, `/pulls?${query}`);
    // Not every provider reads `head` and `base`, so the rows are asked as well.
    const row = (Array.isArray(rows) ? rows : [])
      .map(summaryOf)
      .find((one) => one?.head.branch === head && one.base.branch === onto && !forkOf(one, slug));
    if (!row) throw error;
    return { number: row.number, url: row.url, branch: head };
  }
  if (typeof answer?.number !== "number" || typeof answer.html_url !== "string") {
    throw new PerchError(
      "upstream_failed",
      `${manifest.name} did not answer with a pull request`,
      undefined,
      502,
    );
  }
  return { number: answer.number, url: answer.html_url, branch: head };
}

/**
 * The Pull Requests page (spec §5.1 "Pull Requests page in Phase 3 with inline comments, request
 * changes, 'ask the agent to address review'"; task 3.20).
 *
 * Everything here is the connection's: Perch keeps no copy of a pull request, and there is no
 * `pull_requests` table. The provider is the truth about its own reviews, and a cache of them would
 * be a second answer that goes stale the moment somebody comments in the provider's own UI.
 */
export type PullRequestSummary = {
  number: number;
  title: string;
  url: string;
  state: string;
  draft: boolean;
  /** `repo` is the `owner/name` the branch is in, a fork's own; null for a fork that is gone. */
  head: { branch: string; sha: string; repo: string | null };
  /** The same of where it goes; null when the provider does not say. */
  base: { branch: string; repo: string | null };
  author: string;
  updatedAt: string;
};

/** One comment on one line of one file: what a review actually is. */
export type ReviewComment = {
  id: number;
  path: string;
  line: number | null;
  body: string;
  author: string;
  /** The lines it was left against, which is what tells an agent where to look. */
  diffHunk: string | null;
};

export type ReviewSummary = { id: number; author: string; state: string; body: string };
export type CheckRun = { name: string; status: string; conclusion: string | null; url: string };

export type PullRequestDetail = PullRequestSummary & {
  body: string;
  comments: ReviewComment[];
  reviews: ReviewSummary[];
  /** What failed first: whoever looks is deciding whether to approve. */
  checks: CheckRun[];
  /** There is more of one of these than Perch reads; the provider's page has the rest. */
  truncated: boolean;
  /** The provider did not say what the checks made of it, which is not that there are none. */
  checksUnread: boolean;
};

/** What a review says, in the provider's own words. */
export type ReviewVerdict = "approve" | "request_changes" | "comment";

export type PullRequestsDeps = {
  connections: ConnectionsService;
  log: Logger;
  sessions: Pick<
    SessionService,
    "create" | "sendTurn" | "settle" | "did" | "fellShort" | "running" | "dropWorktree"
  >;
  runners: { db: Db; registry: RunnerRegistry };
  /** Commits what a session left in its worktree and pushes it, through every gate a push has. */
  ship: (input: ShipInput) => Promise<Shipped>;
  fetch?: FetchLike;
};

export type PullRequestWhere = {
  project: Project;
  userId: string;
  connectionId: string;
};

export class PullRequestsService {
  /** Branches a session is being opened on, claimed before anybody is asked who else is there. */
  private readonly opening = new Set<string>();

  constructor(private readonly deps: PullRequestsDeps) {}

  /** One request to the provider, with the connection's own delegated token. */
  private async ask<T>(
    where: PullRequestWhere,
    path: string,
    init: { method?: string; body?: unknown } = {},
  ): Promise<T> {
    return askProvider<T>(await this.at(where), path, init);
  }

  private async at(where: PullRequestWhere): Promise<ProviderAt> {
    const repoUrl = where.project.repoUrl ?? "";
    const slug = repoSlug(repoUrl);
    if (!slug) {
      throw PerchError.validation("this project has no repository with an owner and a name");
    }
    const connection = await this.deps.connections.connectionFor(
      where.project.workspaceId,
      where.userId,
      where.connectionId,
    );
    if (!connection) throw PerchError.notFound("connection");
    const manifest = this.deps.connections.manifest(connection.provider);
    const token = await this.deps.connections.repositoryToken(connection, repoUrl);
    const base = apiBaseOf(manifest, connection.metadata.apiBase);
    return {
      name: manifest.name,
      repo: `${base}/repos/${slug.owner}/${slug.repo}`,
      token,
      fetch: this.deps.fetch,
    };
  }

  /** The open ones, newest first — the list a person scans on a Monday. */
  async list(where: PullRequestWhere): Promise<{ rows: PullRequestSummary[]; truncated: boolean }> {
    const { rows, truncated } = await askPages(
      await this.at(where),
      "/pulls?state=open&sort=updated&direction=desc",
      listed,
    );
    return { rows: rows.map(summaryOf).filter((one) => one !== null), truncated };
  }

  /**
   * One, with the three things a reviewer's decision is made of: what it changed, what people said
   * about which lines, and what the checks made of it.
   */
  async get(where: PullRequestWhere, number: number): Promise<PullRequestDetail> {
    const at = await this.at(where);
    const raw = await askProvider<Record<string, unknown>>(at, `/pulls/${number}`);
    const summary = summaryOf(raw);
    if (!summary) throw PerchError.notFound("pull request");

    // The newest first, so that what is left out of a review that long is its beginning.
    const comments = await askPages(
      at,
      `/pulls/${number}/comments?sort=created&direction=desc`,
      listed,
    );
    const reviews = await askPages(at, `/pulls/${number}/reviews`, listed);
    // Checks hang off the head commit rather than the pull request, which is why this is a third
    // call: a pull request whose head moved has different checks from the one you were reading.
    const checks = await askPages(at, `/commits/${summary.head.sha}/check-runs`, (answer) => {
      const runs = answer as { check_runs?: unknown; total_count?: unknown } | null;
      return {
        rows: Array.isArray(runs?.check_runs) ? runs.check_runs : [],
        total: typeof runs?.total_count === "number" ? runs.total_count : undefined,
      };
    }).catch((error: unknown) => {
      // A repository with no checks configured answers this differently on every provider, and a
      // pull request is still readable without them.
      this.deps.log.warn({ err: error, number }, "a pull request's checks did not load");
      return null;
    });

    return {
      ...summary,
      body: typeof raw.body === "string" ? raw.body : "",
      // In the order they were made, whatever order the provider gave them in.
      comments: comments.rows
        .map(commentOf)
        .filter((one) => one !== null)
        .sort((one, other) => one.id - other.id),
      reviews: reviews.rows.map(reviewOf).filter((one) => one !== null),
      checks: (checks?.rows ?? [])
        .map(checkOf)
        .filter((one) => one !== null)
        .sort((one, other) => urgency(one) - urgency(other)),
      truncated: comments.truncated || reviews.truncated || checks?.truncated === true,
      checksUnread: checks === null,
    };
  }

  /** Approve it, ask for changes, or just say something. The provider records who said it. */
  async review(
    where: PullRequestWhere,
    number: number,
    input: { verdict: ReviewVerdict; body?: string },
  ): Promise<{ id: number; state: string }> {
    if (input.verdict !== "approve" && !input.body?.trim()) {
      throw PerchError.validation("say why, when you are asking for changes");
    }
    const answer = await this.ask<{ id?: unknown; state?: unknown }>(
      where,
      `/pulls/${number}/reviews`,
      {
        method: "POST",
        body: {
          event: input.verdict.toUpperCase(),
          ...(input.body ? { body: input.body } : {}),
        },
      },
    );
    return {
      id: typeof answer.id === "number" ? answer.id : 0,
      state: typeof answer.state === "string" ? answer.state : input.verdict,
    };
  }

  /**
   * "Ask the agent to address review" (task 3.20's acceptance). A session opens on the pull
   * request's own branch, in a worktree of its own, and the first turn is the review: every
   * comment, with the file and the line it was left on, in the order they were made.
   *
   * The branch has to be on this runner already. A pull request whose branch this checkout has
   * never seen would otherwise get a session working on an empty branch cut from `main`, which
   * looks like it is working and is not. Nor is one from a fork answered here: a branch of the same
   * name in this checkout is another branch.
   */
  async address(
    where: PullRequestWhere,
    number: number,
    input: { link: RunnerLink; by: ActorContext; engine?: string | undefined },
  ): Promise<{ sessionId: string; comments: number; branch: string }> {
    const pr = await this.get(where, number);
    // Request changes writes its words as the review's own, with no comment on any line.
    if (pr.comments.length === 0 && wordsOf(pr).length === 0) {
      throw PerchError.validation("there is nothing to address: no review here asks for anything");
    }
    const fork = forkOf(pr, repoSlug(where.project.repoUrl ?? ""));
    if (fork) {
      throw PerchError.validation(
        fork.from
          ? `#${pr.number} comes from ${fork.from}, and this project is ${fork.into}: its ${pr.head.branch} is not a branch the agent can work on here`
          : `the repository #${pr.number} comes from is gone, so there is no branch to work on`,
        { head: fork.from },
      );
    }
    const branches = gitBranchResultSchema.parse(
      await runnerCall(input.link, "git.branch", {
        workspace_id: where.project.workspaceId,
        user_id: where.userId,
        project: where.project.id,
      }),
    );
    if (!branches.branches.includes(pr.head.branch)) {
      throw PerchError.validation(
        `${pr.head.branch} is not on this runner, so there is nothing here to fix`,
        { branch: pr.head.branch },
      );
    }
    // git checks a branch out in one place, and there it is people's work and not the agent's.
    if (branches.current === pr.head.branch) {
      throw PerchError.conflict(
        `${pr.head.branch} is checked out in the project's own directory; switch the project to another branch, and the agent can have this one`,
        { branch: pr.head.branch },
      );
    }

    const claim = `${where.project.id} ${pr.head.branch}`;
    if (this.opening.has(claim)) throw taken(pr.head.branch);
    this.opening.add(claim);
    try {
      return await this.open(where, pr, input);
    } finally {
      this.opening.delete(claim);
    }
  }

  /**
   * One agent at a time in a branch's directory: what the other one has half done would go out with
   * this answer. One whose round is over is at it for as long as its own answer is on its way.
   */
  private async open(
    where: PullRequestWhere,
    pr: PullRequestDetail,
    input: { by: ActorContext; engine?: string | undefined },
  ): Promise<{ sessionId: string; comments: number; branch: string }> {
    const { db } = this.deps.runners;
    const { sessions } = this.deps;
    const there = await sessionsInWorktree(db, where.project.id, pr.head.branch);
    const busy = (one: CodingSession) =>
      sessions.running(one.id) || one.status === "running" || one.status === "needs_you";
    if (there.some(busy)) throw taken(pr.head.branch);

    const session = await this.deps.sessions.create({
      project: where.project,
      userId: where.userId,
      by: input.by,
      worktree: pr.head.branch,
      // Nobody is sitting in front of it: it was asked for by a button and reports by finishing.
      unattended: true,
      title: `Address review on #${pr.number}`,
      ...(input.engine ? { engine: input.engine } : {}),
    });
    // Before the turn, not after: a round can be over before `sendTurn` returns. On the row, so that
    // whatever process sees the answer through knows where it goes (ADR-0213).
    await updateSession(db, session.id, {
      reviewPrNumber: pr.number,
      reviewConnectionId: where.connectionId,
    });
    try {
      const turn = { text: reviewTurn(pr) };
      await this.deps.sessions.sendTurn(session, where.userId, turn, { by: input.by });
    } catch (error) {
      await updateSession(db, session.id, { reviewPrNumber: null, reviewConnectionId: null });
      throw error;
    }
    return { sessionId: session.id, comments: pr.comments.length, branch: pr.head.branch };
  }

  /**
   * The push that is the answer (ADR-0203): when a round that addressed a review ends, what it left
   * is committed by whoever asked, pushed to the pull request's branch through the same gates as
   * any push, and the session is over. What stops it is said there, and it stays open: one more
   * turn, and the next round's end tries again. True when the session is not to be settled here.
   */
  async afterRound(session: CodingSession, stop: AbortSignal): Promise<boolean> {
    const { userId, reviewPrNumber: number } = session;
    if (number === null || !session.worktree || stop.aborted) return false;
    const connectionId = session.reviewConnectionId;
    const { db } = this.deps.runners;
    let said: string;
    try {
      // As it is now: what it asks of a push may have changed since the button was pressed.
      const project = await getProject(db, session.workspaceId, session.projectId);
      if (!project) throw PerchError.notFound("project");
      const link = await projectRunnerLink(this.deps.runners, project, userId);
      const person = await findUserById(db, userId);
      if (!person) throw PerchError.notFound("user");
      if (!connectionId) throw PerchError.conflict("the connection it was read with is gone");
      const shipped = await this.deps.ship({
        project,
        link,
        userId,
        branch: session.worktree,
        author: { name: person.name, email: person.email },
        message: `Address the review on #${number}`,
        connectionId,
        pullRequest: null,
        signIn: true,
        stop,
        by: { actor: { type: "user", id: userId }, meta: {} },
      });
      // Stopped before it had gone: it is on the branch here, and nowhere else.
      if (stop.aborted && !shipped.pushed) return false;
      if (shipped.pushed) {
        said = [`Pushed to ${shipped.branch}.`, shipped.note].filter(Boolean).join(" ");
      } else if (shipped.changed === 0 && !shipped.refused) {
        said = "The agent changed nothing, so nothing was pushed.";
      } else {
        throw PerchError.conflict(shipped.note ?? "it was not pushed");
      }
    } catch (error) {
      this.deps.log.warn({ err: error, sessionId: session.id, number }, "an answer was not pushed");
      const why = error instanceof Error ? error.message : String(error);
      await this.deps.sessions.fellShort(
        session,
        `The answer to #${number} was not pushed: ${why}`,
      );
      return true;
    }
    await this.deps.sessions.did(session, "git push", said);
    // The branch is somebody's, and git checks it out in one place: the directory goes before the
    // session says it is over, unless another session goes on in it.
    if (
      (await sessionsInWorktree(db, session.projectId, session.worktree, session.id)).length === 0
    ) {
      await this.deps.sessions.dropWorktree(session, userId);
    }
    await this.deps.sessions.settle(session, said);
    return true;
  }
}

function taken(branch: string): PerchError {
  return PerchError.conflict(
    `an agent is working on ${branch} already; wait until it is done, or stop it`,
  );
}

/**
 * Whose fork a pull request comes from, or null when it is from the repository it is for: `from` is
 * null for one that is gone. The two are compared as the provider names them, because the name in
 * the project's own URL (`slug`) goes on working after the repository was renamed.
 */
function forkOf(
  pr: PullRequestSummary,
  slug: ReturnType<typeof repoSlug>,
): { from: string | null; into: string } | null {
  const from = pr.head.repo;
  const into = pr.base.repo ?? `${slug?.owner}/${slug?.repo}`;
  return from?.toLowerCase() === into.toLowerCase() ? null : { from, into };
}

/** What the reviews say themselves, beside their comments. An approval asks for nothing. */
function wordsOf(pr: PullRequestDetail): string[] {
  return pr.reviews
    .filter((one) => one.body.trim() && one.state.toUpperCase() !== "APPROVED")
    .map((one) => `${one.author}: ${one.body.trim()}`);
}

/** The most of a review one turn holds, in bytes: some agents are given it on their command line. */
const TURN_BYTES = 100_000;

/** The newest of these that fit, in their order, and the room they leave. */
function newest(lines: string[], room: number): { kept: string[]; left: number } {
  let from = lines.length;
  let left = room;
  for (const line of lines.toReversed()) {
    left -= Buffer.byteLength(line) + 1;
    if (left < 0) return { kept: lines.slice(from), left: 0 };
    from -= 1;
  }
  return { kept: lines, left };
}

/** The review, as one turn: what was asked, where, and by whom. */
export function reviewTurn(pr: PullRequestDetail): string {
  const all = pr.comments.map(
    (one) =>
      `- ${one.path}${one.line === null ? "" : `:${one.line}`} — ${one.author}: ${one.body.trim()}`,
  );
  const comments = newest(all, TURN_BYTES);
  const words = wordsOf(pr);
  const said = newest(words, comments.left);
  const cut = pr.truncated || comments.kept.length < all.length || said.kept.length < words.length;
  const lines = [
    `Address the review on pull request #${pr.number} (${pr.title}).`,
    "",
    ...(cut ? ["The review is longer than this: these are the newest of it.", ""] : []),
    ...(said.kept.length > 0 ? [...said.kept, ""] : []),
    ...(comments.kept.length > 0
      ? ["The comments, each on the line it was left against:", "", ...comments.kept, ""]
      : []),
    "Change the code to answer them. Do not reply in the pull request; the push is the answer, and Perch makes it when you are done.",
  ];
  return lines.join("\n");
}

function summaryOf(raw: unknown): PullRequestSummary | null {
  if (!raw || typeof raw !== "object") return null;
  const row = raw as Record<string, unknown>;
  const head = row.head as
    | { ref?: unknown; sha?: unknown; repo?: { full_name?: unknown } | null }
    | undefined;
  const repo = head?.repo?.full_name;
  const base = row.base as { ref?: unknown; repo?: { full_name?: unknown } | null } | undefined;
  const into = base?.repo?.full_name;
  const user = row.user as { login?: unknown } | undefined;
  if (typeof row.number !== "number" || typeof head?.ref !== "string") return null;
  return {
    number: row.number,
    title: typeof row.title === "string" ? row.title : "",
    url: typeof row.html_url === "string" ? row.html_url : "",
    state: typeof row.state === "string" ? row.state : "open",
    draft: row.draft === true,
    head: {
      branch: head.ref,
      sha: typeof head.sha === "string" ? head.sha : "",
      repo: typeof repo === "string" ? repo : null,
    },
    base: {
      branch: typeof base?.ref === "string" ? base.ref : "",
      repo: typeof into === "string" ? into : null,
    },
    author: typeof user?.login === "string" ? user.login : "",
    updatedAt: typeof row.updated_at === "string" ? row.updated_at : "",
  };
}

function commentOf(raw: unknown): ReviewComment | null {
  if (!raw || typeof raw !== "object") return null;
  const row = raw as Record<string, unknown>;
  const user = row.user as { login?: unknown } | undefined;
  if (typeof row.id !== "number" || typeof row.path !== "string") return null;
  return {
    id: row.id,
    path: row.path,
    line: typeof row.line === "number" ? row.line : null,
    body: typeof row.body === "string" ? row.body : "",
    author: typeof user?.login === "string" ? user.login : "",
    diffHunk: typeof row.diff_hunk === "string" ? row.diff_hunk : null,
  };
}

function reviewOf(raw: unknown): ReviewSummary | null {
  if (!raw || typeof raw !== "object") return null;
  const row = raw as Record<string, unknown>;
  const user = row.user as { login?: unknown } | undefined;
  if (typeof row.id !== "number") return null;
  return {
    id: row.id,
    author: typeof user?.login === "string" ? user.login : "",
    state: typeof row.state === "string" ? row.state : "",
    body: typeof row.body === "string" ? row.body : "",
  };
}

/** What failed, then what is still going, then what is well: how a check is sorted among the others. */
function urgency(check: CheckRun): number {
  if (check.status !== "completed") return 1;
  return FINE.has(check.conclusion ?? "") ? 2 : 0;
}

/** A check that was skipped, or that says it has no opinion, has not failed. */
const FINE = new Set(["success", "neutral", "skipped"]);

function checkOf(raw: unknown): CheckRun | null {
  if (!raw || typeof raw !== "object") return null;
  const row = raw as Record<string, unknown>;
  if (typeof row.name !== "string") return null;
  return {
    name: row.name,
    status: typeof row.status === "string" ? row.status : "",
    conclusion: typeof row.conclusion === "string" ? row.conclusion : null,
    url: typeof row.html_url === "string" ? row.html_url : "",
  };
}

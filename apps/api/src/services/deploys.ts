/**
 * The Deploy button (spec §5.5 "Vercel … Deploy button via git-based deploy …, preview-URL cards";
 * task 2.15).
 *
 * A deploy is asked for from the IDE and answered in chat: Perch asks the provider to build the
 * project's current branch and posts a card in a channel with where it got to. The card is the
 * record — there is no deployments table (spec §6 has none) — so refreshing rewrites the card in
 * place and the thread always says the truth, which is also what somebody scrolling back tomorrow
 * reads. Perch asks the provider until the build has ended (ADR-0223): whoever looks at the card is in
 * the channel, and there is nobody there to ask for them.
 *
 * The connection's token is minted for each call and goes nowhere else (AGENTS.md §1.6).
 */

import type { Bus } from "@perch/bus";
import { apiBaseOf, type FetchLike } from "@perch/connect";
import type { Channel, Connection, Db, Message, MessageBlock, Project } from "@perch/db";
import { errorText } from "@perch/db";
import type { JobPayload, Queue } from "@perch/jobs";
import type { ActorContext } from "../auth/authorize.ts";
import { PerchError } from "../errors.ts";
import type { Logger } from "../logging.ts";
import { getMessage } from "../repos/messages.ts";
import { findMembership } from "../repos/workspaces.ts";
import { postCard, redrawCard } from "./cards.ts";
import type { ConnectionsService } from "./connections.ts";
import { repoSlug } from "./pull-requests.ts";

export type DeployTarget = "preview" | "production";
export type DeployState = "queued" | "building" | "ready" | "error" | "canceled";

export type Deployment = {
  id: string;
  state: DeployState;
  target: DeployTarget;
  url: string | null;
  inspectorUrl: string | null;
};

export type DeployDeps = {
  db: { db: Db };
  bus: Bus;
  connections: ConnectionsService;
  queue: Pick<Queue, "enqueue">;
  log: Logger;
  fetch?: FetchLike;
};

/** Where a build on its way waits for the next look at it. The row outlives a restart of the api. */
export const DEPLOYS_QUEUE = "deploys";

const DONE: ReadonlySet<DeployState> = new Set(["ready", "error", "canceled"]);

/** A build is over in minutes. One that is not after this long is not asked about any more. */
const FOLLOWED_MS = 3 * 60 * 60_000;

/** How long until the next look: soon while it is young, and at most a minute. */
function nextLook(age: number): number {
  return Math.min(Math.max(5_000, age / 10), 60_000);
}

/** The provider's word for where a build got to, as one of ours. */
export function stateOf(raw: unknown): DeployState {
  const value = String(raw ?? "").toUpperCase();
  if (value === "READY") return "ready";
  if (value === "ERROR" || value === "FAILED") return "error";
  if (value === "CANCELED" || value === "CANCELLED") return "canceled";
  if (value === "QUEUED" || value === "INITIALIZING") return "queued";
  return "building";
}

/** Vercel answers a bare hostname; a card wants something a person can click. */
function absolute(url: unknown): string | null {
  const value = typeof url === "string" ? url.trim() : "";
  if (!value) return null;
  return /^https?:\/\//.test(value) ? value : `https://${value}`;
}

type VercelDeployment = {
  id?: unknown;
  url?: unknown;
  readyState?: unknown;
  status?: unknown;
  inspectorUrl?: unknown;
  target?: unknown;
};

function readDeployment(body: VercelDeployment, target: DeployTarget): Deployment {
  const id = typeof body.id === "string" ? body.id : "";
  if (!id)
    throw new PerchError("upstream_failed", "the provider named no deployment", undefined, 502);
  return {
    id,
    state: stateOf(body.readyState ?? body.status),
    target,
    url: absolute(body.url),
    inspectorUrl: absolute(body.inspectorUrl),
  };
}

/** The card a deploy is, in the one shape both halves of this file agree on. */
export function deployCard(input: {
  deployment: Deployment;
  connection: Pick<Connection, "id" | "provider">;
  project: Pick<Project, "id" | "name">;
  branch?: string | undefined;
  commit?: string | undefined;
}): DeployCard {
  const { deployment } = input;
  return {
    type: "deploy_card",
    provider: input.connection.provider,
    deploymentId: deployment.id,
    projectId: input.project.id,
    connectionId: input.connection.id,
    target: deployment.target,
    state: deployment.state,
    ...(deployment.url ? { url: deployment.url } : {}),
    ...(deployment.inspectorUrl ? { inspectorUrl: deployment.inspectorUrl } : {}),
    ...(input.branch ? { branch: input.branch } : {}),
    ...(input.commit ? { commit: input.commit } : {}),
    text: input.project.name,
  };
}

type DeployCard = Extract<MessageBlock, { type: "deploy_card" }>;

/** The deploy that a message is, and where in it. */
function cardIn(message: Message): { at: number; card: DeployCard } {
  const at = message.blocks.findIndex((block) => block.type === "deploy_card");
  const card = message.blocks[at];
  if (card?.type !== "deploy_card") {
    throw PerchError.validation("that message is not a deploy");
  }
  return { at, card };
}

type Refresh = {
  project: Pick<Project, "id">;
  message: Message;
  /** The connection the caller goes by, when they say; the card's own otherwise. */
  connectionId?: string | undefined;
  /** One of this workspace's connections, if the caller may use it. */
  connectionOf: (id: string) => Promise<Connection>;
  by: ActorContext;
  /** Ends the question to the provider before it is answered. */
  signal?: AbortSignal | undefined;
};

/** A deploy that is followed: its card, and whose connection it is asked about on. */
type Followed = {
  workspaceId: string;
  projectId: string;
  userId: string;
  connectionId: string;
  messageId: string;
};

export class DeployService {
  constructor(private readonly deps: DeployDeps) {}

  /**
   * Ask the provider to build this project's branch, and say so in a channel. Both halves matter:
   * without the card the deploy is invisible to everyone but whoever pressed the button.
   */
  async start(input: {
    project: Project;
    connection: Connection;
    channel: Channel;
    userId: string;
    target: DeployTarget;
    branch?: string | undefined;
    threadRootId?: string | undefined;
    by: ActorContext;
  }): Promise<{ deployment: Deployment; message: Message }> {
    // A thread is a thread of this channel: checked before the provider is asked for anything.
    const threadRootId = input.threadRootId
      ? await this.rootIn(input.channel, input.threadRootId)
      : undefined;
    const deployment = await this.create(
      input.project,
      input.connection,
      input.target,
      input.branch,
    );
    const message = await this.card({ ...input, threadRootId }, deployment);
    await this.deps.bus.publish(
      "deploy.started",
      {
        workspaceId: input.project.workspaceId,
        projectId: input.project.id,
        provider: input.connection.provider,
        deploymentId: deployment.id,
        target: deployment.target,
        state: deployment.state,
        ...(deployment.url ? { url: deployment.url } : {}),
        messageId: message.id,
      },
      input.by,
    );
    if (!DONE.has(deployment.state)) {
      await this.lookAgain(
        {
          workspaceId: input.project.workspaceId,
          projectId: input.project.id,
          userId: input.userId,
          connectionId: input.connection.id,
          messageId: message.id,
        },
        Date.now(),
      );
    }
    return { deployment, message };
  }

  private async lookAgain(about: Followed, since: number): Promise<void> {
    await this.deps.queue.enqueue({
      queue: DEPLOYS_QUEUE,
      payload: { ...about, since },
      runAt: new Date(Date.now() + nextLook(Date.now() - since)),
    });
  }

  /**
   * One look at a build on its way, and the next one put down when it is still going. It is asked on
   * the connection of whoever deployed, for as long as that is theirs to use; a card that was deleted
   * has nobody to tell. A provider that does not answer is asked again like a build that is not done;
   * what goes wrong on Perch's own side is the queue's to try again. `stopping` is the worker's: a Perch
   * that is going down does not wait for a provider (ADR-0214), and looks again after the start.
   */
  async follow(payload: JobPayload, stopping?: AbortSignal): Promise<void> {
    const about: Followed = {
      workspaceId: String(payload.workspaceId ?? ""),
      projectId: String(payload.projectId ?? ""),
      userId: String(payload.userId ?? ""),
      connectionId: String(payload.connectionId ?? ""),
      messageId: String(payload.messageId ?? ""),
    };
    const { workspaceId, userId, connectionId, messageId } = about;
    const since = typeof payload.since === "number" ? payload.since : 0;
    if (!(await findMembership(this.deps.db.db, workspaceId, userId))) return;
    const connection = await this.deps.connections.connectionFor(workspaceId, userId, connectionId);
    if (!connection) return;
    const message = await getMessage(this.deps.db.db, messageId);
    if (!message || message.deletedAt || message.workspaceId !== workspaceId) return;
    try {
      const { state } = await this.refresh({
        project: { id: about.projectId },
        message,
        connectionId,
        connectionOf: async () => connection,
        by: { actor: { type: "system" }, meta: {} },
        signal: stopping,
      });
      if (DONE.has(state)) return;
    } catch (error) {
      if (!(error instanceof PerchError)) throw error;
      if (error.code !== "upstream_failed") {
        this.deps.log.warn({ err: error, messageId }, "a deploy is not followed any more");
        return;
      }
    }
    if (Date.now() - since < FOLLOWED_MS) await this.lookAgain(about, since);
    else this.deps.log.warn({ messageId }, "a deploy did not end while it was followed");
  }

  /**
   * The thread a card goes under: a message in the card's own channel, and that message's own root
   * when it is a reply. One from anywhere else is not there, as it is for a bot's postMessage.
   */
  private async rootIn(channel: Channel, messageId: string): Promise<string> {
    const root = await getMessage(this.deps.db.db, messageId);
    if (!root || root.deletedAt || root.channelId !== channel.id) {
      throw PerchError.notFound("message");
    }
    return root.threadRootId ?? root.id;
  }

  /**
   * Ask again, and rewrite the card. Nothing here trusts what the card said before: the provider is
   * the only thing that knows whether a build finished. It is asked through the connection that
   * started the deploy and no other, because another one may lead to another account, or to a server
   * that says what somebody would like the card to say (ADR-0227).
   */
  async refresh(input: Refresh): Promise<Deployment> {
    const { connection, card: asked } = await this.askedOf(input);
    const fresh = await this.read(connection, asked, input.signal);
    // The card as it is by now: the panel and the api both ask, and the slower answer is the older one.
    // A build that has ended does not start again.
    const message = await getMessage(this.deps.db.db, input.message.id);
    if (!message || message.deletedAt) throw PerchError.notFound("message");
    const { at, card } = cardIn(message);
    if (DONE.has(card.state) && !DONE.has(fresh.state)) {
      return { ...fresh, state: card.state, url: card.url ?? null };
    }
    if (fresh.state === card.state && fresh.url === (card.url ?? null)) return fresh;
    const blocks = [...message.blocks];
    blocks[at] = {
      ...card,
      state: fresh.state,
      ...(fresh.url ? { url: fresh.url } : {}),
      ...(fresh.inspectorUrl ? { inspectorUrl: fresh.inspectorUrl } : {}),
    };
    await redrawCard({ db: this.deps.db.db, bus: this.deps.bus }, message, blocks, input.by);
    return fresh;
  }

  /** The connection to ask about this card's deploy, or why there is none. */
  private async askedOf(input: Refresh): Promise<{ connection: Connection; card: DeployCard }> {
    const { card } = cardIn(input.message);
    if (card.projectId && card.projectId !== input.project.id) throw PerchError.notFound("deploy");
    const wanted = card.connectionId ?? input.connectionId;
    if (!wanted)
      throw PerchError.validation("this deploy's card does not say what it went through");
    const other = () =>
      PerchError.conflict("this deploy went through another connection, which is the one to ask");
    if (input.connectionId && input.connectionId !== wanted) throw other();
    const connection = await input.connectionOf(wanted);
    // A card from before it had its connection: at least one the whole workspace runs on.
    if (
      !card.connectionId &&
      (connection.ownerType !== "workspace" || connection.provider !== card.provider)
    ) {
      throw other();
    }
    return { connection, card };
  }

  /** The provider's create call. Git-based: the repository Vercel already knows, at this ref. */
  private async create(
    project: Project,
    connection: Connection,
    target: DeployTarget,
    branch?: string | undefined,
  ): Promise<Deployment> {
    if (!project.repoUrl) {
      throw PerchError.validation("this project has no repository to deploy from");
    }
    const slug = repoSlug(project.repoUrl);
    if (!slug) throw PerchError.validation(`${project.repoUrl} is not a repository URL`);
    // `project.head` is the commit the project was cloned at, so it is never what to deploy now.
    const ref = branch?.trim() || project.defaultBranch;
    const body = {
      name: project.key,
      project: project.key,
      target,
      gitSource: { type: "github", org: slug.owner, repo: slug.repo, ref },
    };
    const answer = await this.call(connection, "/v13/deployments?forceNew=1", {
      method: "POST",
      body: JSON.stringify(body),
    });
    return readDeployment(answer, target);
  }

  private async read(
    connection: Connection,
    { deploymentId, target }: Pick<DeployCard, "deploymentId" | "target">,
    signal?: AbortSignal | undefined,
  ): Promise<Deployment> {
    const answer = await this.call(
      connection,
      `/v13/deployments/${encodeURIComponent(deploymentId)}`,
      { signal },
    );
    return readDeployment(answer, target);
  }

  /** One call to the provider, on a token minted for it and attached to nothing else. */
  private async call(
    connection: Connection,
    path: string,
    init: { method?: string; body?: string; signal?: AbortSignal | undefined } = {},
  ): Promise<VercelDeployment> {
    const manifest = this.deps.connections.manifest(connection.provider);
    const base = apiBaseOf(manifest, connection.metadata.apiBase);
    const token = await this.deps.connections.apiToken(connection);
    const call: FetchLike = this.deps.fetch ?? fetch;
    let response: Response;
    try {
      response = await call(`${base}${path}`, {
        method: init.method ?? "GET",
        headers: {
          accept: "application/json",
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
          "user-agent": "perch",
        },
        ...(init.body === undefined ? {} : { body: init.body }),
        signal: AbortSignal.any([
          AbortSignal.timeout(30_000),
          ...(init.signal ? [init.signal] : []),
        ]),
      });
    } catch (error) {
      throw new PerchError(
        "upstream_failed",
        `could not reach ${manifest.name}: ${errorText(error)}`,
        undefined,
        502,
      );
    }
    const text = await response.text();
    if (!response.ok) {
      // The provider's own words, which is what makes a failed deploy fixable; never the token.
      const reason = reasonOf(text) ?? `${response.status} ${response.statusText}`.trim();
      throw new PerchError(
        "upstream_failed",
        `${manifest.name} refused: ${reason}`,
        undefined,
        502,
      );
    }
    try {
      return JSON.parse(text) as VercelDeployment;
    } catch {
      throw new PerchError(
        "upstream_failed",
        `${manifest.name} answered with no deployment`,
        undefined,
        502,
      );
    }
  }

  private async card(
    input: {
      project: Project;
      connection: Connection;
      channel: Channel;
      userId: string;
      branch?: string | undefined;
      threadRootId?: string | undefined;
      by: ActorContext;
    },
    deployment: Deployment,
  ): Promise<Message> {
    const block = deployCard({
      deployment,
      connection: input.connection,
      project: input.project,
      branch: input.branch?.trim() || input.project.defaultBranch,
    });
    return postCard(
      { db: this.deps.db.db, bus: this.deps.bus },
      {
        workspaceId: input.project.workspaceId,
        channelId: input.channel.id,
        threadRootId: input.threadRootId ?? null,
        // The deploy is the person's, not a bot's: they pressed the button.
        authorType: "user",
        authorId: input.userId,
        blocks: [block],
      },
      input.by,
    );
  }
}

/** What a provider said went wrong, out of whatever shape it said it in. */
function reasonOf(text: string): string | null {
  try {
    const body = JSON.parse(text) as { error?: { message?: unknown }; message?: unknown };
    const message = body.error?.message ?? body.message;
    return typeof message === "string" && message ? message : null;
  } catch {
    return null;
  }
}

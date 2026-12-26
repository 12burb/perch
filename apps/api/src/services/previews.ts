/**
 * Previews (spec §5.6; task 1.18): which ports a project is serving, where Perch can reach them,
 * and who is allowed through.
 *
 * The proxy only ever reaches a port on a runner the workspace already uses (§5.6 "the proxy
 * reaches only the workspace's own runner ports"), and a runner says for itself whether the api
 * can route to it — a laptop behind NAT does not, and gets the tunnel of task 1.19 instead.
 */
import type { Bus } from "@perch/bus";
import type { Db, PreviewShare, Project, Workspace } from "@perch/db";
import {
  type PreviewProcess,
  portsListResultSchema,
  previewProcessSchema,
  type RunnerLink,
} from "@perch/events";
import {
  hashShareToken,
  mintPreviewTicket,
  mintShareToken,
  type PreviewTarget,
  type PreviewTicket,
  previewUrl,
  SHARE_DEFAULT_MS,
  SHARE_MAX_MS,
  shareAllows,
  shareUrl,
  TICKET_MS,
  TICKET_QUERY,
} from "@perch/preview";
import type { Vault } from "@perch/vault";
import type { ActorContext } from "../auth/authorize.ts";
import { type Credential, type CredentialWatch, LONGEST_TIMER_MS } from "../auth/credential.ts";
import { PerchError } from "../errors.ts";
import {
  findShareByHash,
  getShare,
  insertShare,
  listSharesForProject,
  revokeShare as revokeShareRow,
} from "../repos/previews.ts";
import { findMembership, findWorkspaceById, findWorkspaceBySlug } from "../repos/workspaces.ts";
import { isInProcess, type RegisteredRunner, type RunnerRegistry } from "../runners/registry.ts";
import { envFor } from "./project-env.ts";
import { projectRunnerLink } from "./projects.ts";
import { runnerCall } from "./runners.ts";

export type PreviewDeps = {
  db: Db;
  bus: Bus;
  registry: RunnerRegistry;
  publicUrl: string;
  previewDomain?: string | undefined;
  /** Path mode's origin as far as it is known before the listener has its port (ADR-0197). */
  previewOrigin?: string | undefined;
  /** Signs the tickets a member's browser carries onto a preview origin (ADR-0084). */
  secret: string;
  /** Says when the session or api token a preview was opened with ends (ADR-0199). */
  credentials: CredentialWatch;
};

/** A port Perch can put in front of a browser. */
export type PreviewPort = {
  port: number;
  runnerId: string;
  /** Null when this instance has no address to serve previews at. */
  url: string | null;
  /** True when the project's config names this port as its dev server (spec §5.1 preview block). */
  configured: boolean;
};

/**
 * How the api gets to a port. A hosted runner shares a network with the api, so it is proxied to
 * directly; a laptop opened its socket outward and is reached back through it (task 1.19).
 */
export type PreviewReach = { link: RunnerLink; runnerId: string; port: number } & (
  | { kind: "direct"; host: string }
  | { kind: "tunnel" }
);

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Ports a dev server never means, and Perch should never put a browser in front of. */
const NEVER = new Set([22, 25, 445, 3306, 5432, 6379, 11434, 27017]);

/**
 * Whose right a preview was opened with, and what let it in: a member's session or api token, itself
 * or through a ticket, or a share of theirs.
 */
export type OpenedBy = {
  workspaceId: string;
  userId: string;
  credential?: Credential;
  share?: { id: string; expiresAt: Date };
};

/** The session or api token a ticket was minted for. */
export function credentialOf({ by }: PreviewTicket): Credential {
  if (by.kind === "session") return { kind: "session", id: by.id };
  return { kind: "token", id: by.id, expiresAt: by.exp === undefined ? null : new Date(by.exp) };
}

/** What a path preview is refused with where nobody has said which origin it may run on. */
export function previewsOff(): PerchError {
  return PerchError.conflict(
    "this Perch has no address for previews: set PERCH_PREVIEW_URL to an origin of their own (or PERCH_PREVIEW_DOMAIN), and restart it",
    { setting: "PERCH_PREVIEW_URL" },
  );
}

export class PreviewService {
  /** Path mode's origin, and the port of the listener behind it. */
  #origin: string | undefined;
  #listenerPort: number | undefined;
  /** What is still open through a preview, and how to end it. */
  readonly #open = new Map<OpenedBy, () => void>();

  constructor(private readonly deps: PreviewDeps) {
    this.#origin = deps.previewOrigin;
    // Who may open a preview is asked when it is opened, and a socket outlives the answer: whoever
    // stops being let in is let out as well (ADR-0197).
    deps.bus.subscribe("member.removed", ({ payload }) =>
      this.#end((by) => by.workspaceId === payload.workspaceId && by.userId === payload.userId),
    );
    deps.bus.subscribe("preview.share_revoked", ({ payload }) =>
      this.#end((by) => by.share?.id === payload.shareId),
    );
  }

  /** The origin path-mode previews run on, never Perch's own; undefined where nobody named one. */
  get origin(): string | undefined {
    return this.#origin;
  }

  /** Says where the preview listener ended up, once it listens. */
  listening(port: number, origin: string | undefined): void {
    this.#listenerPort = port;
    this.#origin = origin;
  }

  #end(whose: (by: OpenedBy) => boolean): void {
    for (const [by, end] of [...this.#open]) if (whose(by)) end();
  }

  /**
   * Keeps hold of something that stays open, to end it with what let it in: the membership, the
   * session or api token, the share or the share's hour. Returns how to let go of it. All of that is
   * asked about once more, for an end that landed in between.
   */
  hold(by: OpenedBy, end: () => void): () => void {
    const until = by.share?.expiresAt.getTime();
    let runsOut: Timer | undefined;
    const over = () => {
      if (!this.#open.has(by)) return;
      letGo();
      end();
    };
    const credential = by.credential && this.deps.credentials.hold(by.credential, over);
    const letGo = () => {
      this.#open.delete(by);
      credential?.release();
      clearTimeout(runsOut);
    };
    // A share may last longer than a timer can wait.
    const wait = (left: number) => {
      runsOut = setTimeout(
        () => (until && Date.now() < until ? wait(until - Date.now()) : over()),
        Math.min(Math.max(0, left), LONGEST_TIMER_MS),
      );
      runsOut.unref?.();
    };
    this.#open.set(by, over);
    if (until) wait(until - Date.now());
    // The database could not say: the event, the timer and the minute's look still end it.
    const unknown = () => {};
    this.#stillAllowed(by).then((allowed) => {
      if (!allowed) over();
    }, unknown);
    credential?.good().catch(unknown);
    return letGo;
  }

  async #stillAllowed(by: OpenedBy): Promise<boolean> {
    if (!(await findMembership(this.deps.db, by.workspaceId, by.userId))) return false;
    if (!by.share) return true;
    return (await getShare(this.deps.db, by.share.id))?.revokedAt === null;
  }

  /**
   * Where a path-mode address of Perch's own origin has moved to. Shares sent before previews had an
   * origin of their own are still out there, and say `<Perch>/p/…`.
   */
  async movedTo(target: PreviewTarget): Promise<string | null> {
    if (this.#origin) {
      return `${this.#origin}/p/${target.workspace}/${target.port}${target.path}`;
    }
    // Only a preview domain is left, and its hostnames spell the workspace by its slug. A name that
    // came as one is passed on as it is: looking it up would tell a stranger which ones exist.
    const slug = UUID.test(target.workspace)
      ? (await findWorkspaceById(this.deps.db, target.workspace))?.slug
      : target.workspace;
    return slug
      ? previewUrl({
          publicUrl: this.deps.publicUrl,
          previewDomain: this.deps.previewDomain ?? null,
          workspaceSlug: slug,
          workspaceId: target.workspace,
          port: target.port,
          path: target.path,
        })
      : null;
  }

  /** The workspace a preview URL named, by slug or by id — both spellings reach the same place. */
  async workspaceOf(nameOrId: string): Promise<Workspace | null> {
    if (UUID.test(nameOrId)) {
      const byId = await findWorkspaceById(this.deps.db, nameOrId);
      if (byId) return byId;
    }
    return findWorkspaceBySlug(this.deps.db, nameOrId);
  }

  /**
   * Where a port actually is. Only a runner this workspace uses, only a port it reported listening,
   * and only a runner that told us where it can be reached.
   *
   * The direct lane — the api opening a connection to `host:port` itself — is taken only for a
   * runner whose `preview_host` the api can vouch for (see `trustedHostOf`), and only for a port
   * that runner reported. Everything else goes through the tunnel, which reaches nothing but the
   * runner's own ports, from the runner's own side.
   */
  reach(workspaceId: string, port: number): PreviewReach {
    const candidates = this.deps.registry.forWorkspace(workspaceId);
    if (NEVER.has(port) || candidates.some((runner) => this.#isListener(runner, port))) {
      throw PerchError.forbidden("that port is not a preview");
    }
    if (candidates.length === 0) throw PerchError.conflict("this workspace has no runner online");
    const listening = candidates.filter((runner) => runner.ports.some((p) => p.port === port));
    const direct = listening.find((runner) => trustedHostOf(runner));
    const host = direct ? trustedHostOf(direct) : undefined;
    if (direct && host) {
      return { kind: "direct", link: direct.link, runnerId: direct.link.id, host, port };
    }
    // A port the poller has not caught up with yet is still worth trying on the workspace's own
    // runner: ports.changed is a hint, not a gate — for the tunnel, which cannot reach past the
    // runner that serves it.
    const pool = listening.length > 0 ? listening : candidates;
    const tunnelled = pool.find((runner) => runner.link.openStream);
    if (!tunnelled) {
      throw PerchError.conflict("this workspace has no runner that can serve a preview", { port });
    }
    return { kind: "tunnel", link: tunnelled.link, runnerId: tunnelled.link.id, port };
  }

  /**
   * A member's way in (ADR-0084). In wildcard mode the preview is an origin of its own, so Perch's
   * session cookie does not reach it; this ticket does, once, and becomes a cookie there. It is worth
   * what the session or api token that asked for it is.
   */
  ticket(
    workspaceId: string,
    userId: string,
    port: number,
    credential: Credential,
  ): Promise<string> {
    const { kind, id } = credential;
    const ends = credential.kind === "token" ? credential.expiresAt : null;
    return mintPreviewTicket(this.deps.secret, {
      ws: workspaceId,
      user: userId,
      port,
      by: { kind, id, ...(ends ? { exp: ends.getTime() } : {}) },
      exp: Date.now() + TICKET_MS,
    });
  }

  /** Every port this workspace's runners are listening on, as URLs a browser can open. */
  ports(workspace: Workspace, project: Project): PreviewPort[] {
    const configured = configuredPort(project);
    const seen = new Map<number, PreviewPort>();
    for (const runner of this.deps.registry.forWorkspace(workspace.id)) {
      // Either lane will do: a hosted runner is proxied to, a laptop is tunnelled through.
      if (!trustedHostOf(runner) && !runner.link.openStream) continue;
      for (const { port } of runner.ports) {
        if (NEVER.has(port) || seen.has(port) || this.#isListener(runner, port)) continue;
        seen.set(port, {
          port,
          runnerId: runner.link.id,
          url: this.urlFor(workspace, port, configPath(project)),
          configured: port === configured,
        });
      }
    }
    // A configured port that is not up yet still belongs on the card: that is the Start button.
    if (configured && !seen.has(configured)) {
      seen.set(configured, {
        port: configured,
        runnerId: "",
        url: this.urlFor(workspace, configured, configPath(project)),
        configured: true,
      });
    }
    return [...seen.values()].sort((a, b) => a.port - b.port);
  }

  /** On this machine the runner sees the preview listener too, and it is no preview of itself. */
  #isListener(runner: RegisteredRunner, port: number): boolean {
    return port === this.#listenerPort && isInProcess(runner.link);
  }

  #address(workspace: Workspace, port: number, path: string) {
    return {
      publicUrl: this.deps.publicUrl,
      previewDomain: this.deps.previewDomain ?? null,
      previewOrigin: this.#origin ?? null,
      workspaceSlug: workspace.slug,
      workspaceId: workspace.id,
      port,
      path,
    };
  }

  urlFor(workspace: Workspace, port: number, path = "/"): string | null {
    return previewUrl(this.#address(workspace, port, path));
  }

  /**
   * The share of this workspace a token belongs to, and whether it opens this preview now (spec §5.6:
   * expiring, revocable). It opens the preview as the member who made it, so it opens nothing once
   * they are not one. Null for a token that is none of this workspace's: whoever has it is a stranger.
   */
  async shareFor(
    token: string,
    request: { workspaceId: string; port: number },
  ): Promise<{ share: PreviewShare; opens: boolean } | null> {
    if (!token) return null;
    const share = await findShareByHash(this.deps.db, await hashShareToken(token));
    if (!share || share.workspaceId !== request.workspaceId) return null;
    const verdict = shareAllows({ ...share, runnerId: share.runnerId ?? "" }, request);
    const maker = await findMembership(this.deps.db, share.workspaceId, share.createdBy);
    return { share, opens: verdict.ok && maker !== null };
  }

  /**
   * Where a link that is only for members sends one: to the preview, with a ticket of their own. Null
   * when the link is over.
   */
  async openShare(
    share: PreviewShare,
    userId: string,
    credential: Credential,
  ): Promise<string | null> {
    const { workspaceId, port, path } = share;
    const live = shareAllows({ ...share, runnerId: share.runnerId ?? "" }, { workspaceId, port });
    const workspace = live.ok ? await findWorkspaceById(this.deps.db, workspaceId) : null;
    if (!workspace) return null;
    const address = this.urlFor(workspace, port, path);
    if (!address) throw previewsOff();
    const url = new URL(address);
    url.searchParams.set(TICKET_QUERY, await this.ticket(workspaceId, userId, port, credential));
    return url.toString();
  }

  async shares(workspace: Workspace, project: Project): Promise<PreviewShare[]> {
    return listSharesForProject(this.deps.db, workspace.id, project.id);
  }

  /**
   * A new share. The token is returned once, here, and never again — only its hash is kept, so a
   * lost link is revoked and replaced rather than looked up.
   */
  async createShare(input: {
    workspace: Workspace;
    project: Project;
    port: number;
    path?: string;
    public?: boolean;
    expiresInMs?: number;
    userId: string;
    by: ActorContext;
  }): Promise<{ share: PreviewShare; url: string; token: string }> {
    const reach = this.reach(input.workspace.id, input.port);
    const ms = Math.min(input.expiresInMs ?? SHARE_DEFAULT_MS, SHARE_MAX_MS);
    const token = mintShareToken();
    const path = input.path ?? configPath(input.project);
    const url = shareUrl({ ...this.#address(input.workspace, input.port, path), token });
    if (!url) throw previewsOff();
    const share = await insertShare(this.deps.db, {
      workspaceId: input.workspace.id,
      projectId: input.project.id,
      // Provenance only: a share is resolved by port when it is used (ADR-0084).
      runnerId: UUID.test(reach.runnerId) ? reach.runnerId : null,
      port: input.port,
      path,
      tokenHash: await hashShareToken(token),
      public: input.public ?? false,
      expiresAt: new Date(Date.now() + ms),
      createdBy: input.userId,
    });
    await this.deps.bus.publish(
      "preview.share_created",
      {
        workspaceId: input.workspace.id,
        projectId: input.project.id,
        shareId: share.id,
        port: input.port,
      },
      input.by,
    );
    return { share, token, url };
  }

  async revoke(share: PreviewShare, by: ActorContext): Promise<PreviewShare> {
    const revoked = await revokeShareRow(this.deps.db, share.id);
    if (!revoked) throw PerchError.conflict("that share is already revoked");
    await this.deps.bus.publish(
      "preview.share_revoked",
      { workspaceId: share.workspaceId, shareId: share.id },
      by,
    );
    return revoked;
  }
}

/**
 * Where the api can reach this runner's ports directly (task 1.18), when that is something the api
 * can vouch for rather than something a runner merely said (ADR-0173).
 *
 * Two kinds of runner share the api's network on purpose: a hosted runner, which only the
 * supervisor creates (the control channel refuses a registration whose kind differs from its
 * runner row's, and members can only make `local` and `remote` rows), and the in-process runner of
 * laptop mode, which is attached directly and never through the control channel (so its id is not
 * a runner row's uuid). Anyone else's `preview_host` — a member's own machine — is ignored: the api
 * would otherwise open connections to whatever host that machine named, from inside the api's own
 * network. Such a runner is reached through its tunnel instead.
 */
function trustedHostOf(runner: RegisteredRunner): string | undefined {
  const host = runner.link.info.preview_host;
  if (!host) return undefined;
  return isInProcess(runner.link) || runner.link.info.kind === "hosted" ? host : undefined;
}

/** The dev server port the project's own config names (spec §5.1 `preview.port`). */
export function configuredPort(project: Project): number | undefined {
  return project.config?.preview?.port;
}

/** The path a preview should open on (spec §5.1 `preview.path`). */
export function configPath(project: Project): string {
  const path = project.config?.preview?.path;
  return path?.startsWith("/") ? path : path ? `/${path}` : "/";
}

/** The command that starts the dev server, when the project names one. */
export function previewCommand(project: Project): string | undefined {
  return project.config?.preview?.command;
}

/**
 * Start a project's dev server (task 4.8, ADR-0154). Perch could watch a port; this is what puts
 * something on it. The command is the project's own `preview.command` — never anything a caller
 * sends — so pressing Start cannot run something the project did not already say it runs.
 */
export type PreviewRunDeps = Pick<PreviewDeps, "db" | "registry"> & {
  vault: Vault;
  bus: Bus;
};

/** How long Start waits for the port to answer before it reports what the log says instead. */
export const PREVIEW_START_MS = 45_000;

export type PreviewRunState = PreviewProcess & { port: number | null; serving: boolean };

/** Is the port up, asked of the runner rather than of the registry's last notification? */
async function serving(
  link: RunnerLink,
  project: Project,
  userId: string,
  port: number | null,
): Promise<boolean> {
  if (port === null) return false;
  const raw = await runnerCall(link, "ports.list", {
    workspace_id: project.workspaceId,
    user_id: userId,
  });
  const ports = portsListResultSchema.parse(raw);
  return ports.ports.some((p) => p.port === port);
}

async function runState(
  link: RunnerLink,
  project: Project,
  userId: string,
  process: PreviewProcess,
): Promise<PreviewRunState> {
  const port = configuredPort(project) ?? null;
  return { ...process, port, serving: await serving(link, project, userId, port) };
}

export async function previewStatus(
  deps: PreviewRunDeps,
  project: Project,
  userId: string,
): Promise<PreviewRunState> {
  const link = await projectRunnerLink(deps, project, userId);
  const raw = await runnerCall(link, "preview.status", {
    workspace_id: project.workspaceId,
    user_id: userId,
    project: project.id,
  });
  return runState(link, project, userId, previewProcessSchema.parse(raw));
}

export async function startPreview(
  deps: PreviewRunDeps,
  project: Project,
  userId: string,
  by: ActorContext,
  options: { waitMs?: number } = {},
): Promise<PreviewRunState> {
  const command = previewCommand(project);
  if (!command) {
    throw PerchError.validation(
      "this project does not say how to start its dev server; add preview.command to .perch/project.json",
      { field: "preview.command" },
    );
  }
  const link = await projectRunnerLink(deps, project, userId);
  const port = configuredPort(project) ?? null;
  // Already serving: Start is a no-op with a truthful answer, not a second dev server.
  if (await serving(link, project, userId, port)) {
    const raw = await runnerCall(link, "preview.status", {
      workspace_id: project.workspaceId,
      user_id: userId,
      project: project.id,
    });
    return { ...previewProcessSchema.parse(raw), port, serving: true };
  }
  // All of it, an old proxy or NODE_OPTIONS included: a dev server is the project's own code on the
  // project's own command, so its environment decides nothing the project does not already
  // (ADR-0196).
  const env = await envFor({ db: deps.db, vault: deps.vault }, project);
  const raw = await runnerCall(link, "preview.start", {
    workspace_id: project.workspaceId,
    user_id: userId,
    project: project.id,
    command,
    ...(Object.keys(env).length > 0 ? { env } : {}),
  });
  const process = previewProcessSchema.parse(raw);
  await deps.bus.publish(
    "project.updated",
    { workspaceId: project.workspaceId, projectId: project.id, changes: ["preview"] },
    by,
  );
  // Wait for the port, so "Start" means the preview is there when the button comes back.
  const deadline = Date.now() + (options.waitMs ?? PREVIEW_START_MS);
  for (;;) {
    if (await serving(link, project, userId, port)) break;
    if (Date.now() >= deadline) break;
    await Bun.sleep(400);
  }
  const latest = await runnerCall(link, "preview.status", {
    workspace_id: project.workspaceId,
    user_id: userId,
    project: project.id,
  });
  const after = previewProcessSchema.parse(latest);
  return {
    ...after,
    started: process.started,
    port,
    serving: await serving(link, project, userId, port),
  };
}

export async function stopPreview(
  deps: PreviewRunDeps,
  project: Project,
  userId: string,
  by: ActorContext,
): Promise<PreviewRunState> {
  const link = await projectRunnerLink(deps, project, userId);
  const raw = await runnerCall(link, "preview.stop", {
    workspace_id: project.workspaceId,
    user_id: userId,
    project: project.id,
  });
  await deps.bus.publish(
    "project.updated",
    { workspaceId: project.workspaceId, projectId: project.id, changes: ["preview"] },
    by,
  );
  return runState(link, project, userId, previewProcessSchema.parse(raw));
}

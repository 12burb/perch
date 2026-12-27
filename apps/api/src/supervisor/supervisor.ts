/**
 * The supervisor (spec §3.1, §3.2, task 1.2): the one process that owns the Docker socket. It starts one
 * runner container per workspace on demand (a `supervisor.ensure` job the api enqueues), or one shared
 * container for the whole instance (PERCH_RUNNER_MODE=shared), with the CPU, memory, and pid limits of
 * PERCH_RUNNER_LIMITS, the homes and projects volumes, and a fresh connect token in the environment;
 * stops and removes containers in which nothing has been going on for PERCH_RUNNER_IDLE_MINUTES; and
 * reconciles rows against containers at start. ADR-0067.
 *
 * One thing at a time happens to a scope's container (ADR-0205): a request that comes while it is being
 * stopped waits and gets a new one. A container carries the name of the Perch it belongs to, and
 * one that belongs to another is never touched. The image is fetched when the supervisor starts, not
 * when somebody is already waiting for it, and a container from an older one is replaced once nothing
 * is going on in it.
 *
 * A workspace's container mounts only that workspace's directory of each volume, and its token is
 * the only live one its runner has: a replaced container's token is revoked with it (ADR-0171).
 * Shared mode is one container for the whole instance and mounts the whole of both volumes: it is
 * for a single team, and says so in docs/security.md.
 */
import { createHash } from "node:crypto";
import type { Db, Job, Runner } from "@perch/db";
import { schema } from "@perch/db";
import type { Queue, Worker } from "@perch/jobs";
import { and, eq, isNotNull, isNull, lt, or, type SQL } from "drizzle-orm";
import type { Logger } from "pino";
import {
  findHostedRunner,
  findRunnerById,
  insertRunner,
  releaseContainer,
  revokeOtherRunnerTokens,
  updateRunner,
} from "../repos/runners.ts";
import { listMembers } from "../repos/workspaces.ts";
import { mintRunnerToken } from "../services/runners.ts";
import { getSetting, instanceId, SETTING_KEYS } from "../services/setup.ts";
import { sayAlive } from "./alive.ts";
import {
  type ContainerSummary,
  type DockerClient,
  isPinned,
  parseLimits,
  RUNNER_LABELS,
  RUNNER_ROLE,
  type RunnerLimits,
  type VolumeMount,
} from "./docker.ts";
import { SUPERVISOR_BACKUP_QUEUE, SUPERVISOR_QUEUE } from "./queue.ts";
import { backupVolumes } from "./volumes.ts";
import { assertWorkspaceId, prepareWorkspaceDirs, type VolumeRoots } from "./workspace-dirs.ts";

export {
  requestRunner,
  requestVolumeBackup,
  SUPERVISOR_BACKUP_QUEUE,
  SUPERVISOR_QUEUE,
} from "./queue.ts";

const { runners } = schema;

export const HOMES_TARGET = "/data/homes";
export const PROJECTS_TARGET = "/data/projects";

/** How long nothing has to have gone on in a container before it is replaced for its image. */
const REPLACE_AFTER_MS = 2 * 60_000;
/**
 * How long a runner that was busy when last heard of may be silent before its container goes. Its
 * agent may have crashed, but it may also be the api that is away, with somebody's work going on.
 */
const SILENT_WHILE_BUSY_MS = 24 * 60 * 60_000;
/** A runner that beats every fifteen seconds and has not been heard of for this long is not there. */
const SILENT_MS = 40_000;
/** How often a download says that it is still going, for whoever is waiting (runners/hosted.ts). */
const PULLING_BEAT_MS = 10_000;

export type SupervisorConfig = {
  mode: "docker" | "shared";
  image: string;
  limits: RunnerLimits;
  idleMinutes: number;
  /** The URL runner containers reach the api at (http://api:3000 in compose). */
  apiUrl: string;
  homesVolume: string | undefined;
  projectsVolume: string | undefined;
  network: string | undefined;
  /** The engine settings a container's runner reads (PERCH_ACP_AGENT and its like). */
  engines?: Record<string, string>;
  /** Overrides the image entrypoint (the Docker test runs a stock image). */
  cmd?: string[];
  /** How often idle containers are looked for. */
  tickMs?: number;
  /**
   * Where this process has the homes and projects volumes mounted (default: /data/homes and
   * /data/projects, as the compose file mounts them): a workspace's directories are made there
   * before its container mounts them (ADR-0171).
   */
  volumeRoots?: VolumeRoots;
  /** The file touched after every look at the containers that went well (the compose health check). */
  aliveFile?: string;
};

export type SupervisorDeps = {
  db: Db;
  queue: Queue;
  docker: DockerClient;
  config: SupervisorConfig;
  log: Logger;
  now?: () => Date;
  /** Adds the project volumes to a backup; tests stand one in that takes its time. */
  backup?: typeof backupVolumes;
};

export type EnsureResult = { runner: Runner; containerId: string; created: boolean };

/** `restart`: somebody has waited for the one that is running, and it has not answered. */
export type EnsureOptions = { restart?: boolean };

export function supervisorConfigFromEnv(env: {
  runner: {
    mode: "docker" | "shared" | "inprocess";
    image: string;
    limits: string;
    idleMinutes: number;
    apiUrl: string | undefined;
    homesVolume: string | undefined;
    projectsVolume: string | undefined;
    network: string | undefined;
    engines: Record<string, string>;
  };
  publicUrl: string;
}): SupervisorConfig {
  return {
    mode: env.runner.mode === "shared" ? "shared" : "docker",
    image: env.runner.image,
    limits: parseLimits(env.runner.limits),
    idleMinutes: env.runner.idleMinutes,
    apiUrl: env.runner.apiUrl ?? env.publicUrl,
    homesVolume: env.runner.homesVolume,
    projectsVolume: env.runner.projectsVolume,
    network: env.runner.network,
    engines: env.runner.engines,
  };
}

/** An instance's name as part of a container's: a few characters that differ where it does. */
function shortOf(instance: string): string {
  return createHash("sha256").update(instance).digest("hex").slice(0, 8);
}

export function createSupervisor(deps: SupervisorDeps) {
  const { db, docker, config, log } = deps;
  const now = deps.now ?? (() => new Date());
  const backup = deps.backup ?? backupVolumes;
  let workers: Worker[] = [];
  let ticker: Timer | null = null;
  let volumes: { homes: string; projects: string; network: string | undefined } | null = null;
  let fetching: Promise<void> | null = null;
  const inflight = new Map<string, Promise<EnsureResult>>();
  /** What is happening to each scope's container, the last of it first to be waited for. */
  const turns = new Map<string, Promise<unknown>>();
  /** Containers from before the instance label that this supervisor has seen a row of its own for. */
  const ours = new Set<string>();

  /** One thing at a time for a scope's container: it is not stopped while it is being asked for. */
  function inTurn<T>(scope: string, work: () => Promise<T>): Promise<T> {
    const task = (turns.get(scope) ?? Promise.resolve()).then(work);
    const settled = task
      .catch(() => {})
      .finally(() => {
        if (turns.get(scope) === settled) turns.delete(scope);
      });
    turns.set(scope, settled);
    return task;
  }

  /**
   * Which Perch this is, on a daemon that may run containers of several: the instance's own id, and the
   * volume its projects are on, because a Perch made from a copy of another's database (a staging one,
   * say) has the same id and the same rows, and other files.
   */
  async function nameOf(id: string): Promise<string> {
    return `${id}/${(await placement()).projects}`;
  }

  /** Whether a container is this Perch's. `row`: the runner whose container it is said to be. */
  async function isOurs(container: ContainerSummary, row?: Runner): Promise<boolean> {
    const label = container.labels[RUNNER_LABELS.instance];
    if (label !== undefined) {
      // Looked at and not made up: an instance that has no id yet has made no container either, and
      // an empty database has to stay empty for a backup to be restored into it.
      const id = await getSetting<string>(db, SETTING_KEYS.instanceId);
      return id !== undefined && label === (await nameOf(id));
    }
    // From before the label: the row that names it, or that it names, says whose it is.
    return row !== undefined && container.labels[RUNNER_LABELS.runner] === row.id;
  }

  /** Downloads the image; whoever asks meanwhile waits for the same download. */
  function fetchImage(): Promise<void> {
    fetching ??= docker.pullImage(config.image).finally(() => {
      fetching = null;
    });
    return fetching;
  }

  /**
   * The image before anybody needs it: it is no compose service, so nothing else fetches it, and its
   * download is longer than anybody waits for a project. A name that moves (`latest`) is asked for
   * again at every start, which is what an upgrade does; the one that is here serves until then, and
   * when it cannot be had at all.
   */
  async function prepareImage(): Promise<void> {
    const { image } = config;
    try {
      const here = await docker.imageId(image);
      if (here !== null && isPinned(image)) return;
      await fetchImage();
      log.info({ image, was: here, is: await docker.imageId(image) }, "runner image fetched");
    } catch (error) {
      log.warn({ err: error, image }, "the runner image could not be fetched");
    }
  }

  /** The image, fetched now when there is none; the row says so, and goes on saying so. */
  async function needImage(runner: Runner): Promise<void> {
    if ((await docker.imageId(config.image)) !== null) return;
    const say = () => updateRunner(db, runner.id, { status: "pulling" });
    await say();
    const beat = setInterval(() => void say().catch(() => {}), PULLING_BEAT_MS);
    try {
      await fetchImage();
    } finally {
      clearInterval(beat);
    }
    await updateRunner(db, runner.id, { status: "starting" });
  }

  /** Whether a container was made from another image than the configured name leads to now. */
  async function isOutdated(container: ContainerSummary): Promise<boolean> {
    const current = await docker.imageId(config.image);
    return current !== null && container.imageId !== current;
  }

  /** Volume and network names: from the environment, else mirrored from this container's own mounts. */
  async function placement() {
    if (volumes) return volumes;
    const self = await docker.self();
    const byTarget = (target: string) => self.mounts.find((m) => m.target === target)?.volume;
    volumes = {
      homes: config.homesVolume ?? byTarget(HOMES_TARGET) ?? "perch_runner_homes",
      projects: config.projectsVolume ?? byTarget(PROJECTS_TARGET) ?? "perch_projects",
      network: config.network ?? self.networks[0],
    };
    return volumes;
  }

  /**
   * What a container mounts. A workspace's container: its own directory of each volume, at the
   * paths the runner already uses (/data/homes, /data/projects/<workspace>), made first. The shared
   * container: the whole of both.
   */
  async function mountsOf(
    place: { homes: string; projects: string },
    workspaceId: string | null,
  ): Promise<VolumeMount[]> {
    if (workspaceId === null) {
      return [
        { volume: place.homes, target: HOMES_TARGET },
        { volume: place.projects, target: PROJECTS_TARGET },
      ];
    }
    const members = (await listMembers(db, workspaceId)).map((row) => row.user.id);
    prepareWorkspaceDirs(
      config.volumeRoots ?? { homes: HOMES_TARGET, projects: PROJECTS_TARGET },
      workspaceId,
      members,
      log,
    );
    return [
      { volume: place.homes, target: HOMES_TARGET, subpath: workspaceId },
      { volume: place.projects, target: `${PROJECTS_TARGET}/${workspaceId}`, subpath: workspaceId },
    ];
  }

  /**
   * The container a runner's row names, when it can go on being used. What cannot is taken away here:
   * one that has stopped, one from another image with nothing going on in it, and one whose agent
   * somebody has waited for in vain. Only the row is changed for one that is not this Perch's.
   */
  async function usable(runner: Runner, options: EnsureOptions): Promise<string | null> {
    const { containerId } = runner;
    if (!containerId) return null;
    const existing = await docker.inspect(containerId);
    if (existing && !(await isOurs(existing, runner))) {
      log.warn({ runner: runner.id, container: containerId }, "that container is another Perch's");
    } else if (existing?.running) {
      const silent = Date.now() - (runner.lastSeenAt?.getTime() ?? 0) > SILENT_MS;
      const stuck = options.restart === true && silent;
      // One that is only reconnecting may be holding somebody's work, and then it is not idle.
      const idle = runner.status !== "online" && runner.idleSince !== null;
      if (!stuck && !(idle && (await isOutdated(existing)))) return containerId;
      await docker.stop(containerId, 10);
      await docker.remove(containerId);
      log.info({ runner: runner.id, stuck }, "runner container replaced");
    } else if (existing) {
      await docker.remove(containerId);
    }
    await releaseContainer(db, runner.id, containerId);
    return null;
  }

  async function ensureNow(
    requested: string | null,
    options: EnsureOptions,
  ): Promise<EnsureResult> {
    const workspaceId = config.mode === "shared" ? null : requested;
    if (config.mode === "docker") {
      // One container per workspace: a request that names none would be a container that sees
      // every workspace's files, which is what shared mode is, on purpose, and nothing else is.
      if (workspaceId === null) {
        throw new Error("docker mode runs a container per workspace; the request names none");
      }
      assertWorkspaceId(workspaceId);
    }
    const runner =
      (await findHostedRunner(db, workspaceId)) ??
      (await insertRunner(db, {
        workspaceId,
        kind: "hosted",
        name: workspaceId ? "hosted" : "shared",
      }));
    const running = await usable(runner, options);
    if (running) return { runner, containerId: running, created: false };
    await updateRunner(db, runner.id, { status: "starting" });
    try {
      return await create(runner, workspaceId);
    } catch (error) {
      await updateRunner(db, runner.id, { status: "failed" });
      throw error;
    }
  }

  async function create(runner: Runner, workspaceId: string | null): Promise<EnsureResult> {
    const scope = workspaceId ?? "shared";
    const place = await placement();
    await needImage(runner);
    await docker.ensureVolume(place.homes);
    await docker.ensureVolume(place.projects);
    const mounts = await mountsOf(place, workspaceId);
    // One live token per runner: the one this container carries. Whatever read an older one (a
    // replaced container's environment) can no longer register as this runner (ADR-0171).
    const { token, row } = await mintRunnerToken(db, runner.id);
    const revoked = await revokeOtherRunnerTokens(db, runner.id, row.id);
    const instance = await nameOf(await instanceId(db));
    const containerId = await docker.create({
      // The end of the id: a UUIDv7 starts with the time, so runners made in the same minute share
      // its first characters, and Docker refuses the second container of a name. And the instance,
      // because a copy of its database has a runner of the same id.
      name: `perch-runner-${shortOf(instance)}-${runner.id.slice(-12)}`,
      image: config.image,
      labels: {
        [RUNNER_LABELS.role]: RUNNER_ROLE,
        [RUNNER_LABELS.instance]: instance,
        [RUNNER_LABELS.workspace]: scope,
        [RUNNER_LABELS.runner]: runner.id,
      },
      env: {
        ...config.engines,
        PERCH_API_URL: config.apiUrl,
        PERCH_RUNNER_TOKEN: token,
        PERCH_RUNNER_NAME: runner.name,
        PERCH_RUNNER_KIND: "hosted",
      },
      limits: config.limits,
      mounts,
      network: place.network,
      cmd: config.cmd,
    });
    // Before it starts, so that nothing said here comes after what its runner says of itself.
    // last_seen_at is refreshed with the container, and it is idle from now on: a runner that was
    // offline for an hour would otherwise lose a brand-new container before it had registered
    // (ADR-0165), and one that never registers is not kept for ever.
    const at = new Date();
    await updateRunner(db, runner.id, { containerId, idleSince: at, lastSeenAt: at });
    try {
      await docker.start(containerId);
    } catch (error) {
      // Left there it would hold the runner's name, and every later request would be refused it.
      await docker.remove(containerId).catch(() => {});
      await releaseContainer(db, runner.id, containerId);
      throw error;
    }
    log.info(
      { runner: runner.id, scope, container: containerId.slice(0, 12), revokedTokens: revoked },
      "runner container started",
    );
    return {
      runner: (await findRunnerById(db, runner.id)) ?? runner,
      containerId,
      created: true,
    };
  }

  /** One container per scope at a time, whatever the number of concurrent requests. */
  function ensure(workspaceId: string | null, options: EnsureOptions = {}): Promise<EnsureResult> {
    const key = config.mode === "shared" ? "shared" : (workspaceId ?? "shared");
    const running = inflight.get(key);
    if (running) return running;
    const task = inTurn(key, () => ensureNow(workspaceId, options)).finally(() =>
      inflight.delete(key),
    );
    inflight.set(key, task);
    return task;
  }

  /** Hosted runners with a container, among them those `when` is true of. */
  function withContainer(when: SQL | undefined) {
    return and(eq(runners.kind, "hosted"), isNotNull(runners.containerId), when);
  }

  /** Nothing has gone on in it for this long, by its runner's own word (ADR-0205). */
  const idleFor = (ms: number) => lt(runners.idleSince, new Date(now().getTime() - ms));

  /**
   * Idle past the limit, or not a word from its runner for so long that whatever it was doing is no
   * reason to keep it.
   */
  function spent() {
    const limit = config.idleMinutes * 60_000;
    const before = (ms: number) => new Date(now().getTime() - ms);
    return or(
      idleFor(limit),
      lt(runners.lastSeenAt, before(Math.max(limit, SILENT_WHILE_BUSY_MS))),
      and(isNull(runners.lastSeenAt), lt(runners.updatedAt, before(limit))),
    );
  }

  /**
   * Stops and removes containers whose runner has been idle past the limit, those from another image
   * whose runner is idle at all, and those not heard of for too long; returns the runner ids. One that
   * cannot be stopped holds up none of the others.
   */
  async function stopIdle(): Promise<string[]> {
    const rows = await db
      .select()
      .from(runners)
      .where(withContainer(or(spent(), idleFor(REPLACE_AFTER_MS))));
    const stopped: string[] = [];
    for (const row of rows) {
      try {
        if (await inTurn(row.workspaceId ?? "shared", () => stopOne(row))) stopped.push(row.id);
      } catch (error) {
        log.error({ err: error, runner: row.id }, "an idle runner container could not be stopped");
      }
    }
    return stopped;
  }

  async function stopOne(listed: Runner): Promise<boolean> {
    const { containerId } = listed;
    if (!containerId) return false;
    // As it is now that it is its turn: it may have been put to work, or replaced, since the list.
    const still = async (when: SQL | undefined) =>
      (
        await db
          .select({ id: runners.id })
          .from(runners)
          .where(and(eq(runners.id, listed.id), eq(runners.containerId, containerId), when))
      ).length > 0;
    const done = await still(spent());
    if (!done && !(await still(idleFor(REPLACE_AFTER_MS)))) return false;
    const container = await docker.inspect(containerId);
    // Gone already, or a copied database's word for a container of the Perch it was copied from.
    const there = container !== null && (await isOurs(container, listed));
    if (there) {
      if (!done && !(await isOutdated(container))) return false;
      await docker.stop(containerId, 10);
      await docker.remove(containerId);
    }
    await releaseContainer(db, listed.id, containerId);
    log.info(
      { runner: listed.id, idleSince: listed.idleSince, outdated: !done, there },
      "idle runner container stopped",
    );
    return true;
  }

  /**
   * Containers whose runner somebody removed (or whose workspace has gone): nothing else stops them
   * while the supervisor runs, and each holds on to the memory it was given.
   */
  async function removeOrphans(): Promise<string[]> {
    const containers = await docker.listRunners();
    // One being made is in the list before its row names it; the next tick looks again.
    if (turns.size > 0) return [];
    const rows = await db.select().from(runners).where(eq(runners.kind, "hosted"));
    const owned = new Set(rows.map((row) => row.containerId));
    const removed: string[] = [];
    for (const container of containers) {
      if (owned.has(container.id)) continue;
      if (!ours.has(container.id) && !(await isOurs(container))) continue;
      await docker.remove(container.id);
      ours.delete(container.id);
      removed.push(container.id);
    }
    if (removed.length > 0) log.info({ removed }, "containers of removed runners taken away");
    return removed;
  }

  /**
   * Rows against containers: forget containers that are gone, remove this Perch's own that no row
   * names. One that says nothing of whose it is (from before the label) is this Perch's when the
   * runner it names has a row here; any other is left alone and named in the log.
   */
  async function reconcile(): Promise<{ removed: string[]; forgotten: string[] }> {
    const containers = await docker.listRunners();
    const rows = await db.select().from(runners).where(eq(runners.kind, "hosted"));
    const byContainer = new Map(rows.map((row) => [row.containerId, row]));
    const byId = new Map(rows.map((row) => [row.id, row]));
    const removed: string[] = [];
    const left: string[] = [];
    const alive = new Set<string>();
    for (const container of containers) {
      const owner = byContainer.get(container.id);
      const named = byId.get(container.labels[RUNNER_LABELS.runner] ?? "");
      if (!(await isOurs(container, owner ?? named))) {
        left.push(container.name);
      } else if (owner) {
        alive.add(container.id);
        ours.add(container.id);
      } else {
        await docker.remove(container.id);
        removed.push(container.id);
      }
    }
    const forgotten: string[] = [];
    for (const row of rows) {
      if (row.containerId && !alive.has(row.containerId)) {
        await releaseContainer(db, row.id, row.containerId);
        forgotten.push(row.id);
      }
    }
    if (removed.length || forgotten.length)
      log.info({ removed, forgotten }, "runner containers reconciled");
    if (left.length > 0) log.info({ left }, "runner containers of another Perch left alone");
    return { removed, forgotten };
  }

  /** One look at the containers; that it went well is what the health check asks. */
  async function tick(): Promise<void> {
    await stopIdle();
    await removeOrphans();
    sayAlive(config.aliveFile);
  }

  return {
    ensure,
    stopIdle,
    reconcile,
    async start(): Promise<void> {
      await docker.ping();
      await reconcile();
      sayAlive(config.aliveFile);
      // Not waited for: a workspace whose container is running needs no image.
      void prepareImage();
      const onError = (error: unknown, job: Job) =>
        log.error({ err: error, job: job.id }, "supervisor job failed");
      // A worker each: the nightly archive of every project takes minutes, and somebody who needs a
      // runner meanwhile is not to wait for it.
      workers = [
        deps.queue.worker({
          queues: [SUPERVISOR_QUEUE],
          handlers: {
            [SUPERVISOR_QUEUE]: async (job) => {
              const workspaceId = job.payload.workspaceId;
              await ensure(typeof workspaceId === "string" ? workspaceId : null, {
                restart: job.payload.restart === true,
              });
            },
          },
          onError,
        }),
        deps.queue.worker({
          queues: [SUPERVISOR_BACKUP_QUEUE],
          handlers: {
            [SUPERVISOR_BACKUP_QUEUE]: async (job) => {
              const dir = job.payload.dir;
              if (typeof dir !== "string") return;
              const result = await backup(dir, log);
              log.info({ dir, ...result }, "added the project volumes to a backup");
            },
          },
          onError,
        }),
      ];
      for (const worker of workers) worker.start();
      ticker = setInterval(() => {
        tick().catch((error: unknown) => log.error({ err: error }, "idle stop failed"));
      }, config.tickMs ?? 60_000);
      log.info(
        { mode: config.mode, image: config.image, idleMinutes: config.idleMinutes },
        "supervisor started",
      );
    },
    async stop(): Promise<void> {
      if (ticker) clearInterval(ticker);
      ticker = null;
      await Promise.all(workers.map((worker) => worker.stop()));
      workers = [];
    },
  };
}

export type Supervisor = ReturnType<typeof createSupervisor>;

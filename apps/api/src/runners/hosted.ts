/**
 * Getting a hosted runner that is not there (ADR-0205). Its container is stopped when nothing has been
 * going on in it for a while, so whatever needs it again asks the supervisor for it here and waits:
 * a request, a job, the setup of a project. The supervisor is another process, and the two have the
 * database between them (ADR-0067): it is asked with a job, and says how far it is on the runner's row.
 */
import type { Bus } from "@perch/bus";
import type { Db, Runner } from "@perch/db";
import type { Queue } from "@perch/jobs";
import type { Logger } from "pino";
import { findHostedRunner, isImageOnItsWay } from "../repos/runners.ts";
import { requestRunner } from "../supervisor/queue.ts";

/**
 * How far a runner that was asked for is: being started, its image being downloaded, or a start that
 * failed, which the supervisor tries again.
 */
export type StartState = "starting" | "pulling" | "failed";

export type HostedRunnersDeps = {
  db: Db;
  bus: Bus;
  queue: Queue;
  log: Logger;
  /** What the supervisor runs: a container for each workspace, or one for all of them. */
  mode: "docker" | "shared";
};

export type HostedRunnersOptions = {
  /** How often the row is looked at while somebody waits. */
  pollMs?: number;
  /** How long to wait for a runner that is running, and only not connected, before asking for another. */
  restartAfterMs?: number;
};

export type WaitOptions = {
  /** How long there may be nothing new before this gives up. */
  waitMs: number;
  /** Goes on for as long as a download does, however long that is; a request cannot. */
  throughDownload?: boolean;
  /** Told how far it is, the first time and whenever that changes. */
  onState?: (state: StartState) => Promise<void> | void;
};

const POLL_MS = 500;
/** A runner whose api restarted is back within its longest pause, 30 s and a quarter (ADR-0066). */
const RESTART_AFTER_MS = 45_000;
/** Asked again after this long: a job may have been tried as often as it ever will. */
const ASK_AGAIN_MS = 30_000;
/** A download says every ten seconds that it is going on; one that has not for this long is not. */
const PULLING_FRESH_MS = 45_000;
/** No download is waited for longer than this. */
const DOWNLOAD_MAX_MS = 60 * 60_000;

/** What a runner's row says of a start that is under way, or null when none is. */
export function startStateOf(row: Runner, now = Date.now()): StartState | null {
  const age = now - row.updatedAt.getTime();
  if (row.status === "pulling") return age < PULLING_FRESH_MS ? "pulling" : null;
  if (row.status === "starting") return age < RESTART_AFTER_MS ? "starting" : null;
  return row.status === "failed" ? "failed" : null;
}

export class HostedRunners {
  /** When each workspace's runner was last asked for. */
  private readonly asked = new Map<string, number>();
  /** Who is waiting for one: how many, and what has been said of it on the bus. */
  private readonly waiting = new Map<string, { count: number; said: StartState | null }>();

  constructor(
    private readonly deps: HostedRunnersDeps,
    private readonly options: HostedRunnersOptions = {},
  ) {}

  /** The runner this instance keeps for a workspace: its own, or the shared one. */
  rowOf(workspaceId: string): Promise<Runner | null> {
    return findHostedRunner(this.deps.db, this.deps.mode === "shared" ? null : workspaceId);
  }

  /** Whether a runner is of the kind this instance starts: the other kind is from before a change of mode. */
  isCurrent(row: Runner): boolean {
    return row.kind === "hosted" && (row.workspaceId === null) === (this.deps.mode === "shared");
  }

  /** Whether somebody is waiting for a workspace's runner right now. */
  isAwaited(workspaceId: string): boolean {
    return this.waiting.has(workspaceId);
  }

  /** Asks for a workspace's runner and waits for nothing; asking again at once changes nothing. */
  async ask(workspaceId: string): Promise<void> {
    if (Date.now() - (this.asked.get(workspaceId) ?? 0) < ASK_AGAIN_MS) return;
    this.asked.set(workspaceId, Date.now());
    await requestRunner(this.deps.queue, workspaceId);
  }

  /**
   * Asks for a workspace's runner and waits until `look` finds what the caller is after, or null once
   * the wait is over. `look` is asked again whenever a runner registers, whoever's that is: a
   * colleague's laptop is a runner of the workspace's too, and not the one that was asked for.
   */
  async until<T>(
    workspaceId: string,
    look: () => Promise<T | null>,
    options: WaitOptions,
  ): Promise<T | null> {
    const { bus } = this.deps;
    let wake: () => void = () => {};
    // Before the first look, so that one registering between the two is not missed.
    const off = bus.subscribe("runner.registered", (event) => {
      const where = event.payload.workspaceId;
      if (where === null || where === workspaceId) wake();
    });
    const waiting = this.waiting.get(workspaceId) ?? { count: 0, said: null };
    waiting.count += 1;
    this.waiting.set(workspaceId, waiting);
    const began = Date.now();
    let deadline = began + options.waitMs;
    let told: StartState | null = null;
    let restarted = false;
    try {
      for (;;) {
        const found = await look();
        if (found !== null) return found;
        await this.ask(workspaceId);
        const row = await this.rowOf(workspaceId);
        const state = await this.stateOf(row);
        // Once on the bus, however many are waiting; each of them hears it for itself.
        if (state !== waiting.said) {
          waiting.said = state;
          await this.say(workspaceId, row, state);
        }
        if (state !== told) {
          told = state;
          await options.onState?.(state);
        }
        if (state === "pulling" && options.throughDownload) {
          deadline = Math.min(Date.now() + options.waitMs, began + DOWNLOAD_MAX_MS);
        }
        if (Date.now() >= deadline) return null;
        if (!restarted && state !== "pulling" && this.isStuck(row, began)) {
          restarted = true;
          await requestRunner(this.deps.queue, workspaceId, { restart: true });
          this.deps.log.warn({ workspaceId, runner: row?.id }, "the runner does not come back");
        }
        const pause = new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, this.options.pollMs ?? POLL_MS);
          wake = () => {
            clearTimeout(timer);
            resolve();
          };
        });
        await pause;
      }
    } finally {
      off();
      waiting.count -= 1;
      if (waiting.count === 0) {
        this.waiting.delete(workspaceId);
        // Whoever needs it next, after it has been stopped again, asks at once.
        this.asked.delete(workspaceId);
      }
    }
  }

  /**
   * How far a runner is. The image is one for every workspace, and the supervisor makes one container
   * after another: while it is being downloaded for somebody else, that is what this one waits for too.
   */
  private async stateOf(row: Runner | null): Promise<StartState> {
    const own = row && startStateOf(row);
    if (own === "pulling") return own;
    const since = new Date(Date.now() - PULLING_FRESH_MS);
    if (await isImageOnItsWay(this.deps.db, since)) return "pulling";
    return own ?? "starting";
  }

  /**
   * A container that is running with a runner nobody hears from, for longer than one takes to connect
   * again. Counted from the start of the wait as well: an api that was away heard from nobody.
   */
  private isStuck(row: Runner | null, began: number): boolean {
    if (!row?.containerId) return false;
    const after = this.options.restartAfterMs ?? RESTART_AFTER_MS;
    const heard = row.lastSeenAt?.getTime() ?? 0;
    return Date.now() - Math.max(began, heard) > after;
  }

  private async say(workspaceId: string, row: Runner | null, state: StartState): Promise<void> {
    if (state === "failed") return;
    await this.deps.bus.publish(
      "runner.starting",
      { workspaceId, ...(row ? { runnerId: row.id } : {}), state },
      { actor: { type: "system" } },
    );
  }
}

/**
 * The runners the api can reach right now (spec §3.2): hosted runners registered by the supervisor,
 * local runners connected over /api/runner (task 1.3), and the in-process runner in laptop mode.
 * Every runner is a RunnerLink; the registry tracks heartbeats and publishes runner.* bus events.
 */
import type { Bus } from "@perch/bus";
import {
  type ListeningPort,
  mayPreview,
  type RunnerLink,
  type RunnerNotification,
} from "@perch/events";
import { ids, span } from "../telemetry/tracing.ts";
import type { HostedRunners } from "./hosted.ts";

export type RegisteredRunner = {
  link: RunnerLink;
  attachedAt: Date;
  lastHeartbeatAt: Date | null;
  load: { cpu?: number; memoryMb?: number };
  sessions: string[];
  /** The ports the runner last reported listening (ports.changed, task 1.5). */
  ports: ListeningPort[];
  /** The workspace a hosted runner belongs to; null for the laptop runner (every workspace). */
  workspaceId: string | null;
  /** Whose machine it is, and it serves nobody else; null for a hosted or in-process runner. */
  ownerUserId: string | null;
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Laptop mode's own runner, in this process: it has no row, so its id is not a row's uuid. */
export function isInProcess(link: RunnerLink): boolean {
  return !UUID.test(link.id);
}

/**
 * Every runner RPC is a span (spec §5.7 "OTel traces and cost per task"; task 3.22). It is wrapped
 * here rather than in `runnerCall` because "every RPC" has to mean every one: a project's setup and
 * a terminal take the link out of the registry and call it directly, and a helper only traces the
 * callers who remember to use it.
 *
 * The attributes are the call's ids and its method, never its parameters: an `fs.write` carries the
 * file it is writing, and a trace is not a place to keep one (§9.1's log rule).
 */
function traced(link: RunnerLink): RunnerLink {
  const wrapped: RunnerLink = {
    get id() {
      return link.id;
    },
    get info() {
      return link.info;
    },
    call: (method, params, options) => {
      const where = params as {
        workspace_id?: string;
        user_id?: string;
        project?: string;
        session_id?: string;
      };
      return span(
        `runner.${method}`,
        {
          "perch.runner_id": link.id,
          "rpc.method": method,
          ...ids({
            workspaceId: where.workspace_id,
            userId: where.user_id,
            projectId: where.project,
            sessionId: where.session_id,
          }),
        },
        () => link.call(method, params, options),
      );
    },
    onNotification: (handler) => link.onNotification(handler),
    close: () => link.close(),
  };
  // Optional by interface and checked for by presence (a tunnelled preview needs one), so the
  // wrapper has it exactly when the link does.
  if (link.openStream) wrapped.openStream = (token) => link.openStream?.(token) ?? never();
  return wrapped;
}

function never(): never {
  throw new Error("this runner stopped offering streams mid-call");
}

type Listener = (runner: RegisteredRunner, notification: RunnerNotification) => void;
type Entry = RegisteredRunner & { raw: RunnerLink; unsubscribe: () => void };

/** Hears of a runner's connections at once, before anything arrives on a new one (ADR-0213). */
export type RunnerWatcher = {
  attached: (link: RunnerLink) => void;
  detached: (runnerId: string) => void;
};

export class RunnerRegistry {
  private readonly runners = new Map<string, Entry>();
  private readonly listeners = new Set<Listener>();
  /** What this process listens on: on its own machine the runner sees Perch too. */
  private readonly own = new Set<number>();
  /** The ports each runner last told of, kept while it is away: a list it repeats on its return is not news. */
  private readonly told = new Map<string, Set<number>>();
  private readonly watchers = new Set<RunnerWatcher>();

  /** `hosted`: how to get a runner that is not here, on an instance with a supervisor to ask. */
  constructor(
    private readonly bus: Bus,
    readonly hosted?: HostedRunners,
  ) {}

  /** Says where Perch itself listens, once it does. */
  listening(port: number): void {
    this.own.add(port);
  }

  /** Whether a port on this runner's machine is Perch's own, which is nobody's preview. */
  isOwnPort(link: RunnerLink, port: number): boolean {
    return this.own.has(port) && isInProcess(link);
  }

  watch(watcher: RunnerWatcher): () => void {
    this.watchers.add(watcher);
    return () => this.watchers.delete(watcher);
  }

  attach(
    raw: RunnerLink,
    options: { workspaceId?: string | null; ownerUserId?: string | null } = {},
  ): RegisteredRunner {
    // A runner that registers again while its previous socket lingers replaces it: the old link
    // is closed here (its own teardown then finds a newer entry and leaves it be, ADR-0163).
    const previous = this.runners.get(raw.id);
    if (previous) {
      previous.unsubscribe();
      this.runners.delete(raw.id);
      void previous.link.close().catch(() => {});
    }
    const link = traced(raw);
    const entry: Entry = {
      raw,
      link,
      attachedAt: new Date(),
      lastHeartbeatAt: null,
      load: {},
      sessions: [],
      ports: [],
      workspaceId: options.workspaceId ?? null,
      ownerUserId: options.ownerUserId ?? null,
      unsubscribe: () => {},
    };
    entry.unsubscribe = link.onNotification((notification) => {
      for (const listener of this.listeners) listener(entry, notification);
      if (notification.method === "runner.heartbeat") {
        entry.lastHeartbeatAt = new Date();
        entry.load = notification.params.load;
        entry.sessions = notification.params.sessions;
      } else if (notification.method === "ports.changed") {
        const known = this.told.get(raw.id) ?? new Set();
        entry.ports = notification.params.ports;
        this.told.set(raw.id, new Set(entry.ports.map((p) => p.port)));
        // A new port is a preview candidate (spec §5.6). A runner without a workspace of its own says
        // whose each port is, and one that is nobody's is told to nobody.
        for (const one of notification.params.ports) {
          const { port, owner } = one;
          const workspaceId = entry.workspaceId ?? owner?.workspace_id;
          if (known.has(port) || this.isOwnPort(link, port)) continue;
          if (!workspaceId || !mayPreview(one, { workspaceId })) continue;
          const row = isInProcess(link) ? undefined : link.id;
          void this.bus
            .publish(
              "preview.port_detected",
              {
                workspaceId,
                ...(row ? { runnerId: row } : {}),
                ...(owner ? { projectId: owner.project } : {}),
                port,
              },
              { actor: { type: "runner", ...(row ? { id: row } : {}) } },
            )
            .catch(() => {});
        }
      }
    });
    this.runners.set(link.id, entry);
    for (const watcher of this.watchers) watcher.attached(link);
    return entry;
  }

  /** Hears what every runner says, the ones that are attached later included. */
  onNotification(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Removes a runner; with `only`, just when that is the link still registered under the id. */
  async detach(id: string, only?: RunnerLink): Promise<void> {
    const entry = this.runners.get(id);
    if (!entry) return;
    if (only && entry.raw !== only) return;
    entry.unsubscribe();
    this.runners.delete(id);
    for (const watcher of this.watchers) watcher.detached(id);
    await entry.link.close();
  }

  get(id: string): RegisteredRunner | undefined {
    return this.runners.get(id);
  }

  list(): RegisteredRunner[] {
    return [...this.runners.values()];
  }

  get size(): number {
    return this.runners.size;
  }

  /** Runners usable for a workspace: its own hosted runners plus every workspace-less (laptop) one. */
  forWorkspace(workspaceId: string): RegisteredRunner[] {
    return this.list().filter((r) => r.workspaceId === null || r.workspaceId === workspaceId);
  }

  /**
   * Of those, the ones that serve this member: a machine somebody connected serves only them. The
   * workspace's own come first, since what runs there is there for everybody.
   */
  forMember(workspaceId: string, userId: string): RegisteredRunner[] {
    return this.forWorkspace(workspaceId)
      .filter((r) => r.ownerUserId === null || r.ownerUserId === userId)
      .sort((a, b) => Number(a.ownerUserId !== null) - Number(b.ownerUserId !== null));
  }

  async closeAll(): Promise<void> {
    for (const id of [...this.runners.keys()]) await this.detach(id);
  }

  /** Where what happens to runners, and to what is on them, is said. */
  get events(): Bus {
    return this.bus;
  }
}

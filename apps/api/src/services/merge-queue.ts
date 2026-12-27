/**
 * The merge queue (spec §5.7 "merge queue with rebase, conflict detection, 'ask the agent to
 * resolve'"; task 3.15).
 *
 * Task 3.14 gave every work item its own worktree, so three agents can write three branches at
 * once without treading on each other. This is what happens next: the branches land one at a
 * time, each rebased onto what landed before it and each held to the project's own checks.
 *
 * Three things follow from "one at a time" and are the whole design:
 *
 * - **The queue is per project, and serial.** `claimNext` moves a row from waiting to landing in
 *   one update, so two api processes cannot both be landing. A project lands one branch at a
 *   time or the rebases are racing each other.
 * - **A failure is not the queue's problem to solve.** A branch that conflicts, or whose checks
 *   go red, is sent back to the agent that wrote it as a turn in its own session — which is what
 *   §5.7 means by "ask the agent to resolve". The queue moves on to the next branch rather than
 *   stopping.
 * - **The card is the surface.** One `queue_card` in the work item's thread, rewritten in place
 *   as the entry moves, so a thread reads as one queue rather than four notifications.
 *
 * And a branch is held to the checks or it does not land (ADR-0177): a project that has a check
 * command and nowhere to run it fails the entry rather than landing it unchecked, a branch that is
 * not there fails rather than being made from the base, and each entry runs as the person who
 * queued it. The queue also survives a restart: the api picks up what was waiting when it boots and
 * looks again on a timer, so a queue never waits on somebody queueing something else.
 *
 * What lands is what is committed, and what is still wanted (ADR-0202): a branch with work that is
 * not committed, or with nothing of its own, says so instead of landing; so does one whose agent is
 * still at it; and one whose item was cancelled, or that somebody took out, does not land.
 */
import type { Bus } from "@perch/bus";
import type {
  Db,
  DbHandle,
  MergeFailure,
  MergeQueueEntry,
  MessageBlock,
  Project,
  WorkItem,
} from "@perch/db";
import {
  execResultSchema,
  gitBranchResultSchema,
  gitMergeResultSchema,
  type RunnerLink,
  worktreeCreateResultSchema,
  worktreeStatusResultSchema,
} from "@perch/events";
import type { Logger } from "pino";
import type { ActorContext } from "../auth/authorize.ts";
import { isUniqueViolation, PerchError } from "../errors.ts";
import {
  cancelWaiting,
  claimNext,
  enqueue,
  getEntry,
  landing,
  listQueue,
  queuedProjects,
  staleLanding,
  updateEntry,
  waitingFor,
} from "../repos/merge.ts";
import { insertMessage, updateMessageBlocks } from "../repos/messages.ts";
import { findProject } from "../repos/projects.ts";
import { getSession, sessionsIn } from "../repos/sessions.ts";
import { getWorkItem } from "../repos/work.ts";
import { projectRunnerLink } from "./projects.ts";
import { runnerCall } from "./runners.ts";
import type { SessionService } from "./sessions.ts";
import { atWork, identifierOf, mustBeAccepted, type WorkService } from "./work.ts";

export type MergeQueueDeps = {
  db: DbHandle;
  bus: Bus;
  log: Logger;
  sessions: SessionService;
  /** The board: an item is moved, and handed back to an agent, through it. */
  work: Pick<WorkService, "moveTo" | "startSession" | "releaseIfOver">;
  registry: Parameters<typeof projectRunnerLink>[0]["registry"];
  queueCheckTimeoutMs?: number;
  /** How often a started queue looks for work nothing is moving (default a minute). */
  resumeEveryMs?: number;
};

/** How long a project's checks may take before the queue calls it a failure. */
const CHECK_TIMEOUT_MS = 15 * 60_000;
/** Beyond the checks' budget, how long a landing may go on before it counts as abandoned. */
const LANDING_GRACE_MS = 5 * 60_000;
/** How often the api looks for a queue that has work and nothing moving it. */
const RESUME_EVERY_MS = 60_000;
/** Who a system-initiated failure is attributed to. */
const SYSTEM: ActorContext = { actor: { type: "system" }, meta: {} };

/** The commands a project's `run` map might call its checks, in the order they are looked for. */
const CHECK_KEYS = ["check", "test", "ci", "verify"] as const;

export type QueueRequest = {
  project: Project;
  branch: string;
  userId: string;
  workItem?: WorkItem | undefined;
  sessionId?: string | undefined;
  base?: string | undefined;
  by: ActorContext;
};

export class MergeQueueService {
  /** Projects with a landing loop already running in this process. */
  private readonly running = new Set<string>();
  /** Resolves when nothing is landing, which is what the tests wait on. */
  private readonly idle: Array<() => void> = [];
  /** When this process started landing branches (`start()`); a landing claimed before is not ours. */
  private ownedSince: Date | null = null;

  constructor(private readonly deps: MergeQueueDeps) {}

  private get db(): Db {
    return this.deps.db.db;
  }

  /** The command this project calls its checks, if it has one (`.perch/project.json` `run`). */
  static checkCommand(project: Project): { key: string; command: string } | null {
    const run = project.config.run ?? {};
    for (const key of CHECK_KEYS) {
      const command = run[key];
      if (command) return { key, command };
    }
    return null;
  }

  /**
   * Put a branch in the queue. The same branch twice is the place it already had, and the unique
   * index is what says so to two presses at the same moment (ADR-0202).
   */
  async add(input: QueueRequest): Promise<MergeQueueEntry> {
    if (input.workItem) mustBeAccepted(input.workItem);
    const already = await waitingFor(this.db, input.project.id, input.branch);
    if (already) return already;
    let entry: MergeQueueEntry;
    try {
      entry = await enqueue(this.db, {
        workspaceId: input.project.workspaceId,
        projectId: input.project.id,
        branch: input.branch,
        base: input.base ?? input.project.defaultBranch,
        requestedBy: input.userId,
        ...(input.workItem ? { workItemId: input.workItem.id } : {}),
        ...(input.sessionId ? { sessionId: input.sessionId } : {}),
        ...(input.workItem?.threadRootId ? { threadRootId: input.workItem.threadRootId } : {}),
      });
    } catch (error) {
      if (!isUniqueViolation(error, "merge_queue_branch_idx")) throw error;
      const theirs = await waitingFor(this.db, input.project.id, input.branch);
      if (theirs) return theirs;
      throw PerchError.conflict("that branch was in the queue a moment ago; queue it again");
    }
    await this.deps.bus.publish(
      "merge.queued",
      {
        workspaceId: entry.workspaceId,
        projectId: entry.projectId,
        entryId: entry.id,
        branch: entry.branch,
        position: entry.position,
      },
      input.by,
    );
    await this.card(entry, input.project);
    this.pump(input.project.id);
    return entry;
  }

  /** Take a branch out before its turn. One that is landing, or over, is past that. */
  async cancel(entry: MergeQueueEntry, by: ActorContext): Promise<MergeQueueEntry> {
    const out = await cancelWaiting(this.db, entry.id);
    if (!out) {
      const now = await getEntry(this.db, entry.id);
      throw PerchError.conflict(`that branch is not waiting any more: it is ${now?.state}`, {
        state: now?.state,
      });
    }
    await this.takenOut(out, by);
    return out;
  }

  private async takenOut(entry: MergeQueueEntry, by: ActorContext): Promise<void> {
    await this.deps.bus.publish(
      "merge.cancelled",
      {
        workspaceId: entry.workspaceId,
        projectId: entry.projectId,
        entryId: entry.id,
        branch: entry.branch,
      },
      by,
    );
    const project = await findProject(this.db, entry.workspaceId, entry.projectId);
    if (project) await this.card(entry, project);
  }

  /**
   * Every project with a branch waiting or landing, pumped: what a restart left in the queue is
   * picked up without anybody queueing something else first (ADR-0177).
   */
  async resume(): Promise<void> {
    for (const projectId of await queuedProjects(this.db)) this.pump(projectId);
  }

  /**
   * Makes this process the one that lands branches (the api, or laptop mode — never the
   * supervisor or a backup). From here a landing claimed before now belongs to a process that is
   * gone, so it is released at once instead of after the lease; and the queue is looked at on a
   * timer, which is both how it resumes after a restart — a tick after boot, once the runners
   * have had a moment to reconnect — and how a lease that runs out later is released. Returns
   * the stop.
   */
  start(): () => void {
    this.ownedSince = new Date();
    const timer = setInterval(() => {
      void this.resume().catch((error: unknown) => {
        this.deps.log.error({ err: error }, "the merge queue could not be resumed");
      });
    }, this.deps.resumeEveryMs ?? RESUME_EVERY_MS);
    timer.unref?.();
    return () => clearInterval(timer);
  }

  queue(projectId: string, states?: readonly MergeQueueEntry["state"][]) {
    return listQueue(this.db, projectId, states);
  }

  entry(id: string) {
    return getEntry(this.db, id);
  }

  /** Waits until this project's queue has nothing left to land. */
  async settled(timeoutMs = 60_000): Promise<void> {
    const stop = Date.now() + timeoutMs;
    while (Date.now() < stop) {
      if (this.running.size === 0) return;
      await new Promise<void>((resolve) => {
        this.idle.push(resolve);
        setTimeout(resolve, 100);
      });
    }
  }

  /**
   * The landing loop, one per project. Started whenever something joins the queue (and by
   * `resume`), and stopped when the queue is empty, so an idle project costs nothing. It carries no
   * caller: each entry lands as the person who queued it (A-sm-15).
   */
  private pump(projectId: string): void {
    if (this.running.has(projectId)) return;
    this.running.add(projectId);
    void (async () => {
      try {
        // A landing older than the longest a check may run plus a margin was abandoned — by an
        // api that restarted, or a check that never answered — and is failed rather than waited
        // on for ever (ADR-0165). Anything nearer than that is still somebody's in-flight work,
        // unless it was claimed before this process became the one that lands: then the process
        // that claimed it is gone, and waiting out the lease only holds the queue (ADR-0177).
        const lease = (this.deps.queueCheckTimeoutMs ?? CHECK_TIMEOUT_MS) + LANDING_GRACE_MS;
        const before = Math.max(Date.now() - lease, this.ownedSince?.getTime() ?? 0);
        for (const stale of await staleLanding(this.db, projectId, new Date(before))) {
          await this.failed(
            stale,
            "runner",
            "the landing was interrupted and never finished; queue the branch again",
            SYSTEM,
          );
          await this.letGo(stale);
        }
        for (;;) {
          if (await landing(this.db, projectId)) return;
          const entry = await claimNext(this.db, projectId);
          if (!entry) return;
          await this.land(entry);
          await this.letGo(entry);
        }
      } catch (error) {
        this.deps.log.error({ err: error, projectId }, "the merge queue stopped");
      } finally {
        this.running.delete(projectId);
        for (const wake of this.idle.splice(0)) wake();
      }
    })();
  }

  /** Whoever closed the item while its branch was landing is waiting for its directory to go. */
  private async letGo(entry: MergeQueueEntry): Promise<void> {
    if (!entry.workItemId) return;
    try {
      await this.deps.work.releaseIfOver(entry.workItemId);
    } catch (error) {
      this.deps.log.warn({ err: error, entryId: entry.id }, "a worktree was not given back");
    }
  }

  /** One branch: rebase it onto the base, run the checks, land it. Any of the three can say no. */
  private async land(entry: MergeQueueEntry): Promise<void> {
    const by = SYSTEM;
    const project = await findProject(this.db, entry.workspaceId, entry.projectId);
    if (!project) {
      await this.failed(entry, "runner", "the project is gone", by);
      return;
    }
    // Whoever queued it is who it runs as — their runner access, their shell — not whoever
    // happened to start the loop it landed in (A-sm-15). A row from before `requested_by` was
    // kept falls back to the project's creator.
    const userId = entry.requestedBy ?? project.createdBy;
    if (!userId) {
      await this.failed(entry, "runner", "nobody is left to land it as; queue it again", by);
      return;
    }
    if (!(await this.wanted(entry, by))) return;
    await this.deps.bus.publish(
      "merge.landing",
      {
        workspaceId: entry.workspaceId,
        projectId: entry.projectId,
        entryId: entry.id,
        branch: entry.branch,
      },
      by,
    );
    await this.card(entry, project, "landing");

    let link: RunnerLink;
    try {
      link = await projectRunnerLink(
        { db: this.db, registry: this.deps.registry },
        project,
        userId,
      );
    } catch (error) {
      await this.failed(entry, "runner", message(error), by);
      return;
    }

    // The branch has to be there already. The queue lands branches; it never makes them, and a
    // mistyped name made from the base would pass its checks and "land" nothing (A-sm-09).
    let branches: { current: string | null; branches: string[] };
    try {
      const raw = await runnerCall(link, "git.branch", {
        workspace_id: entry.workspaceId,
        user_id: userId,
        project: project.id,
      });
      branches = gitBranchResultSchema.parse(raw);
    } catch (error) {
      await this.failed(entry, "runner", message(error), by);
      return;
    }
    for (const name of [entry.branch, entry.base]) {
      if (!branches.branches.includes(name)) {
        await this.failed(entry, "runner", `no such branch: \`${name}\``, by);
        return;
      }
    }

    // What lands is what is committed. Files in the branch's checkout that are not would pass the
    // checks and stay behind, and a checkout that has gone on to another branch would have the
    // checks run on that one.
    let made = false;
    try {
      const raw = await runnerCall(link, "worktree.status", {
        workspace_id: entry.workspaceId,
        user_id: userId,
        project: project.id,
        branch: entry.branch,
      });
      const status = worktreeStatusResultSchema.parse(raw);
      made = status.path === null;
      if (status.path && status.branch !== entry.branch) {
        const now = status.branch ? `on \`${status.branch}\`` : "on no branch";
        await this.failed(
          entry,
          "runner",
          `the worktree of \`${entry.branch}\` is ${now} now, so what is in it would not land`,
          by,
        );
        return;
      }
      if (status.changed > 0) {
        const more = status.changed > 5 ? ` and ${status.changed - 5} more` : "";
        await this.failed(
          entry,
          "runner",
          `there is work on \`${entry.branch}\` that is not committed, and only what is committed lands: ${status.files.slice(0, 5).join(", ")}${more}. Commit it, or have \`.gitignore\` name it if it is what the checks leave behind, and queue the branch again`,
          by,
        );
        return;
      }
    } catch (error) {
      // A runner from before there was such a question lands as it did.
      if (!(error instanceof PerchError && error.details?.reason === "method_not_found")) {
        await this.failed(entry, "runner", message(error), by);
        return;
      }
    }

    // The checks first, on the branch as it stands: a branch that is already broken should not
    // move the base at all, and rebasing it first would only tell us about the merge.
    const checks = MergeQueueService.checkCommand(project);
    if (checks) {
      // A project with checks holds every branch to them. No directory to run them in is a
      // branch that does not land, never one that lands unchecked (X-spec-04, A-sm-08).
      if (branches.current === entry.branch) {
        await this.failed(
          entry,
          "runner",
          `\`${entry.branch}\` is checked out in the project directory, so its checks have nowhere of their own to run; check out another branch there and queue it again`,
          by,
        );
        return;
      }
      let passed = false;
      try {
        passed = await this.check(entry, project, link, userId, checks.command, by);
      } finally {
        if (made) await this.giveBack(entry, link, userId);
      }
      if (!passed) return;
      // The checks may have taken a quarter of an hour, and somebody may have changed their mind.
      if (!(await this.wanted(entry, by))) return;
    }

    try {
      const raw = await runnerCall(link, "git.merge", {
        workspace_id: entry.workspaceId,
        user_id: userId,
        project: project.id,
        branch: entry.branch,
        into: entry.base,
        rebase: true,
      });
      const result = gitMergeResultSchema.parse(raw);
      if (!result.merged) {
        await this.failed(
          entry,
          result.conflict ? "conflict" : "runner",
          result.reason ?? "it would not land",
          by,
        );
        return;
      }
      await this.landed(entry, project, result.head ?? "", by);
    } catch (error) {
      await this.failed(entry, "runner", message(error), by);
    }
  }

  /**
   * Whether a claimed branch is still to land. An item somebody has cancelled takes its branch with
   * it; and while an agent has a round going in the branch's worktree, what is on the branch is half
   * of something.
   */
  private async wanted(entry: MergeQueueEntry, by: ActorContext): Promise<boolean> {
    const item = entry.workItemId ? await getWorkItem(this.db, entry.workItemId) : null;
    if (item?.state === "cancelled") {
      const out = await updateEntry(this.db, entry.id, {
        state: "cancelled",
        finishedAt: new Date(),
      });
      await this.takenOut(out ?? entry, by);
      return false;
    }
    const there = await sessionsIn(this.db, entry.projectId, entry.branch);
    if (there.some((one) => atWork(this.deps.sessions, one))) {
      await this.failed(
        entry,
        "runner",
        `an agent is still working on \`${entry.branch}\`; queue it again when it has finished`,
        by,
        // Where the item is, is that agent's to say.
        { moves: false },
      );
      return false;
    }
    return true;
  }

  /** The project's checks on the branch as it stands. False once the entry has been failed. */
  private async check(
    entry: MergeQueueEntry,
    project: Project,
    link: RunnerLink,
    userId: string,
    command: string,
    by: ActorContext,
  ): Promise<boolean> {
    let worktree: string;
    try {
      worktree = await this.worktreeOf(link, project, entry, userId);
    } catch (error) {
      await this.failed(entry, "runner", `its checks could not run: ${message(error)}`, by);
      return false;
    }
    try {
      const raw = await runnerCall(link, "exec", {
        workspace_id: entry.workspaceId,
        user_id: userId,
        command,
        cwd: worktree,
        timeout: this.deps.queueCheckTimeoutMs ?? CHECK_TIMEOUT_MS,
      });
      const result = execResultSchema.parse(raw);
      if (result.exitCode !== 0) {
        await updateEntry(this.db, entry.id, {
          checks: {
            command,
            exitCode: result.exitCode,
            output: tail(`${result.stdout}\n${result.stderr}`),
          },
        });
        await this.failed(
          entry,
          "checks",
          result.timedOut
            ? `\`${command}\` ran out of time`
            : `\`${command}\` exited ${result.exitCode}\n\n${tail(result.stderr || result.stdout)}`,
          by,
        );
        return false;
      }
      await updateEntry(this.db, entry.id, {
        checks: { command, exitCode: 0, output: tail(result.stdout) },
      });
      return true;
    } catch (error) {
      await this.failed(entry, "runner", message(error), by);
      return false;
    }
  }

  /**
   * The worktree the queue made to run the checks in, given back: git checks a branch out once, so
   * while it stands nobody can open the branch in the project's directory. All that is in it beside
   * the branch is what the checks left there. Unless an agent has been given it meanwhile, which the
   * one that was just asked to fix the branch has: then what is there may be that agent's, also when
   * it has finished by now.
   */
  private async giveBack(entry: MergeQueueEntry, link: RunnerLink, userId: string): Promise<void> {
    try {
      const since = entry.startedAt ?? entry.createdAt;
      const given = await sessionsIn(this.db, entry.projectId, entry.branch, since);
      if (given.length > 0) return;
      await runnerCall(link, "worktree.remove", {
        workspace_id: entry.workspaceId,
        user_id: userId,
        project: entry.projectId,
        branch: entry.branch,
        discard: true,
      });
    } catch (error) {
      this.deps.log.warn(
        { err: error, entryId: entry.id, branch: entry.branch },
        "the worktree a branch was checked in could not be given back",
      );
    }
  }

  /**
   * The directory the checks run in: the branch's own worktree. `worktree.create` hands back
   * where a branch already is rather than making a second one, so this is a lookup that makes one
   * the first time. The branch is known to exist by now, so no base is passed: nothing here makes
   * a branch. It throws when there is no directory to give, and the caller fails the entry.
   */
  private async worktreeOf(
    link: RunnerLink,
    project: Project,
    entry: MergeQueueEntry,
    userId: string,
  ): Promise<string> {
    const raw = await runnerCall(link, "worktree.create", {
      workspace_id: entry.workspaceId,
      user_id: userId,
      project: project.id,
      branch: entry.branch,
    });
    return worktreeCreateResultSchema.parse(raw).path;
  }

  private async landed(
    entry: MergeQueueEntry,
    project: Project,
    head: string,
    by: ActorContext,
  ): Promise<void> {
    const done = await updateEntry(this.db, entry.id, {
      state: "landed",
      head,
      finishedAt: new Date(),
      failure: null,
      detail: null,
    });
    await this.deps.bus.publish(
      "merge.landed",
      {
        workspaceId: entry.workspaceId,
        projectId: entry.projectId,
        entryId: entry.id,
        branch: entry.branch,
        head,
      },
      by,
    );
    await this.card(done ?? entry, project);
    // What landed is done being worked on: the item goes to review with nobody to review the
    // branch itself any more (spec §4's states; the person still says `done`).
    if (entry.workItemId) await this.deps.work.moveTo(entry.workItemId, "in_review", by);
  }

  /**
   * A branch that did not land, and the agent that wrote it asked to fix it (spec §5.7 "ask the
   * agent to resolve") when a fix is the agent's to make — a conflict or red checks. The card says
   * whether it was; when it was not, and for a runner that could not do its part, the card is what
   * somebody reads.
   */
  private async failed(
    entry: MergeQueueEntry,
    failure: MergeFailure,
    detail: string,
    by: ActorContext,
    options: { moves?: boolean } = {},
  ): Promise<void> {
    const done = await updateEntry(this.db, entry.id, {
      state: "failed",
      failure,
      detail: tail(detail),
      finishedAt: new Date(),
    });
    await this.deps.bus.publish(
      "merge.failed",
      {
        workspaceId: entry.workspaceId,
        projectId: entry.projectId,
        entryId: entry.id,
        branch: entry.branch,
        failure,
      },
      by,
    );
    const project = await findProject(this.db, entry.workspaceId, entry.projectId);
    if (project) await this.card(done ?? entry, project);
    if (entry.workItemId && options.moves !== false) {
      await this.deps.work.moveTo(entry.workItemId, "needs_you", by);
    }
    const sessionId = await this.askAgent(done ?? entry, failure, detail);
    if (!sessionId) return;
    const told = await updateEntry(this.db, entry.id, { sessionId });
    if (project) await this.card(told ?? done ?? entry, project, "failed", { asked: true });
  }

  /**
   * Asks for a fix, and answers with the session that was asked, or null. That is the one that wrote
   * the branch while it is open. An item's session is over by the time its branch is queued — it
   * settles when its round does (ADR-0133) — so then it is a new one on the same item, engine and
   * branch, which has to be told what the work was as well as what broke.
   */
  private async askAgent(
    entry: MergeQueueEntry,
    failure: MergeFailure,
    detail: string,
  ): Promise<string | null> {
    if (!entry.sessionId) return null;
    // A runner failure (no worktree, no such branch, an interrupted landing) is nothing the agent
    // wrote, and telling it "the project's checks failed" would be untrue.
    if (failure !== "conflict" && failure !== "checks") return null;
    const session = await getSession(this.db, entry.sessionId);
    if (!session) return null;
    // The turn runs with the session owner's logins, and what it says is what a branch's own checks
    // printed. Only the owner queueing it asks for that; for anybody else the card and the board
    // say it did not land, and the owner decides (ADR-0196).
    if (session.userId !== entry.requestedBy) return null;
    const ask =
      failure === "conflict"
        ? `Your branch \`${entry.branch}\` will not rebase onto \`${entry.base}\`. Rebase it, resolve the conflict and commit.\n\n${detail}`
        : `The project's checks failed on \`${entry.branch}\`, so it did not land. Fix what broke and commit.\n\n${detail}`;
    try {
      if (session.status !== "ended") {
        await this.deps.sessions.sendTurn(session, session.userId, { text: ask }, { by: SYSTEM });
        return session.id;
      }
      const item = entry.workItemId ? await getWorkItem(this.db, entry.workItemId) : null;
      // A branch with no item has nowhere for an answer to show; somebody who has closed the item
      // has said that nothing more is to be done.
      if (!item || item.state === "done" || item.state === "cancelled") return null;
      const started = await this.deps.work.startSession(item, {
        userId: session.userId,
        engine: session.engine,
        branch: entry.branch,
        prompt:
          `${ask}\n\nWhat the branch is for: ${item.title}\n\n${item.description.text}`.trim(),
        by: SYSTEM,
      });
      return started.sessionId;
    } catch (error) {
      this.deps.log.warn(
        { err: error, sessionId: entry.sessionId, entryId: entry.id },
        "the agent could not be asked to fix its branch",
      );
      return null;
    }
  }

  /**
   * One card per entry, in the work item's thread, rewritten in place as it moves — the same
   * `updateMessageBlocks` path a streaming reply uses, so a thread reads as one queue.
   */
  private async card(
    entry: MergeQueueEntry,
    project: Project,
    state: MergeQueueEntry["state"] = entry.state,
    said: { asked?: true } = {},
  ): Promise<void> {
    if (!entry.threadRootId) return;
    const item = entry.workItemId ? await getWorkItem(this.db, entry.workItemId) : null;
    const block: MessageBlock = {
      type: "queue_card",
      branch: entry.branch,
      base: entry.base,
      state,
      position: entry.position,
      ...(item ? { identifier: identifierOf(project.key, item.number) } : {}),
      ...(entry.failure ? { failure: entry.failure } : {}),
      ...(entry.detail ? { detail: entry.detail } : {}),
      ...(entry.head ? { head: entry.head } : {}),
      ...(entry.checks?.command ? { checks: entry.checks.command } : {}),
      ...said,
    };

    const { getMessage } = await import("../repos/messages.ts");
    if (entry.cardMessageId) {
      const card = await getMessage(this.db, entry.cardMessageId);
      // No edit history on a card nobody wrote: the queue is rewriting its own status line.
      if (card) {
        await updateMessageBlocks(this.db, card, [block], {
          type: "system",
          id: entry.id,
          history: false,
        });
      }
      return;
    }
    const root = await getMessage(this.db, entry.threadRootId);
    if (!root) return;
    const message = await insertMessage(this.db, {
      workspaceId: entry.workspaceId,
      channelId: root.channelId,
      authorType: "system",
      authorId: entry.requestedBy ?? entry.id,
      blocks: [block],
      threadRootId: entry.threadRootId,
    });
    await updateEntry(this.db, entry.id, { cardMessageId: message.id });
  }
}

function message(error: unknown): string {
  if (error instanceof PerchError) return error.message;
  return error instanceof Error ? error.message : String(error);
}

/** Enough of a command's output for a card and a turn, from the end where the failure is. */
function tail(text: string, max = 4_000): string {
  const trimmed = text.trim();
  return trimmed.length <= max ? trimmed : `…${trimmed.slice(trimmed.length - max)}`;
}

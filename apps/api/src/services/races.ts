/**
 * Race mode (spec §5.7 "same task on two engines/models side by side; compare diffs, cost,
 * preflight; pick a winner"; task 3.16).
 *
 * The same question, asked of several engines at once, each in a worktree of its own. What comes
 * back is not one answer but a comparison — what each one changed, what it cost, and what the
 * project's checks made of it — and then somebody picks, or the checks do.
 *
 * Almost none of this is new machinery. An entrant is an ordinary session in an ordinary worktree
 * (task 3.14), the checks are the merge queue's checks (task 3.15), and the winner lands through
 * the queue like any other branch. What a race adds is the bookkeeping and the decision.
 *
 * An engine stops when the work is done and commits nothing, so what it left in its worktree is put
 * on its branch before anything is measured, landed or given back (ADR-0203). A branch is what the
 * queue lands, and what stays of an entrant that lost.
 */
import type { Bus } from "@perch/bus";
import type {
  CodingSession,
  Db,
  DbHandle,
  MessageBlock,
  NewRaceEntrant,
  Project,
  Race,
  RaceEntrant,
  WorkItem,
} from "@perch/db";
import { errorText } from "@perch/db";
import { execResultSchema, type RunnerLink, worktreeCreateResultSchema } from "@perch/events";
import type { Logger } from "pino";
import type { ActorContext } from "../auth/authorize.ts";
import { PerchError } from "../errors.ts";
import { getMessage } from "../repos/messages.ts";
import { findProject } from "../repos/projects.ts";
import {
  anyRunning,
  claimCancel,
  claimDecision,
  entrantForSession,
  finishEntrant,
  getEntrant,
  getRace,
  insertEntrant,
  insertRace,
  listEntrants,
  listRaces,
  reopenRace,
  unsettledRaces,
  updateEntrant,
  updateRace,
} from "../repos/races.ts";
import { getSession, sessionsInWorktree } from "../repos/sessions.ts";
import { getWorkItem } from "../repos/work.ts";
import { type CardDeps, postCard, redrawCard } from "./cards.ts";
import { MergeQueueService } from "./merge-queue.ts";
import type { PolicyService } from "./policy.ts";
import { projectRunnerLink } from "./projects.ts";
import { runnerCall } from "./runners.ts";
import type { SessionService } from "./sessions.ts";
import { commitWork, type Work } from "./ship.ts";
import { branchOf, identifierOf, mustBeAccepted, releaseWorktrees } from "./work.ts";

export type RaceDeps = {
  db: DbHandle;
  bus: Bus;
  log: Logger;
  sessions: SessionService;
  mergeQueue: MergeQueueService;
  /** The secret scan every commit goes through (task 2.12). */
  policy: Pick<PolicyService, "secretsIn" | "violated">;
  registry: Parameters<typeof projectRunnerLink>[0]["registry"];
  raceCheckTimeoutMs?: number;
  /** How often a race that nothing is moving is looked at (default a minute). */
  resumeEveryMs?: number;
};

/** One entrant, as it is asked for. */
export type Runner = { engine: string; agent?: string | undefined };

export type StartRace = {
  project: Project;
  prompt: string;
  runners: Runner[];
  userId: string;
  workItem?: WorkItem | undefined;
  by: ActorContext;
};

const CHECK_TIMEOUT_MS = 10 * 60_000;
const RESUME_EVERY_MS = 60_000;
/** Puts a directory back to its last commit. */
const AS_COMMITTED = "git reset -q --hard && git clean -fdq";
/** Who a race's own steps are by. */
const SYSTEM: ActorContext = { actor: { type: "system" }, meta: {} };

type EntrantPatch = Partial<Omit<NewRaceEntrant, "id" | "raceId">>;

/** The branch one entrant works on: the item's branch with the engine on the end. */
export function entrantBranch(base: string, engine: string, agent?: string | null): string {
  const who = [engine, agent].filter(Boolean).join("-").toLowerCase();
  return `${base}/${who.replace(/[^a-z0-9._-]+/g, "-")}`;
}

/**
 * Whether what this entrant did is on its branch: it was put there when it was measured. An entrant
 * measured before that was done has no number of files, however little it changed.
 */
function isKept(entrant: RaceEntrant): boolean {
  return entrant.state === "finished" && entrant.filesChanged !== null;
}

export class RaceService {
  /** Races whose entrants are still being given their sessions in this process. */
  private readonly starting = new Set<string>();
  /** Entrants being committed and measured in this process; their directories are in use. */
  private readonly measuring = new Set<string>();
  /** Races whose decision is being carried out in this process. */
  private readonly deciding = new Set<string>();
  /** When this process took races over (`recover()`); what was in flight before then is nobody's. */
  private ownedSince: Date | null = null;

  constructor(private readonly deps: RaceDeps) {}

  private get db(): Db {
    return this.deps.db.db;
  }

  private get cards(): CardDeps {
    return { db: this.db, bus: this.deps.bus };
  }

  /**
   * Start one, with a session per runner. Every entrant is asked the same words — a race is only
   * fair if the ask is the same — and each gets its own worktree, so what they write cannot
   * collide.
   */
  async start(input: StartRace): Promise<{ race: Race; entrants: RaceEntrant[] }> {
    if (input.workItem) mustBeAccepted(input.workItem);
    if (input.runners.length < 2) {
      throw PerchError.validation("a race needs at least two engines to be a race");
    }
    if (input.runners.length > 8) throw PerchError.validation("eight engines is enough");
    // An entrant is its branch, and a branch is its engine and agent — so the same pair twice is
    // two entrants in one worktree, which is not a race and cannot be made into one.
    const seen = new Set<string>();
    for (const runner of input.runners) {
      const key = `${runner.engine}:${runner.agent ?? ""}`;
      if (seen.has(key)) {
        throw PerchError.validation("an engine can only enter a race once", {
          engine: runner.engine,
          ...(runner.agent ? { agent: runner.agent } : {}),
        });
      }
      seen.add(key);
    }
    const prompt = input.prompt.trim();
    if (!prompt) throw PerchError.validation("say what they are all being asked");
    // Its branches are named after the item, and deciding the race moves it on this project's board.
    if (input.workItem && input.workItem.projectId !== input.project.id) {
      throw PerchError.notFound("work item");
    }

    const race = await insertRace(this.db, {
      workspaceId: input.project.workspaceId,
      projectId: input.project.id,
      prompt,
      createdBy: input.userId,
      ...(input.workItem ? { workItemId: input.workItem.id } : {}),
      ...(input.workItem?.threadRootId ? { threadRootId: input.workItem.threadRootId } : {}),
    });

    // The end of the id, not its start: a UUIDv7 starts with the time, so two races begun in the
    // same minute would share their branches and worktrees. An item's races carry it too: a second
    // race would work on the first one's branches, and git takes no `perch/key-1/engine` beside the
    // `perch/key-1` the item's own session works on.
    const own = race.id.slice(-8);
    const stem = input.workItem
      ? `${branchOf(input.project.key, input.workItem.number)}-${own}`
      : `perch/race-${own}`;
    // Every entrant's row goes in before any of them is asked anything, because a round can
    // finish inside `sendTurn` — a fast engine, a cached answer — and two things go wrong if it
    // does. An entrant with no row yet cannot be found when its session ends, so it never
    // finishes; and a race whose other entrants do not exist yet looks over after the first one.
    const rows: RaceEntrant[] = [];
    for (const runner of input.runners) {
      rows.push(
        await insertEntrant(this.db, {
          raceId: race.id,
          branch: entrantBranch(stem, runner.engine, runner.agent),
          engine: runner.engine,
          ...(runner.agent ? { agent: runner.agent } : {}),
        }),
      );
    }

    this.starting.add(race.id);
    try {
      await this.enter(race, rows, input, prompt);
    } finally {
      this.starting.delete(race.id);
    }
    await this.card(race);
    // An entrant that could not start does not hold the race up.
    if (!(await anyRunning(this.db, race.id))) await this.maybeDecide(race.id, input.userId);
    return {
      race: (await getRace(this.db, race.id)) ?? race,
      entrants: await listEntrants(this.db, race.id),
    };
  }

  /** Gives every entrant its session and asks them all the same thing. */
  private async enter(
    race: Race,
    rows: readonly RaceEntrant[],
    input: StartRace,
    prompt: string,
  ): Promise<void> {
    await this.deps.bus.publish(
      "race.started",
      {
        workspaceId: race.workspaceId,
        projectId: race.projectId,
        raceId: race.id,
        entrants: rows.length,
      },
      input.by,
    );
    await this.card(race);

    for (const [index, runner] of input.runners.entries()) {
      const entrant = rows[index];
      if (!entrant) continue;
      try {
        const session = await this.deps.sessions.create({
          project: input.project,
          userId: input.userId,
          by: input.by,
          engine: runner.engine,
          worktree: entrant.branch,
          // An entrant is nobody's conversation: its round ending is what gets it measured and
          // compared, so it has to end rather than sit idle waiting for a turn (ADR-0133).
          unattended: true,
          title: `${runner.engine} · ${prompt.slice(0, 60)}`,
          ...(runner.agent ? { agent: runner.agent } : {}),
          ...(input.workItem ? { workItemId: input.workItem.id } : {}),
        });
        // The session id before the turn, not after: what finds this entrant when its session
        // ends is the id, and the round can be over before `sendTurn` returns.
        await updateEntrant(this.db, entrant.id, { sessionId: session.id });
        await this.deps.sessions.sendTurn(
          session,
          input.userId,
          { text: prompt },
          { by: input.by },
        );
      } catch (error) {
        // One engine being unavailable is not the race failing: it is that entrant failing, which
        // is a result and belongs on the card with the others.
        await finishEntrant(this.db, entrant.id, {
          state: "failed",
          detail: errorText(error),
          finishedAt: new Date(),
        });
      }
    }
  }

  race(id: string) {
    return getRace(this.db, id);
  }

  entrants(raceId: string) {
    return listEntrants(this.db, raceId);
  }

  races(projectId: string, workItemId?: string) {
    return listRaces(this.db, projectId, workItemId);
  }

  /**
   * A person's decision (spec §5.7 "pick a winner"). The winner's branch goes to the merge queue
   * and every other entrant's worktree is given back — one diff applied, the rest discarded. Only
   * an entrant that has finished can win: one still working has no answer yet, and one that failed
   * has none, and picking either would give up the ones that do.
   */
  async pick(
    entrantId: string,
    input: { userId: string; by: ActorContext },
  ): Promise<{ race: Race; winner: RaceEntrant }> {
    const winner = await getEntrant(this.db, entrantId);
    if (!winner) throw PerchError.notFound("entrant");
    const race = await getRace(this.db, winner.raceId);
    if (!race) throw PerchError.notFound("race");
    if (race.state === "decided") throw PerchError.conflict("that race already has a winner");
    if (race.state === "cancelled") throw PerchError.conflict("that race was called off");
    if (winner.state !== "finished") {
      throw PerchError.conflict(
        winner.state === "failed"
          ? `${winner.engine} failed, so it has nothing to land; pick one that finished`
          : `${winner.engine} is still working; pick it once it has finished`,
        { state: winner.state },
      );
    }
    return this.decide(race, winner, "person", input.userId, input.by);
  }

  /**
   * A race nobody is waiting for any more: whoever is still working is stopped, and every directory
   * is given back. The branches stay, as a loser's do.
   */
  async cancel(raceId: string, by: ActorContext): Promise<Race> {
    const race = await getRace(this.db, raceId);
    if (!race) throw PerchError.notFound("race");
    const over = await this.callOff(race, by);
    if (!over) throw PerchError.conflict("that race is over already");
    return over;
  }

  /** The bus half: an entrant's session ending is that entrant finishing. */
  watch(): () => void {
    return this.deps.bus.subscribe("session.status", (event) => {
      if (event.payload.status !== "ended" && event.payload.status !== "error") return;
      void this.finished(event.payload.sessionId).catch((error: unknown) => {
        this.deps.log.error({ err: error }, "a race entrant could not be finished");
      });
    });
  }

  /**
   * Makes this process the one that sees races through: now, for what a restart left behind, and on
   * a timer, for an entrant whose runner was away when its session ended (ADR-0177 does the same
   * for the merge queue). Returns the stop.
   */
  recover(): () => void {
    this.ownedSince = new Date();
    const look = () => {
      void this.resume().catch((error: unknown) => {
        this.deps.log.error({ err: error }, "the races could not be resumed");
      });
    };
    look();
    const timer = setInterval(look, this.deps.resumeEveryMs ?? RESUME_EVERY_MS);
    timer.unref?.();
    return () => clearInterval(timer);
  }

  /** Every race that nothing is moving, moved: a race moves on what its sessions say, once. */
  async resume(): Promise<void> {
    for (const race of await unsettledRaces(this.db)) {
      if (this.starting.has(race.id) || this.deciding.has(race.id)) continue;
      try {
        if (race.state === "decided") await this.carryOut(race, SYSTEM, { again: true });
        else await this.catchUp(race);
      } catch (error) {
        this.deps.log.warn({ err: error, raceId: race.id }, "a race could not be resumed");
      }
    }
  }

  private async catchUp(race: Race): Promise<void> {
    for (const entrant of await listEntrants(this.db, race.id)) {
      if (entrant.state !== "running" || this.measuring.has(entrant.id)) continue;
      const session = entrant.sessionId ? await getSession(this.db, entrant.sessionId) : null;
      if (session?.status === "ended" || session?.status === "error") {
        await this.finished(session.id);
        continue;
      }
      // Being asked, or between two rounds, when the process that was doing it stopped. One this
      // process has in hand has been touched since it started.
      const since = this.ownedSince;
      if (!since) continue;
      if (!session && entrant.updatedAt < since) {
        await finishEntrant(this.db, entrant.id, {
          state: "failed",
          detail: "interrupted by a restart",
          finishedAt: new Date(),
        });
        await this.card(race);
      } else if (session?.status === "idle" && session.updatedAt < since) {
        await this.deps.sessions.settle(session);
      }
    }
    if (!(await anyRunning(this.db, race.id))) {
      await this.maybeDecide(race.id, race.createdBy ?? "");
    }
  }

  private async finished(sessionId: string): Promise<void> {
    const entrant = await entrantForSession(this.db, sessionId);
    if (!entrant || this.measuring.has(entrant.id)) return;
    const race = await getRace(this.db, entrant.raceId);
    const session = await getSession(this.db, sessionId);
    if (!race || !session) return;
    if (entrant.state === "discarded") {
      // Discarded while its round was still going: the round was cancelled, and now that it has
      // ended its worktree can go (A-sm-24).
      await this.giveBack(race, entrant, session.id);
      return;
    }
    if (entrant.state !== "running" || race.state !== "running") return;
    // Asked again: the bus and the timer can both have come this far for the same one.
    if (this.measuring.has(entrant.id)) return;

    let came: EntrantPatch | null;
    this.measuring.add(entrant.id);
    try {
      came = await this.measure(race, entrant, session);
    } finally {
      this.measuring.delete(entrant.id);
    }
    // No runner to ask just now. It is still running as far as anybody knows, and looked at again.
    if (!came) return;
    if (!(await finishEntrant(this.db, entrant.id, came))) {
      // Decided or called off while the checks ran: that is what became of it, and only its
      // directory was left for now.
      const now = await getEntrant(this.db, entrant.id);
      if (now?.state === "discarded") await this.giveBack(race, entrant, session.id);
      return;
    }
    await this.deps.bus.publish(
      "race.entrant_finished",
      {
        workspaceId: race.workspaceId,
        projectId: race.projectId,
        raceId: race.id,
        entrantId: entrant.id,
        engine: entrant.engine,
        state: came.state ?? "finished",
      },
      SYSTEM,
    );
    await this.card(race);
    if (!(await anyRunning(this.db, race.id))) await this.maybeDecide(race.id, session.userId);
  }

  /**
   * What an entrant left in its worktree, on its branch (ADR-0203): read for secrets like any
   * commit, and by the engine that wrote it.
   */
  private commit(
    project: Project,
    link: RunnerLink,
    race: Race,
    entrant: RaceEntrant,
    userId: string,
  ): Promise<Work> {
    const who = [entrant.engine, entrant.agent].filter(Boolean).join(" ");
    const [asked = ""] = race.prompt.split("\n");
    return commitWork(
      { policy: this.deps.policy },
      {
        project,
        link,
        userId,
        branch: entrant.branch,
        author: {
          name: who.replace(/[^\w .-]+/g, " ").trim() || "An engine",
          email: `${who.toLowerCase().replace(/[^a-z0-9]+/g, "-")}@engines.perch.local`,
        },
        message: `${asked.length > 72 ? `${asked.slice(0, 71)}…` : asked}\n\nBy ${who}, in a race.`,
        by: SYSTEM,
      },
    );
  }

  /** The same, for an entrant that is being let go of. Returns why it could not be, when it could not. */
  private async keep(race: Race, entrant: RaceEntrant): Promise<string | null> {
    try {
      const project = await findProject(this.db, race.workspaceId, race.projectId);
      const session = entrant.sessionId ? await getSession(this.db, entrant.sessionId) : null;
      if (!project || !session) return "its session is gone";
      const link = await this.linkTo(project, session.userId);
      return (await this.commit(project, link, race, entrant, session.userId)).refused;
    } catch (error) {
      return errorText(error);
    }
  }

  private linkTo(project: Project, userId: string): Promise<RunnerLink> {
    return projectRunnerLink({ db: this.db, registry: this.deps.registry }, project, userId);
  }

  /**
   * An entrant's directory, given back to the runner once what is in it is on its branch, which
   * stays. One that cannot be committed is kept, because it is the only place that work is; what
   * the checks left behind after the commit is nobody's work. One still mid-round is stopped first,
   * and its directory goes when that round has `ended` — never from under an agent that is still
   * writing in it (A-sm-24). `entrant` is the row from before it was discarded.
   */
  private async giveBack(race: Race, entrant: RaceEntrant, ended?: string): Promise<void> {
    if (this.measuring.has(entrant.id) || !entrant.sessionId) return;
    const session = await getSession(this.db, entrant.sessionId);
    if (!session?.worktree) return;
    const going =
      session.id !== ended &&
      (this.deps.sessions.running(session.id) ||
        session.status === "running" ||
        session.status === "needs_you");
    if (!going && !isKept(entrant)) {
      const refused = await this.keep(race, entrant);
      if (refused) {
        this.deps.log.warn(
          { raceId: race.id, entrantId: entrant.id, worktree: session.worktree, refused },
          "an entrant's directory stays: its work is not on its branch",
        );
        if (!entrant.detail) {
          await updateEntrant(this.db, entrant.id, { detail: refused });
          await this.card(race);
        }
        return;
      }
    }
    // Somebody who forked its session goes on in the same directory.
    const forks = await sessionsInWorktree(this.db, race.projectId, session.worktree, session.id);
    if (!going && forks.length > 0) return;
    await releaseWorktrees(
      this.deps.sessions,
      [session],
      this.deps.log,
      ended === undefined ? {} : { ended },
    );
  }

  /**
   * What this entrant did, in the three numbers a person compares: how much it changed, what it
   * cost, and what the checks said — of what is on its branch, which is what would land. Null when
   * its runner is not there to ask.
   */
  private async measure(
    race: Race,
    entrant: RaceEntrant,
    session: CodingSession,
  ): Promise<EntrantPatch | null> {
    const { userId } = session;
    const base = { finishedAt: new Date(), costUsd: String(session.costUsd) };
    const failed = (detail: string | null) => ({ ...base, state: "failed" as const, detail });
    // One that somebody stopped has ended like the others, and was not done: it has no answer to
    // compare, whatever it had written by then (ADR-0213).
    const fell = session.status === "error" || session.stoppedAt !== null;
    const project = await findProject(this.db, race.workspaceId, race.projectId);
    if (!project) return failed("the project is gone");
    let link: RunnerLink;
    try {
      link = await this.linkTo(project, userId);
    } catch (error) {
      if (fell) return failed(session.statusMessage);
      this.deps.log.warn({ err: error, entrantId: entrant.id }, "an entrant waits for its runner");
      return null;
    }

    let work: Work;
    try {
      work = await this.commit(project, link, race, entrant, userId);
    } catch (error) {
      return failed(fell ? session.statusMessage : errorText(error));
    }
    if (work.refused) return failed(work.refused);
    const out: EntrantPatch = {
      ...(fell ? failed(session.statusMessage) : { ...base, state: "finished" as const }),
      filesChanged: work.files,
      additions: work.additions,
      deletions: work.deletions,
    };

    // And the project's own checks, the same ones the merge queue would hold it to.
    const checks = MergeQueueService.checkCommand(project);
    if (fell || !checks) return out;
    const at = { workspace_id: project.workspaceId, user_id: userId };
    try {
      const raw = await runnerCall(link, "worktree.create", {
        ...at,
        project: project.id,
        branch: entrant.branch,
      });
      const cwd = worktreeCreateResultSchema.parse(raw).path;
      const ran = await runnerCall(link, "exec", {
        ...at,
        command: checks.command,
        cwd,
        timeout: this.deps.raceCheckTimeoutMs ?? CHECK_TIMEOUT_MS,
      });
      const result = execResultSchema.parse(ran);
      out.checksExitCode = result.exitCode ?? 1;
      out.checksOutput = tail(`${result.stdout}\n${result.stderr}`);
      await this.asCommitted(race, session, link, { ...at, cwd });
    } catch (error) {
      this.deps.log.warn({ err: error, entrantId: entrant.id }, "an entrant's checks did not run");
    }
    return out;
  }

  /**
   * An entrant's directory after the project's checks, as it was before them. Its work had been
   * committed, so what they left is a report or a rewritten lock file, and no branch lands around
   * that. What .gitignore hides stays: the queue runs the same checks, on what is installed there.
   * Not when somebody has forked the session and is at work in the directory.
   */
  private async asCommitted(
    race: Race,
    session: CodingSession,
    link: RunnerLink,
    at: { workspace_id: string; user_id: string; cwd: string },
  ): Promise<void> {
    if (!session.worktree) return;
    const forks = await sessionsInWorktree(this.db, race.projectId, session.worktree, session.id);
    if (forks.length > 0) return;
    const raw = await runnerCall(link, "exec", { ...at, command: AS_COMMITTED, timeout: 60_000 });
    const { exitCode, stderr } = execResultSchema.parse(raw);
    if (exitCode === 0) return;
    this.deps.log.warn({ sessionId: session.id, stderr }, "what an entrant's checks left is there");
  }

  /**
   * The checks deciding, when nobody has (spec §5.7 "a winner chosen by a person or by the
   * checks"). Only a project that has checks can decide by itself: without them there is nothing
   * to prefer one diff over another, and guessing would be worse than waiting for a person. An
   * entrant that changed nothing passes them too, and is not an answer. When every entrant failed
   * there is nobody to wait for, and the race is over.
   */
  private async maybeDecide(raceId: string, userId: string): Promise<void> {
    const race = await getRace(this.db, raceId);
    if (race?.state !== "running") return;
    const all = await listEntrants(this.db, raceId);
    if (all.length > 0 && all.every((one) => one.state === "failed")) {
      await this.callOff(race, SYSTEM);
      return;
    }
    const passed = all.filter(
      (one) => one.state === "finished" && one.checksExitCode === 0 && one.filesChanged,
    );
    // The cheapest of the ones that pass, and the smallest diff to break a tie: a race is won by
    // the answer that works, and among those by the one that asked for the least.
    const winner = [...passed].sort((a, b) => {
      const cost = Number(a.costUsd ?? 0) - Number(b.costUsd ?? 0);
      if (cost !== 0) return cost;
      return (a.additions ?? 0) + (a.deletions ?? 0) - ((b.additions ?? 0) + (b.deletions ?? 0));
    })[0];
    if (!winner) return;
    try {
      await this.decide(race, winner, "checks", userId, SYSTEM);
    } catch (error) {
      // The other entrant finishing in the same moment got there first: nothing to do twice.
      if (error instanceof PerchError && error.code === "conflict") return;
      throw error;
    }
  }

  private async decide(
    race: Race,
    winner: RaceEntrant,
    by: "person" | "checks",
    userId: string,
    actor: ActorContext,
  ): Promise<{ race: Race; winner: RaceEntrant }> {
    // One decision per race (ADR-0132): the first to claim the transition decides; anybody else
    // arriving — the other entrant finishing in the same moment, a second press — is told so.
    this.deciding.add(race.id);
    try {
      const decided = await claimDecision(this.db, race.id, {
        winnerId: winner.id,
        decidedBy: by,
        decidedAt: new Date(),
        ...(by === "person" && userId ? { decidedByUserId: userId } : {}),
      });
      if (!decided) throw PerchError.conflict("this race has already been decided");
      const won = await this.carryOut(decided, actor);
      return { race: decided, winner: won ?? winner };
    } finally {
      this.deciding.delete(race.id);
    }
  }

  /**
   * What a decision means, in an order that can be cut short and taken up again: the winner's
   * branch is queued, and only then is anything given up. A branch the queue would not take leaves
   * the race undecided, with everybody still in it. `again` is after a restart, when a branch of
   * the race's own that is in the queue got there the first time.
   */
  private async carryOut(
    race: Race,
    actor: ActorContext,
    options: { again?: boolean } = {},
  ): Promise<RaceEntrant | null> {
    const winner = race.winnerId ? await getEntrant(this.db, race.winnerId) : null;
    const project = await findProject(this.db, race.workspaceId, race.projectId);
    if (!winner || !project) return null;
    const item = race.workItemId ? await getWorkItem(this.db, race.workItemId) : null;

    // The winner's diff is applied by landing it, the way any other branch lands (task 3.15).
    const queued =
      options.again === true &&
      (await this.deps.mergeQueue.queue(project.id)).some((one) => one.branch === winner.branch);
    if (!queued) {
      try {
        const refused = isKept(winner) ? null : await this.keep(race, winner);
        if (refused) throw PerchError.conflict(refused);
        await this.deps.mergeQueue.add({
          project,
          branch: winner.branch,
          userId: race.decidedByUserId ?? race.createdBy ?? "",
          by: actor,
          ...(item ? { workItem: item } : {}),
          ...(winner.sessionId ? { sessionId: winner.sessionId } : {}),
        });
      } catch (error) {
        this.deps.log.warn(
          { err: error, raceId: race.id, branch: winner.branch },
          "the winner could not be queued",
        );
        await reopenRace(this.db, race.id);
        await this.card(race);
        throw error;
      }
    }
    const won = await updateEntrant(this.db, winner.id, { state: "won" });

    // And the rest are given back: their worktrees go, their branches stay.
    for (const entrant of await listEntrants(this.db, race.id)) {
      if (entrant.id === winner.id || entrant.state === "discarded") continue;
      await updateEntrant(this.db, entrant.id, { state: "discarded" });
      await this.giveBack(race, entrant);
    }

    if (!queued) {
      await this.deps.bus.publish(
        "race.decided",
        {
          workspaceId: race.workspaceId,
          projectId: race.projectId,
          raceId: race.id,
          winnerId: winner.id,
          decidedBy: race.decidedBy ?? "person",
        },
        actor,
      );
    }
    await this.card(race);
    return won;
  }

  /** The end of a race nobody won. Null when it had ended already. */
  private async callOff(race: Race, by: ActorContext): Promise<Race | null> {
    const over = await claimCancel(this.db, race.id);
    if (!over) return null;
    for (const entrant of await listEntrants(this.db, race.id)) {
      // One that failed stays a failure: that is what there is to read about it.
      if (entrant.state !== "failed") {
        await updateEntrant(this.db, entrant.id, { state: "discarded" });
      }
      await this.giveBack(race, entrant);
    }
    await this.deps.bus.publish(
      "race.cancelled",
      { workspaceId: race.workspaceId, projectId: race.projectId, raceId: race.id },
      by,
    );
    await this.card(over);
    return over;
  }

  /** One card per race, rewritten in place: the comparison a person is being asked to make. */
  private async card(given: Race): Promise<void> {
    if (!given.threadRootId) return;
    // As it is now: whoever asks for a card may hold the row from before its checks, or its first
    // card, and the last one to draw it is the one everybody reads.
    const race = (await getRace(this.db, given.id)) ?? given;
    const project = await findProject(this.db, race.workspaceId, race.projectId);
    const item = race.workItemId ? await getWorkItem(this.db, race.workItemId) : null;
    const entrants = await listEntrants(this.db, race.id);
    const block: MessageBlock = {
      type: "race_card",
      raceId: race.id,
      state: race.state,
      ...(item && project ? { identifier: identifierOf(project.key, item.number) } : {}),
      ...(race.decidedBy ? { decidedBy: race.decidedBy } : {}),
      entrants: entrants.map((one) => ({
        id: one.id,
        engine: one.engine,
        branch: one.branch,
        state: one.state,
        ...(one.costUsd !== null ? { costUsd: Number(one.costUsd) } : {}),
        ...(one.filesChanged !== null ? { filesChanged: one.filesChanged } : {}),
        ...(one.additions !== null ? { additions: one.additions } : {}),
        ...(one.deletions !== null ? { deletions: one.deletions } : {}),
        ...(one.checksExitCode !== null ? { checks: one.checksExitCode } : {}),
        ...(one.detail ? { detail: one.detail.slice(0, 2000) } : {}),
      })),
    };

    if (race.cardMessageId) {
      const card = await getMessage(this.db, race.cardMessageId);
      if (card) {
        await redrawCard(this.cards, card, [block], SYSTEM);
      }
      return;
    }
    const root = await getMessage(this.db, given.threadRootId);
    // An item from before its thread was looked at when it was made may name any message there is.
    if (!root || root.workspaceId !== race.workspaceId) return;
    const card = await postCard(
      this.cards,
      {
        workspaceId: race.workspaceId,
        channelId: root.channelId,
        authorType: "system",
        authorId: race.createdBy ?? race.id,
        blocks: [block],
        threadRootId: given.threadRootId,
      },
      SYSTEM,
    );
    await updateRace(this.db, race.id, { cardMessageId: card.id });
  }
}

function tail(text: string, max = 2_000): string {
  const trimmed = text.trim();
  return trimmed.length <= max ? trimmed : `…${trimmed.slice(trimmed.length - max)}`;
}

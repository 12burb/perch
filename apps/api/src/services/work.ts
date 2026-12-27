/**
 * Work items and the board (spec §4 "Work (Plane)", §6, §7.1; task 3.13).
 *
 * The board's two interesting columns are `running` and `needs_you`, and neither is somebody's
 * opinion: a session opened from an item drives them. That is the whole idea — a tracker whose
 * states move because the work moved, not because somebody remembered to drag a card.
 *
 * So the state machine lives here rather than in a handler: `start()` puts an item in `running`
 * and points it at the session, the bus puts it in `needs_you` when the engine asks a question
 * and back into `running` when it is answered, and a session that ends takes the item to
 * `in_review` — with the pull request on it if there is one — rather than to `done`, because
 * nobody but a person says a thing is finished.
 */
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { Bus } from "@perch/bus";
import type {
  CodingSession,
  Db,
  DbHandle,
  Project,
  WorkAssignee,
  WorkItem,
  WorkItemState,
  WorkItemType,
} from "@perch/db";
import type { Logger } from "pino";
import type { ActorContext } from "../auth/authorize.ts";
import { PerchError } from "../errors.ts";
import { landingBranches } from "../repos/merge.ts";
import { childItems, getCycle, getModule } from "../repos/planning.ts";
import { findProject, findProjectByKey } from "../repos/projects.ts";
import { getRace } from "../repos/races.ts";
import { getSession, sessionsForWorkItem } from "../repos/sessions.ts";
import {
  type BoardOptions,
  claimWorkItem,
  followWorkItem,
  getWorkItem,
  insertWorkItem,
  listIntake,
  listWorkItems,
  updateWorkItem,
  type WorkItemPage,
  type WorkItemRow,
  workItemByNumber,
  workItemForSession,
} from "../repos/work.ts";
import type { KeptWork } from "./keep-work.ts";
import { isHere } from "./model-gateway.ts";
import type { SessionService } from "./sessions.ts";

export type WorkDeps = {
  db: DbHandle;
  bus: Bus;
  log: Logger;
  sessions: SessionService;
};

/** Where an item is planned (task 3.26): a cycle, a module, a parent, an estimate, a date. */
export type Planned = {
  cycleId?: string | null;
  moduleId?: string | null;
  parentId?: string | null;
  estimate?: number | null;
  dueAt?: Date | null;
};

export type CreateWorkItem = {
  project: Project;
  title: string;
  userId: string;
  type?: WorkItemType;
  description?: string;
  state?: WorkItemState;
  priority?: number;
  assignee?: { type: WorkAssignee; id: string } | null;
  labels?: string[];
  threadRootId?: string;
  source?: "manual" | "message" | "bot" | "intake";
  by: ActorContext;
} & Planned;

export type StartWorkItem = {
  userId: string;
  engine?: string;
  prompt?: string;
  /** The branch to work on, when it is another than the item's own: a race's winner, say. */
  branch?: string;
  by: ActorContext;
};

export type PatchWorkItem = {
  title?: string;
  description?: string;
  /** §4's Tiptap document, kept beside the text so search and a plain client still work. */
  descriptionDoc?: unknown;
  /** The version of the description this one was made from: refused when it is another by now. */
  descriptionVersion?: string;
  type?: WorkItemType;
  state?: WorkItemState;
  priority?: number;
  assignee?: { type: WorkAssignee; id: string } | null;
  labels?: string[];
  prUrl?: string | null;
} & Planned;

/** As long as a description gets: its words, and the document they are in as it is stored. */
const DESCRIPTION_CHARS = 100_000;
export const DESCRIPTION_DOC_CHARS = 1_000_000;

/** The words of a document, its blocks apart from each other as the editor has them. */
function wordsOf(node: unknown): string {
  const { type, text, content } = node as { type?: string; text?: string; content?: unknown[] };
  if (type === "text") return text ?? "";
  if (type === "hardBreak") return "\n";
  const parts = (Array.isArray(content) ? content : []).filter((one) => one !== null);
  const inline = parts.some((one) => ["text", "hardBreak"].includes((one as Node).type ?? ""));
  return parts.map(wordsOf).join(inline ? "" : "\n\n");
}
type Node = { type?: string };

const letters = (text: string) => text.replace(/\s+/g, "");
/** The same words, however they are spaced. */
const says = (one: string, other: string) => letters(one) === letters(other);

/**
 * A description after a patch. The words and the document are one thing: a patch of both is what the
 * editor sends, a document alone brings its own words, and words alone, which is all that an agent
 * writes, leave no document behind that says something else.
 */
function described(
  was: WorkItem["description"],
  patch: Pick<PatchWorkItem, "description" | "descriptionDoc">,
): WorkItem["description"] {
  const { description: text, descriptionDoc: doc } = patch;
  if ((text?.length ?? 0) > DESCRIPTION_CHARS) {
    throw PerchError.validation(`a description is at most ${DESCRIPTION_CHARS} characters`);
  }
  if (doc !== undefined && doc !== null) {
    if ((doc as Node).type !== "doc") throw PerchError.validation("description_doc is a document");
    if (JSON.stringify(doc).length > DESCRIPTION_DOC_CHARS) {
      throw PerchError.validation("that description is too long");
    }
    const words = wordsOf(doc);
    // What the document says wins over words that say it some other way, as Markdown does. One that
    // says nothing here leaves the words that came with it.
    if (text !== undefined && (says(text, words) || !words.trim())) return { text, doc };
    return { ...described(was, { description: words }), doc };
  }
  const words = text ?? was.text;
  const kept = doc === undefined && words === was.text ? was.doc : undefined;
  return kept === undefined ? { text: words } : { text: words, doc: kept };
}

/**
 * A session's status, as a place on the board. `idle` is not here: a session between turns has
 * not moved, and saying so would drag an item somebody has already reviewed back to `running`. One
 * that ended because somebody stopped it has nothing to review: that item waits for a person.
 */
const FOLLOWS: Record<string, WorkItemState | undefined> = {
  running: "running",
  needs_you: "needs_you",
  error: "needs_you",
  ended: "in_review",
};

/** Who moved it, when it was nobody. */
const SYSTEM: ActorContext = { actor: { type: "system" }, meta: {} };

const TAKEN = () => PerchError.conflict("this item already has a session");

/** The states an item is finished in: a person's word, which nothing on the bus takes back. */
function over(state: WorkItemState): boolean {
  return state === "done" || state === "cancelled";
}

/** What waits in intake is not the team's work yet: nobody moves it, and no agent is given it. */
export function mustBeAccepted(item: WorkItem): void {
  if (item.intakeStatus !== "pending") return;
  throw PerchError.conflict("this item is waiting in intake: accept it first");
}

/** Which description this is, so that a save can say what it was made from. */
function versionOf(item: WorkItem): string {
  return createHash("sha256").update(JSON.stringify(item.description)).digest("hex").slice(0, 32);
}

/** `KEY-123`: the project's key and the item's number (spec §7.8). */
export function identifierOf(projectKey: string, number: number): string {
  return `${projectKey.toUpperCase()}-${number}`;
}

/**
 * The branch, and the worktree named for it, that this item's agent works in (task 3.14).
 * `perch/key-123` — lowercase because git refs are case-sensitive and `KEY-123` and `key-123`
 * being two branches on a case-insensitive filesystem is a bad afternoon.
 */
export function branchOf(projectKey: string, number: number): string {
  return `perch/${projectKey.toLowerCase()}-${number}`;
}

/** A session that is not over: a round going, or stopped to ask somebody something. */
function working(sessions: SessionService, session: CodingSession, ended?: string): boolean {
  // The session whose end is being handled has said so on the bus already; its round is on its
  // way out of the map, and waiting for that would wait on nothing.
  if (session.id === ended) return false;
  return atWork(sessions, session) || session.status === "needs_you";
}

/**
 * Whether an agent will go on by itself in a session's directory: a round going, what it wrote being
 * committed, or a permission it waits to hear about. Not when the testing loop has given up on it
 * and says so in the message: then what is there is what it will be, until a person says otherwise.
 */
export function atWork(sessions: SessionService, session: CodingSession): boolean {
  return (
    sessions.running(session.id) ||
    session.status === "running" ||
    (session.status === "needs_you" && session.statusMessage === null)
  );
}

/**
 * Gives worktrees back without pulling one out from under a round (A-sm-24). `rows` are sessions
 * that worked in them, fresh from the database; a worktree is a branch, and sessions can share one
 * (every session of a work item works on the item's branch). A worktree nobody is working in goes
 * now, once what is only in it has been committed; one whose work cannot be stays (ADR-0202). One
 * with a round still going is not touched: that round is cancelled, and the worktree goes when the
 * last round in it reaches the bus as `ended` or `error` — the board's and the races'
 * `session.status` subscribers call this again then, naming the session that just `ended`. (Every
 * session opened for an item or a race is unattended, so a cancelled round settles to `ended`; one
 * the testing loop gave up on has no round, and is ended here.) A session that works in the project's
 * own directory has none to give back, and is stopped the same.
 */
export async function releaseWorktrees(
  sessions: SessionService,
  rows: CodingSession[],
  log: Logger,
  options: { ended?: string } = {},
): Promise<void> {
  const stop = async (going: CodingSession[]) => {
    for (const one of going) {
      try {
        const { cancelled } = await sessions.cancel(one);
        if (!cancelled) await sessions.finish(one);
      } catch (error) {
        log.warn({ err: error, sessionId: one.id }, "a round could not be cancelled");
      }
    }
  };
  await stop(rows.filter((one) => !one.worktree && working(sessions, one, options.ended)));
  const byWorktree = new Map<string, CodingSession[]>();
  for (const row of rows) {
    if (!row.worktree) continue;
    byWorktree.set(row.worktree, [...(byWorktree.get(row.worktree) ?? []), row]);
  }
  for (const group of byWorktree.values()) {
    const going = group.filter((one) => working(sessions, one, options.ended));
    if (going.length > 0) {
      await stop(going);
      continue;
    }
    const [first] = group;
    if (first) await sessions.dropWorktree(first, first.userId);
  }
}

/** What a work item cost, and where its time went (spec §5.7; task 3.22). */
export type WorkItemCost = {
  costUsd: number;
  /** Wall clock from the item being made to its last session ending, or to now. */
  elapsedMs: number;
  /** The part of that a session was actually running; sessions overlap, so it can exceed it. */
  workingMs: number;
  turns: number;
  sessions: {
    id: string;
    engine: string;
    status: string;
    costUsd: number;
    turns: number;
    elapsedMs: number;
  }[];
};

export class WorkService {
  /** Items whose session is being started in this process, claimed before the first await. */
  private readonly starting = new Set<string>();

  constructor(private readonly deps: WorkDeps) {}

  private get db(): Db {
    return this.deps.db.db;
  }

  async create(input: CreateWorkItem): Promise<WorkItem> {
    const title = input.title.trim();
    if (!title) throw PerchError.validation("a work item needs a title");
    const description = described({ text: "" }, { description: input.description ?? "" });
    // Before there is an item: one that is refused has not been made.
    const planned = await this.plan(input.project.id, null, input);
    await this.requireAssignee(input.project.workspaceId, input.assignee);
    const item = await insertWorkItem(this.db, {
      workspaceId: input.project.workspaceId,
      projectId: input.project.id,
      title,
      type: input.type ?? "task",
      description,
      ...planned.values,
      state: input.state ?? "backlog",
      // Written down after the fact: it was finished by now, and a later edit does not move that.
      ...(input.state && over(input.state) ? { completedAt: new Date() } : {}),
      priority: input.priority ?? 0,
      labels: input.labels ?? [],
      source: input.source ?? "manual",
      // Anything that arrived rather than being typed waits in the triage queue (task 3.26).
      ...(input.source === "intake" ? { intakeStatus: "pending" } : {}),
      createdBy: input.userId,
      ...(input.assignee
        ? { assigneeType: input.assignee.type, assigneeId: input.assignee.id }
        : {}),
      ...(input.threadRootId ? { threadRootId: input.threadRootId } : {}),
    });
    await this.deps.bus.publish(
      "work_item.created",
      {
        workspaceId: item.workspaceId,
        projectId: item.projectId,
        workItemId: item.id,
      },
      input.by,
    );
    if (item.intakeStatus === "pending") {
      await this.deps.bus.publish(
        "intake.received",
        {
          workspaceId: item.workspaceId,
          projectId: item.projectId,
          workItemId: item.id,
          source: input.by.actor.type,
        },
        input.by,
      );
    }
    if (item.assigneeType && item.assigneeId) await this.announceAssignee(item, input.by);
    return item;
  }

  /**
   * Where an item may be planned, asked once for one that is being made (`null`) and one that is
   * changed: its cycle, its module and its parent are the project's own (spec §9.1 scoping; one from
   * elsewhere is not there), and sub-items are one level deep (ADR-0144), the way §4
   * draws it: a tree is not readable on a phone, and an epic is the thing that holds the rest.
   */
  private async plan(projectId: string, item: WorkItem | null, patch: Planned) {
    const values: Parameters<typeof updateWorkItem>[2] = {};
    const changes: string[] = [];
    if (patch.cycleId !== undefined && patch.cycleId !== (item?.cycleId ?? null)) {
      if (patch.cycleId) await this.cycleOf(projectId, patch.cycleId);
      values.cycleId = patch.cycleId;
      changes.push("cycle");
    }
    if (patch.moduleId !== undefined && patch.moduleId !== (item?.moduleId ?? null)) {
      if (patch.moduleId) {
        const module = await getModule(this.db, patch.moduleId);
        if (!module || module.projectId !== projectId) throw PerchError.notFound("module");
      }
      values.moduleId = patch.moduleId;
      changes.push("module");
    }
    if (patch.parentId !== undefined && patch.parentId !== (item?.parentId ?? null)) {
      if (patch.parentId) {
        if (patch.parentId === item?.id) {
          throw PerchError.validation("an item cannot be its own parent");
        }
        const parent = await getWorkItem(this.db, patch.parentId);
        if (!parent || parent.projectId !== projectId) throw PerchError.notFound("parent");
        if (parent.parentId) throw PerchError.validation("a sub-item cannot have sub-items");
        if (item && (await childItems(this.db, item.id)).length > 0) {
          throw PerchError.validation("an item with sub-items cannot be a sub-item");
        }
      }
      values.parentId = patch.parentId;
      changes.push("parent");
    }
    const estimate = patch.estimate;
    const estimated = item?.estimate == null ? null : Number(item.estimate);
    if (estimate !== undefined && estimate !== estimated) {
      if (estimate !== null && (estimate < 0 || estimate > 1000)) {
        throw PerchError.validation("an estimate is between 0 and 1000");
      }
      values.estimate = estimate === null ? null : String(estimate);
      changes.push("estimate");
    }
    if (patch.dueAt !== undefined && patch.dueAt?.getTime() !== item?.dueAt?.getTime()) {
      values.dueAt = patch.dueAt;
      changes.push("due");
    }
    return { values, changes };
  }

  /** Whoever is to do it is in the workspace: a person who is a member, or a bot of its own. */
  private async requireAssignee(
    workspaceId: string,
    assignee: { type: "user" | "bot"; id: string } | null | undefined,
  ): Promise<void> {
    if (assignee && !(await isHere(this.db, workspaceId, assignee))) {
      throw PerchError.notFound("assignee");
    }
  }

  private async cycleOf(projectId: string, id: string): Promise<void> {
    const cycle = await getCycle(this.db, id);
    if (!cycle || cycle.projectId !== projectId) throw PerchError.notFound("cycle");
  }

  /**
   * One patch, one round of events: `work_item.updated` always, and the narrower
   * `state_changed` and `assigned` on top when those are what moved, because the Bot API and the
   * board want different things out of the same edit (spec §7.7).
   */
  async update(item: WorkItem, patch: PatchWorkItem, by: ActorContext): Promise<WorkItem> {
    const changes: string[] = [];
    const values: Parameters<typeof updateWorkItem>[2] = {};
    if (patch.title !== undefined && patch.title.trim() !== item.title) {
      const title = patch.title.trim();
      if (!title) throw PerchError.validation("a work item needs a title");
      values.title = title;
      changes.push("title");
    }
    const version = patch.descriptionVersion;
    const written = () =>
      PerchError.conflict("somebody else has changed this description", {
        reason: "description_changed",
      });
    if (version !== undefined && version !== versionOf(item)) throw written();
    const description = described(item.description, patch);
    if (!isDeepStrictEqual(description, item.description)) {
      values.description = description;
      changes.push("description");
    }
    if (patch.type !== undefined && patch.type !== item.type) {
      values.type = patch.type;
      changes.push("type");
    }
    if (patch.priority !== undefined && patch.priority !== item.priority) {
      if (patch.priority < 0 || patch.priority > 4) {
        throw PerchError.validation("priority is 0 (none) to 4 (low)");
      }
      values.priority = patch.priority;
      changes.push("priority");
    }
    if (patch.labels !== undefined) {
      values.labels = patch.labels;
      changes.push("labels");
    }
    if (patch.prUrl !== undefined && patch.prUrl !== item.prUrl) {
      values.prUrl = patch.prUrl;
      changes.push("pr_url");
    }
    const planned = await this.plan(item.projectId, item, patch);
    Object.assign(values, planned.values);
    changes.push(...planned.changes);
    const movedTo = patch.state !== undefined && patch.state !== item.state ? patch.state : null;
    if (movedTo) {
      mustBeAccepted(item);
      values.state = movedTo;
      changes.push("state");
      // When it was finished, so a burndown can ask what was left on Tuesday (task 3.26).
      values.completedAt = over(movedTo) ? (item.completedAt ?? new Date()) : null;
    }
    const reassigned =
      patch.assignee !== undefined &&
      (patch.assignee?.type !== item.assigneeType || patch.assignee?.id !== item.assigneeId);
    if (reassigned) {
      await this.requireAssignee(item.workspaceId, patch.assignee);
      values.assigneeType = patch.assignee?.type ?? null;
      values.assigneeId = patch.assignee?.id ?? null;
      changes.push("assignee");
    }
    if (changes.length === 0) return item;

    // What a version was asked for is still what is there when the row changes, or nothing does.
    const was = version !== undefined && values.description ? item.description : undefined;
    const updated = await updateWorkItem(this.db, item.id, values, was);
    if (!updated && was && (await getWorkItem(this.db, item.id))) throw written();
    if (!updated) throw PerchError.notFound("work item");
    await this.deps.bus.publish(
      "work_item.updated",
      {
        workspaceId: updated.workspaceId,
        projectId: updated.projectId,
        workItemId: updated.id,
        changes,
      },
      by,
    );
    if (movedTo) {
      await this.deps.bus.publish(
        "work_item.state_changed",
        {
          workspaceId: updated.workspaceId,
          projectId: updated.projectId,
          workItemId: updated.id,
          state: movedTo,
          previousState: item.state,
        },
        by,
      );
    }
    if (reassigned) await this.announceAssignee(updated, by);
    // Closed means nobody is working in it: the worktree goes back (task 3.14) — once the agent
    // still in it, if there is one, has been stopped (A-sm-24). The branch and its commits stay, and
    // what was only in the directory is committed to it first (ADR-0202): a checkout is a place to
    // work, not the work.
    if (!movedTo || !over(movedTo)) return updated;
    await this.releaseWorktrees(updated);
    return (await getWorkItem(this.db, updated.id)) ?? updated;
  }

  /** What is waiting to be triaged (spec §4 "Intake triage queue"; task 3.26). */
  intake(
    projectId: string,
    page: Pick<BoardOptions, "limit" | "cursor"> = {},
  ): Promise<WorkItemPage> {
    return listIntake(this.db, projectId, page);
  }

  /**
   * Triage (spec §4 "accept/decline/convert"). Accepting is what turns something that arrived into
   * work this team has: it can change the type and land it in a cycle on the way in, which is what
   * "convert" means. Declining cancels it and says so — the row stays, because what was asked for
   * and turned down is worth being able to find.
   */
  async triage(
    item: WorkItem,
    verdict: { decision: "accept" | "decline"; type?: WorkItemType; cycleId?: string | null },
    by: ActorContext,
  ): Promise<WorkItem> {
    if (item.intakeStatus !== "pending") {
      throw PerchError.validation("that item is not waiting in intake");
    }
    if (verdict.cycleId) await this.cycleOf(item.projectId, verdict.cycleId);
    const accepted = verdict.decision === "accept";
    const updated = await updateWorkItem(this.db, item.id, {
      intakeStatus: accepted ? "accepted" : "declined",
      ...(accepted ? {} : { state: "cancelled", completedAt: new Date() }),
      ...(verdict.type ? { type: verdict.type } : {}),
      ...(verdict.cycleId === undefined ? {} : { cycleId: verdict.cycleId }),
    });
    if (!updated) throw PerchError.notFound("work item");
    await this.deps.bus.publish(
      accepted ? "intake.accepted" : "intake.declined",
      {
        workspaceId: updated.workspaceId,
        projectId: updated.projectId,
        workItemId: updated.id,
      },
      by,
    );
    await this.changed(updated, ["intake"], by);
    if (!accepted) {
      await this.deps.bus.publish(
        "work_item.state_changed",
        {
          workspaceId: updated.workspaceId,
          projectId: updated.projectId,
          workItemId: updated.id,
          state: "cancelled",
          previousState: item.state,
        },
        by,
      );
    }
    return updated;
  }

  /**
   * The directories this item's sessions worked in, given back to the runner (task 3.14). Not one
   * whose branch is landing: the project's checks are running in it, and the queue calls
   * `releaseIfOver` when it is done with it (ADR-0202).
   */
  private async releaseWorktrees(item: WorkItem, ended?: string): Promise<void> {
    const landing = new Set(await landingBranches(this.db, item.projectId));
    const rows = await sessionsForWorkItem(this.db, item.id);
    await releaseWorktrees(
      this.deps.sessions,
      rows.filter((row) => !row.worktree || !landing.has(row.worktree)),
      this.deps.log,
      ended ? { ended } : {},
    );
  }

  /** An item closed while its branch was landing: its directory goes back now. */
  async releaseIfOver(itemId: string): Promise<void> {
    const item = await getWorkItem(this.db, itemId);
    if (item && over(item.state)) await this.releaseWorktrees(item);
  }

  /**
   * A session of a closed item has finished its round: the worktree it was cancelled out of can go
   * now, unless another round is still in it (A-sm-24).
   */
  private async releaseIfClosed(sessionId: string): Promise<void> {
    try {
      const session = await getSession(this.db, sessionId);
      if (!session?.worktree || !session.workItemId) return;
      const item = await getWorkItem(this.db, session.workItemId);
      if (!item || !over(item.state)) return;
      await this.releaseWorktrees(item, session.id);
    } catch (error) {
      this.deps.log.error({ err: error, sessionId }, "a closed item's worktree was not released");
    }
  }

  /**
   * What became of the work in one of the item's worktrees (ADR-0202). Work that is only there is
   * said on the item, with the reason and the place, until a later look finds it on a branch.
   */
  async workKept(session: CodingSession, kept: KeptWork): Promise<void> {
    if (!session.workItemId) return;
    const item = await getWorkItem(this.db, session.workItemId);
    if (!item) return;
    let next: WorkItem["uncommitted"] = null;
    if (kept.kind === "left") {
      const { kind: _left, ...where } = kept;
      next = where;
    } else if (item.uncommitted?.branch !== session.worktree) {
      // Another worktree of the item's, a race entrant's say: what is left in that one still is.
      return;
    }
    // Field by field: what comes back from the column has them in an order of its own.
    if (isDeepStrictEqual(next, item.uncommitted)) return;
    const updated = await updateWorkItem(this.db, item.id, { uncommitted: next });
    if (updated) await this.changed(updated, ["uncommitted"], SYSTEM);
  }

  /**
   * Hand the item to an agent (spec §7.1 `POST /api/work-items/{id}/start-session`). The item goes
   * to `running` and points at the session, so the board shows what is happening without anybody
   * saying so.
   */
  async startSession(
    item: WorkItem,
    input: StartWorkItem,
  ): Promise<{ item: WorkItem; sessionId: string }> {
    mustBeAccepted(item);
    // One agent per item (X-data-18). A second start while the first is still being set up — a
    // double click, the board and a bot at once — is refused here, before anything is awaited;
    // the conditional update below settles it between processes.
    if (this.starting.has(item.id)) throw TAKEN();
    this.starting.add(item.id);
    try {
      // A session that is over, or that failed, is not on it any more, and must not keep the item
      // from every other one: the engine it was on may be what is wrong.
      const before = item.sessionId ? await getSession(this.db, item.sessionId) : null;
      if (before && before.status !== "ended") {
        const failed = before.status === "error" || before.status === "stopped";
        if (!failed || working(this.deps.sessions, before)) throw TAKEN();
      }
      const started = await this.startClaimed(item, input);
      if (before && before.status !== "ended") await this.deps.sessions.finish(before);
      return started;
    } finally {
      this.starting.delete(item.id);
    }
  }

  private async startClaimed(
    item: WorkItem,
    input: StartWorkItem,
  ): Promise<{ item: WorkItem; sessionId: string }> {
    const project = await this.projectOf(item);
    const open = {
      project,
      userId: input.userId,
      by: input.by,
      workItemId: item.id,
      title: `${identifierOf(project.key, item.number)} ${item.title}`,
      ...(input.engine ? { engine: input.engine } : {}),
    };
    // Its own checkout (task 3.14). Two items on one repository are two directories, so two
    // agents never see each other's half-finished edits — and the branch is already the one a
    // pull request wants. A project that is not a repository has no worktree to give; that is a
    // reason to work in the project directory, not a reason the item cannot be started.
    let session: Awaited<ReturnType<SessionService["create"]>>;
    try {
      session = await this.deps.sessions.create({
        ...open,
        worktree: input.branch ?? branchOf(project.key, item.number),
      });
    } catch (error) {
      // A model the policy keeps out is not a missing worktree: asking again would only refuse it,
      // and report it, twice (ADR-0196).
      if (error instanceof PerchError && error.code === "policy_violation") throw error;
      // Asked about one branch, it has nothing to do anywhere else.
      if (input.branch) throw error;
      this.deps.log.warn(
        { err: error, workItemId: item.id, projectId: project.id },
        "no worktree for this item; the session works in the project directory",
      );
      session = await this.deps.sessions.create(open);
    }
    // The item is taken only if it still points at no session, or at the one that is over: the update
    // is the claim, so a start that loaded the item before another one finished cannot take it too.
    // Nor does it take one that somebody has closed while its worktree was being made.
    const updated = await claimWorkItem(this.db, item.id, session.id, item);
    if (!updated) {
      // This one never had a turn; it ends rather than idling, and it shares the item's worktree, so
      // nothing is dropped unless the item is closed.
      await this.deps.sessions.settle(session);
      const now = await getWorkItem(this.db, item.id);
      if (now && over(now.state)) throw PerchError.conflict("this item has been closed");
      throw TAKEN();
    }
    await this.moved(updated, item.state, "running", input.by);
    // The first turn is what the agent was asked to do; the item's own words when nothing else.
    const prompt = input.prompt?.trim() || `${item.title}\n\n${item.description.text}`.trim();
    const turn = { text: prompt };
    const sent = await this.deps.sessions.sendTurn(session, input.userId, turn, { by: input.by });
    // Closed while its agent was being started: the turn was stopped before it began.
    if (sent.session.status === "ended") {
      const now = await getWorkItem(this.db, item.id);
      if (now && over(now.state)) throw PerchError.conflict("this item has been closed");
    }
    return { item: updated, sessionId: session.id };
  }

  board(projectId: string, options: BoardOptions = {}): Promise<WorkItemPage> {
    return listWorkItems(this.db, projectId, options);
  }

  item(id: string): Promise<WorkItem | null> {
    return getWorkItem(this.db, id);
  }

  /**
   * What it cost and where the time went (task 3.22). Everything here is already recorded — the
   * sessions' own cost and their own clocks — because a second ledger of what an item cost is a
   * second answer that can disagree with the first.
   */
  async cost(workItemId: string): Promise<WorkItemCost> {
    const item = await getWorkItem(this.db, workItemId);
    const sessions = await sessionsForWorkItem(this.db, workItemId);
    const rows = sessions.map((one) => ({
      id: one.id,
      engine: one.engine,
      status: one.status,
      costUsd: one.costUsd,
      turns: one.turns,
      elapsedMs: Math.max(0, (one.endedAt ?? new Date()).getTime() - one.startedAt.getTime()),
    }));
    // The item's own clock stops at its last session, when it has one: an item that is done is not
    // still spending time.
    const last = sessions
      .map((one) => one.endedAt?.getTime() ?? Date.now())
      .reduce((a, b) => Math.max(a, b), 0);
    const from = item?.createdAt.getTime() ?? Date.now();
    return {
      costUsd: rows.reduce((sum, one) => sum + one.costUsd, 0),
      elapsedMs: Math.max(0, (last || Date.now()) - from),
      // Sessions can overlap (a race runs several at once), so this is time spent rather than time
      // passed, and the two are different numbers on purpose.
      workingMs: rows.reduce((sum, one) => sum + one.elapsedMs, 0),
      turns: rows.reduce((sum, one) => sum + one.turns, 0),
      sessions: rows,
    };
  }

  /**
   * What a person or an agent may mean by `KEY-123` (spec §7.8). The key belongs to a project, so
   * this looks in the workspaces the caller may act in and nowhere else. A key is one project's in a
   * workspace only, so in several there can be several items.
   */
  async byIdentifier(
    workspaceIds: string[],
    projectKey: string,
    number: number,
  ): Promise<WorkItem[]> {
    const found: WorkItem[] = [];
    for (const workspaceId of workspaceIds) {
      const project = await findProjectByKey(this.db, workspaceId, projectKey);
      if (!project) continue;
      const item = await workItemByNumber(this.db, project.id, number);
      if (item) found.push(item);
    }
    return found;
  }

  /**
   * The board, moved by the work (spec §4 "states … Running, Needs you, In review"). A session's
   * own status is already the answer — `running`, `needs_you`, `ended` — so the board follows it
   * rather than keeping a second opinion about the same thing.
   *
   * `ended` lands in `in_review`, never `done`: an agent finishing is not a person agreeing. Nor is
   * a race being decided, which is the same answer from several of them. An agent that was stopped
   * has not finished, and its item is in `needs_you` (ADR-0213).
   */
  start(): () => void {
    const stopRaces = this.deps.bus.subscribe("race.decided", async (event) => {
      const race = await getRace(this.db, event.payload.raceId);
      if (race?.workItemId) await this.moveTo(race.workItemId, "in_review", SYSTEM);
    });
    const stopSessions = this.deps.bus.subscribe("session.status", (event) => {
      const status = event.payload.status;
      // A round in a closed item's worktree has ended: that worktree can go back now (A-sm-24).
      if (status === "ended" || status === "error")
        void this.releaseIfClosed(event.payload.sessionId);
      const next = FOLLOWS[status];
      if (!next) return;
      void this.followSession(event.payload.sessionId, next, {
        clearSession: event.payload.status === "ended",
      });
    });
    return () => {
      stopRaces();
      stopSessions();
    };
  }

  private async followSession(
    sessionId: string,
    state: WorkItemState,
    options: { clearSession?: boolean } = {},
  ): Promise<void> {
    try {
      const item = await workItemForSession(this.db, sessionId);
      if (!item) return;
      if (options.clearSession && (await getSession(this.db, sessionId))?.stoppedAt) {
        state = "needs_you";
      }
      const letGo = options.clearSession ? { sessionId: null } : {};
      // Somebody who has already reviewed it, closed it or cancelled it has said more than the
      // session can: never drag a settled item back onto the board. That its session has ended is
      // still so, and an item that went on pointing at it could not be handed to anybody again.
      if (over(item.state)) {
        if (!options.clearSession) return;
        const freed = await followWorkItem(this.db, item.id, sessionId, letGo);
        if (freed) await this.changed(freed, ["session"], SYSTEM);
        return;
      }
      if (item.state === state && !options.clearSession) return;
      const updated = await followWorkItem(this.db, item.id, sessionId, { state, ...letGo });
      if (!updated) return;
      await this.moved(updated, item.state, state, SYSTEM);
    } catch (error) {
      this.deps.log.error({ err: error, sessionId }, "a work item could not follow its session");
    }
  }

  /**
   * Moves an item that something other than its session or a person has an answer about: a branch
   * that landed or did not, a race that was decided. Said on the bus as every other move is, or the
   * boards that are open and the bots that watch would go on with where it was. A person's `done`
   * and `cancelled` stand.
   */
  async moveTo(itemId: string, state: WorkItemState, by: ActorContext): Promise<void> {
    const item = await getWorkItem(this.db, itemId);
    if (!item || over(item.state) || item.state === state) return;
    const updated = await updateWorkItem(this.db, item.id, { state });
    if (updated) await this.moved(updated, item.state, state, by);
  }

  private async changed(item: WorkItem, changes: string[], by: ActorContext): Promise<void> {
    await this.deps.bus.publish(
      "work_item.updated",
      {
        workspaceId: item.workspaceId,
        projectId: item.projectId,
        workItemId: item.id,
        changes,
      },
      by,
    );
  }

  private async moved(
    item: WorkItem,
    from: WorkItemState,
    to: WorkItemState,
    by: ActorContext,
  ): Promise<void> {
    await this.changed(item, ["state"], by);
    if (from === to) return;
    await this.deps.bus.publish(
      "work_item.state_changed",
      {
        workspaceId: item.workspaceId,
        projectId: item.projectId,
        workItemId: item.id,
        state: to,
        previousState: from,
      },
      by,
    );
  }

  private async announceAssignee(item: WorkItem, by: ActorContext): Promise<void> {
    await this.deps.bus.publish(
      "work_item.assigned",
      {
        workspaceId: item.workspaceId,
        projectId: item.projectId,
        workItemId: item.id,
        ...(item.assigneeType ? { assigneeType: item.assigneeType } : {}),
        ...(item.assigneeId ? { assigneeId: item.assigneeId } : {}),
      },
      by,
    );
  }

  /** The project a work item belongs to, for the identifier and for authorization. */
  async projectOf(item: Pick<WorkItem, "workspaceId" | "projectId">): Promise<Project> {
    const project = await findProject(this.db, item.workspaceId, item.projectId);
    if (!project) throw PerchError.notFound("project");
    return project;
  }
}

/** An item as a list has it, identifier included: its description is read with the item. */
export function viewWorkItemRow(item: WorkItemRow, projectKey: string) {
  return {
    id: item.id,
    identifier: identifierOf(projectKey, item.number),
    number: item.number,
    project_id: item.projectId,
    type: item.type,
    title: item.title,
    state: item.state,
    priority: item.priority,
    assignee_type: item.assigneeType,
    assignee_id: item.assigneeId,
    labels: item.labels,
    cycle_id: item.cycleId,
    module_id: item.moduleId,
    parent_id: item.parentId,
    estimate: item.estimate === null ? null : Number(item.estimate),
    due_at: item.dueAt?.toISOString() ?? null,
    intake_status: item.intakeStatus,
    completed_at: item.completedAt?.toISOString() ?? null,
    thread_root_id: item.threadRootId,
    session_id: item.sessionId,
    pr_url: item.prUrl,
    uncommitted: item.uncommitted,
    created_at: item.createdAt.toISOString(),
    updated_at: item.updatedAt.toISOString(),
  };
}

/**
 * §4's Tiptap document, when one has been written (task 3.26) and it says what the words say. Before
 * ADR-0211 the words could be changed alone, and then the document that stayed was the older one; or
 * the document was sent alone, and there are no words to go by.
 */
function documentOf({ text, doc }: WorkItem["description"]) {
  if (!doc || (text && !says(text, wordsOf(doc)))) return null;
  return doc as { type: "doc" };
}

/** Everything a caller is shown about one item. */
export function viewWorkItem(item: WorkItem, projectKey: string) {
  return {
    ...viewWorkItemRow(item, projectKey),
    description: item.description.text,
    description_doc: documentOf(item.description),
    description_version: versionOf(item),
  };
}

/**
 * work_items (spec §6; task 3.13). One row is one piece of work, and the columns that point
 * outward — thread, session, pull request — are what make the board a view of what is actually
 * happening rather than a list somebody maintains by hand.
 */
import type {
  Db,
  NewWorkItem,
  ViewDisplay,
  ViewFilters,
  WorkItem,
  WorkItemState,
  WorkItemType,
} from "@perch/db";
import { schema } from "@perch/db";
import {
  and,
  asc,
  count,
  eq,
  getTableColumns,
  gte,
  ilike,
  inArray,
  isNull,
  lt,
  ne,
  notInArray,
  or,
  type SQL,
  sql,
} from "drizzle-orm";
import { z } from "zod";
import { isUniqueViolation, PerchError } from "../errors.ts";
import { storable } from "./storable.ts";

const { workItems } = schema;

/** An item without its description, which can be long: what a list holds. */
export type WorkItemRow = Omit<WorkItem, "description">;
const { description: _long, ...rest } = getTableColumns(workItems);
export const rowColumns = rest;

/**
 * The next number in this project, allocated in the insert itself so two people adding at once
 * cannot both take 7. `KEY-123` is a promise the unique index keeps; this is how it is kept
 * without a sequence per project.
 */
export async function insertWorkItem(
  db: Db,
  values: Omit<NewWorkItem, "number">,
): Promise<WorkItem> {
  // One retry: the subquery and the insert are not one statement under read-committed, so two
  // writers can read the same max. The second gets the unique violation and takes the next one.
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      const [row] = await db
        .insert(workItems)
        .values({
          ...storable(values),
          number: sql`(select coalesce(max(${workItems.number}), 0) + 1 from ${workItems} where ${workItems.projectId} = ${sql.param(values.projectId, workItems.projectId)})`,
        })
        .returning();
      if (!row) throw new Error("work item insert returned no row");
      return row;
    } catch (error) {
      if (!isUniqueViolation(error, "work_items_number_idx")) throw error;
    }
  }
  throw new Error("could not allocate a work item number");
}

export async function getWorkItem(db: Db, id: string): Promise<WorkItem | null> {
  const [row] = await db.select().from(workItems).where(eq(workItems.id, id)).limit(1);
  return row ?? null;
}

/** By its `KEY-123` number, which is how a person or a bot refers to one. */
export async function workItemByNumber(
  db: Db,
  projectId: string,
  number: number,
): Promise<WorkItem | null> {
  const [row] = await db
    .select()
    .from(workItems)
    .where(
      and(
        eq(workItems.projectId, projectId),
        eq(workItems.number, sql.param(number, workItems.number)),
      ),
    )
    .limit(1);
  return row ?? null;
}

export type BoardOptions = {
  states?: readonly WorkItemState[] | undefined;
  assigneeId?: string | undefined;
  limit?: number | undefined;
  /** Where the page before this one ended: its `nextCursor`. */
  cursor?: string | undefined;
  /** Narrowed by these as well: the saved view this is asked of. */
  within?: BoardOptions | undefined;
  /** The one item with this number, which is what typing `KEY-123` asks for. */
  number?: number | undefined;
  /** Due from this moment, and before that one. */
  dueFrom?: Date | undefined;
  dueTo?: Date | undefined;
  /** Everything a saved view can narrow by (spec §4; task 3.26). */
  types?: readonly WorkItemType[] | undefined;
  priorities?: readonly number[] | undefined;
  labels?: readonly string[] | undefined;
  assignees?: readonly string[] | undefined;
  cycleId?: string | null | undefined;
  moduleId?: string | null | undefined;
  search?: string | undefined;
  /** A view can leave sub-items out, so a list of everything shows each thing once. */
  hideSubItems?: boolean | undefined;
  orderBy?: ViewDisplay["orderBy"] | undefined;
  direction?: ViewDisplay["direction"] | undefined;
};

/** `%` and `_` mean something in `like`, and a person typing them means the characters. */
function literal(term: string): string {
  return term.replace(/[\\%_]/g, (one) => `\\${one}`);
}

/** What a view is about, as a where clause (task 3.26). */
function narrow(options: BoardOptions): SQL[] {
  const where: SQL[] = [];
  if (options.states?.length) where.push(inArray(workItems.state, [...options.states]));
  if (options.types?.length) where.push(inArray(workItems.type, [...options.types]));
  if (options.priorities?.length) where.push(inArray(workItems.priority, [...options.priorities]));
  if (options.assigneeId) where.push(eq(workItems.assigneeId, options.assigneeId));
  if (options.assignees?.length) where.push(inArray(workItems.assigneeId, [...options.assignees]));
  if (options.labels?.length) {
    // Any of them: a view for `bug` and `p1` is about items carrying either label.
    const each = options.labels.map(
      (label) => sql`${workItems.labels} @> ${JSON.stringify([label])}::jsonb`,
    );
    const any = each.length === 1 ? each[0] : or(...each);
    if (any) where.push(any);
  }
  if (options.cycleId === null) where.push(isNull(workItems.cycleId));
  else if (options.cycleId) where.push(eq(workItems.cycleId, options.cycleId));
  if (options.moduleId === null) where.push(isNull(workItems.moduleId));
  else if (options.moduleId) where.push(eq(workItems.moduleId, options.moduleId));
  if (options.search?.trim())
    where.push(ilike(workItems.title, `%${literal(options.search.trim())}%`));
  if (options.hideSubItems) where.push(isNull(workItems.parentId));
  if (options.number !== undefined) where.push(eq(workItems.number, options.number));
  if (options.dueFrom) where.push(gte(workItems.dueAt, options.dueFrom));
  if (options.dueTo) where.push(lt(workItems.dueAt, options.dueTo));
  if (options.within) where.push(...narrow(options.within));
  return where;
}

type KeyValue = string | number | null;
/** One thing a list is ordered by: the column's side of it, and what an item has there. */
type Key = { by: SQL; down?: boolean; cast: SQL; of: (item: WorkItemRow) => KeyValue };

const INT = sql`::int`;
const TIME = sql`::timestamptz`;
/** To the millisecond, which is all of a time that a cursor carries. */
const time = (column: SQL | typeof workItems.dueAt | typeof workItems.updatedAt): SQL =>
  sql`date_trunc('milliseconds', ${column})`;
const over = (item: WorkItemRow) => item.state === "done" || item.state === "cancelled";
const isOver = sql`${workItems.state} in ('done', 'cancelled')`;

/** Every order ends in the item's number, so no two items share a place in it. */
const byNumber = (down = false): Key => ({
  by: sql`${workItems.number}`,
  down,
  cast: INT,
  of: (item) => item.number,
});

/**
 * How a list is ordered. A board's own order is what is open, urgent (1) down to low (4) and then what
 * nobody has given a priority, the oldest first; and after it what is finished, the latest first, so
 * that a year of finished work is never in front of what there is to do.
 */
function ordering(options: BoardOptions): Key[] {
  const down = options.direction !== "asc";
  switch (options.orderBy) {
    case "created":
      return [byNumber(down)];
    case "updated":
      return [
        {
          by: time(workItems.updatedAt),
          down,
          cast: TIME,
          of: (item) => item.updatedAt.toISOString(),
        },
        byNumber(),
      ];
    case "due":
      // An item with no date comes last either way: it is not the most urgent thing in the list.
      return [
        {
          by: time(workItems.dueAt),
          down,
          cast: TIME,
          of: (item) => item.dueAt?.toISOString() ?? null,
        },
        byNumber(),
      ];
    case "title":
      return [
        {
          by: sql`${workItems.title}`,
          down: options.direction === "desc",
          cast: sql`::text`,
          of: (item) => item.title,
        },
        byNumber(),
      ];
    default:
      return [
        {
          by: sql`(case when ${isOver} then 1 else 0 end)`,
          cast: INT,
          of: (item) => (over(item) ? 1 : 0),
        },
        {
          by: sql`(case when ${isOver} then null else nullif(${workItems.priority}, 0) end)`,
          cast: INT,
          of: (item) => (over(item) ? null : item.priority || null),
        },
        {
          by: sql`(case when ${isOver} then ${time(
            sql`coalesce(${workItems.completedAt}, ${workItems.updatedAt})`,
          )} end)`,
          down: true,
          cast: TIME,
          of: (item) => (over(item) ? (item.completedAt ?? item.updatedAt).toISOString() : null),
        },
        byNumber(),
      ];
  }
}

const cursorSchema = z.object({
  order: z.string(),
  after: z.array(z.union([z.string(), z.int32(), z.null()])),
});

/** Which order a cursor is a place in, so that it is not taken for a place in another. */
function orderName(options: BoardOptions): string {
  return `${options.orderBy ?? "priority"}:${options.direction ?? ""}`;
}

/** What comes after the place a cursor names: later in the first key they differ in. */
function after(keys: Key[], options: BoardOptions): SQL | undefined {
  if (!options.cursor) return undefined;
  let read: unknown = null;
  try {
    read = JSON.parse(Buffer.from(options.cursor, "base64url").toString("utf8"));
  } catch {}
  const place = cursorSchema.safeParse(read);
  const values = place.data?.after ?? [];
  const isTime = z.iso.datetime().nullable();
  if (
    place.data?.order !== orderName(options) ||
    values.length !== keys.length ||
    keys.some((key, at) => key.cast === INT && typeof (values[at] ?? 0) !== "number") ||
    keys.some((key, at) => key.cast === TIME && !isTime.safeParse(values[at]).success)
  ) {
    throw PerchError.validation("that cursor is not a place in this list", { field: "cursor" });
  }
  const same = (key: Key, value: KeyValue) =>
    value === null ? sql`${key.by} is null` : sql`${key.by} = ${value}${key.cast}`;
  const branches = keys.flatMap((key, at) => {
    const value = values[at] ?? null;
    // Nulls are last in every order, so nothing is later than one.
    if (value === null) return [];
    const later = key.down
      ? sql`(${key.by} < ${value}${key.cast} or ${key.by} is null)`
      : sql`(${key.by} > ${value}${key.cast} or ${key.by} is null)`;
    return [and(...keys.slice(0, at).map((one, i) => same(one, values[i] ?? null)), later)];
  });
  return or(...branches);
}

/** The filters a saved view stores, as the options this repository takes. */
export function optionsFrom(filters: ViewFilters, display: ViewDisplay): BoardOptions {
  return {
    ...(filters.states?.length ? { states: filters.states as WorkItemState[] } : {}),
    ...(filters.types?.length ? { types: filters.types as WorkItemType[] } : {}),
    ...(filters.priorities?.length ? { priorities: filters.priorities } : {}),
    ...(filters.labels?.length ? { labels: filters.labels } : {}),
    ...(filters.assignees?.length ? { assignees: filters.assignees } : {}),
    ...(filters.cycleId === undefined ? {} : { cycleId: filters.cycleId }),
    ...(filters.moduleId === undefined ? {} : { moduleId: filters.moduleId }),
    ...(filters.search ? { search: filters.search } : {}),
    ...(display.showSubItems === false ? { hideSubItems: true } : {}),
    ...(display.orderBy ? { orderBy: display.orderBy } : {}),
    ...(display.direction ? { direction: display.direction } : {}),
  };
}

/** One page of a list, how many there are in all of it, and where the next page starts. */
export type WorkItemPage = { items: WorkItemRow[]; total: number; nextCursor: string | null };

async function listPage(db: Db, where: SQL[], options: BoardOptions): Promise<WorkItemPage> {
  const keys = ordering(options);
  const limit = Math.min(options.limit ?? 500, 500);
  const from = after(keys, options);
  const [rows, [counted]] = await Promise.all([
    db
      .select(rowColumns)
      .from(workItems)
      .where(and(...where, from))
      .orderBy(
        ...keys.map((key) => sql`${key.by} ${sql.raw(key.down ? "desc" : "asc")} nulls last`),
      )
      .limit(limit + 1),
    db
      .select({ total: count() })
      .from(workItems)
      .where(and(...where)),
  ]);
  const items = rows.slice(0, limit);
  const last = items.at(-1);
  const place = last && { order: orderName(options), after: keys.map((key) => key.of(last)) };
  return {
    items,
    total: counted?.total ?? 0,
    nextCursor:
      rows.length > limit ? Buffer.from(JSON.stringify(place)).toString("base64url") : null,
  };
}

/**
 * A project's items, a page at a time. What is waiting in intake is not among them: it is not this
 * team's work until somebody accepts it.
 */
export function listWorkItems(
  db: Db,
  projectId: string,
  options: BoardOptions = {},
): Promise<WorkItemPage> {
  const accepted = or(isNull(workItems.intakeStatus), ne(workItems.intakeStatus, "pending"));
  const where = [eq(workItems.projectId, projectId), ...narrow(options)];
  return listPage(db, accepted ? [...where, accepted] : where, options);
}

/**
 * The triage queue (spec §4 "Intake triage queue"): what arrived from somewhere other than a
 * person typing it, and has not been accepted or declined yet (task 3.26).
 */
export function listIntake(
  db: Db,
  projectId: string,
  page: Pick<BoardOptions, "limit" | "cursor"> = {},
): Promise<WorkItemPage> {
  const where = [eq(workItems.projectId, projectId), eq(workItems.intakeStatus, "pending")];
  return listPage(db, where, page);
}

/** Everything in one cycle, which is what a burndown is counted from. */
export async function itemsInCycle(db: Db, cycleId: string): Promise<WorkItemRow[]> {
  return db
    .select(rowColumns)
    .from(workItems)
    .where(eq(workItems.cycleId, cycleId))
    .orderBy(asc(workItems.number));
}

/** Moves a closed cycle's unfinished work on, and says which items that was. */
export async function carryOver(
  db: Db,
  cycleId: string,
  toCycleId: string | null,
): Promise<string[]> {
  const rows = await db
    .update(workItems)
    .set({ cycleId: toCycleId, updatedAt: new Date() })
    .where(
      and(
        eq(workItems.cycleId, cycleId),
        inArray(workItems.state, ["backlog", "queued", "running", "needs_you", "in_review"]),
      ),
    )
    .returning({ id: workItems.id });
  return rows.map((row) => row.id);
}

/** The items planned into a cycle or a module, for whoever is about to take that away. */
export async function plannedIn(
  db: Db,
  where: { cycleId: string } | { moduleId: string },
): Promise<string[]> {
  const rows = await db
    .select({ id: workItems.id })
    .from(workItems)
    .where(
      "cycleId" in where
        ? eq(workItems.cycleId, where.cycleId)
        : eq(workItems.moduleId, where.moduleId),
    );
  return rows.map((row) => row.id);
}

/**
 * Changes an item; with `was`, only while its description is still that one, so that a save and what
 * somebody else wrote since cannot both be the last.
 */
export async function updateWorkItem(
  db: Db,
  id: string,
  patch: Partial<Omit<NewWorkItem, "id" | "number" | "projectId" | "workspaceId">>,
  was?: WorkItem["description"],
): Promise<WorkItem | null> {
  const [row] = await db
    .update(workItems)
    .set({ ...storable(patch), updatedAt: new Date() })
    .where(and(eq(workItems.id, id), was ? eq(workItems.description, was) : undefined))
    .returning();
  return row ?? null;
}

/**
 * Points an item at the session doing it — only if no session is doing it already, or the one it
 * points at is the one in `was`, the item as the caller read it, who has seen that one is over. The
 * condition is the claim: of two starts at once, one update finds the column as it was and the other
 * finds nothing to change, however their reads interleaved (X-data-18). Nor does an item that has been
 * closed since come back. An item somebody is at work on is not finished, so the day it was finished
 * goes.
 */
export async function claimWorkItem(
  db: Db,
  id: string,
  sessionId: string,
  was?: Pick<WorkItem, "sessionId" | "state">,
): Promise<WorkItem | null> {
  const [row] = await db
    .update(workItems)
    .set({ sessionId, state: "running", completedAt: null, updatedAt: new Date() })
    .where(
      and(
        eq(workItems.id, id),
        was?.sessionId
          ? or(isNull(workItems.sessionId), eq(workItems.sessionId, was.sessionId))
          : isNull(workItems.sessionId),
        was
          ? or(eq(workItems.state, was.state), notInArray(workItems.state, ["done", "cancelled"]))
          : undefined,
      ),
    )
    .returning();
  return row ?? null;
}

/** Changes an item for the session it points at, unless it has gone on to another one meanwhile. */
export async function followWorkItem(
  db: Db,
  id: string,
  sessionId: string,
  patch: Partial<Pick<NewWorkItem, "state" | "sessionId">>,
): Promise<WorkItem | null> {
  const [row] = await db
    .update(workItems)
    .set({ ...patch, updatedAt: new Date() })
    .where(and(eq(workItems.id, id), eq(workItems.sessionId, sessionId)))
    .returning();
  return row ?? null;
}

/** The item a session is doing, when a session was started from one. */
export async function workItemForSession(db: Db, sessionId: string): Promise<WorkItem | null> {
  const [row] = await db
    .select()
    .from(workItems)
    .where(eq(workItems.sessionId, sessionId))
    .limit(1);
  return row ?? null;
}

import "@perch/ui/i18n/work";
import { Badge, Button, getLocale, t } from "@perch/ui";
import { VirtualList } from "@perch/ui/virtual-list";
import { useInfiniteQuery } from "@tanstack/react-query";
import type { CSSProperties } from "react";
import { Loaded } from "../components/loaded.tsx";
import { NotLoaded } from "../components/not-loaded.tsx";
import {
  type CycleRow,
  type ModuleRow,
  type WorkFilter,
  type WorkItemRow,
  workItemsQuery,
} from "../lib/queries.ts";
import { assigneeName, type Person } from "./people.ts";

/**
 * The four layouts beside the board (spec §4 "main list/board/calendar/timeline/spreadsheet";
 * task 3.26).
 *
 * They are one file because they are one idea seen four ways: the same rows, sorted the way the
 * view says, drawn as a line, a month, a bar or a table. The list and the spreadsheet render a
 * window (ADR-0113) because a backlog has no ceiling; the calendar and the timeline are bounded by
 * what they are about — a month has thirty-one days, and a timeline draws the items with dates.
 * The api gives them a page at a time, of what the layout is about: the calendar asks for its month.
 *
 * Everything here works at 390 px: the table scrolls sideways inside its own box rather than
 * stretching the page, and the calendar falls to one column per week.
 */

export type ItemAction = (item: WorkItemRow) => void;

const PRIORITY = {
  1: "work.priority.1",
  2: "work.priority.2",
  3: "work.priority.3",
  4: "work.priority.4",
} as const;

function priorityOf(item: WorkItemRow): string | null {
  return item.priority in PRIORITY ? t(PRIORITY[item.priority as keyof typeof PRIORITY]) : null;
}

function dayOf(value: string | null): string | null {
  return value ? value.slice(0, 10) : null;
}

/** What the pages of a list hold, each item once: one that has moved can be on two of them. */
export function rowsOf(data: { pages: { items: WorkItemRow[] }[] } | undefined): WorkItemRow[] {
  const rows = new Map(data?.pages.flatMap((page) => page.items.map((item) => [item.id, item])));
  return [...rows.values()];
}

/** The next page, for as long as there is one. */
export function ShowMore(props: {
  query: {
    data: { pages: { items: WorkItemRow[]; total: number }[] } | undefined;
    hasNextPage: boolean;
    isFetchingNextPage: boolean;
    isFetchNextPageError: boolean;
    fetchNextPage: () => unknown;
  };
}) {
  const { data, hasNextPage, isFetchingNextPage, isFetchNextPageError, fetchNextPage } =
    props.query;
  if (!data || !hasNextPage) return null;
  if (isFetchNextPageError) {
    return (
      <NotLoaded what={t("shell.notRead")} onRetry={() => void fetchNextPage()} className="" />
    );
  }
  return (
    <Button
      size="sm"
      variant="ghost"
      className="self-start"
      disabled={isFetchingNextPage}
      onClick={() => void fetchNextPage()}
    >
      {t("work.more", { shown: rowsOf(data).length, total: data.pages.at(-1)?.total ?? 0 })}
    </Button>
  );
}

const twoDigits = (n: number) => String(n).padStart(2, "0");

/** Today as somebody's own calendar has it: a due date is a day, and not a moment. */
function todayHere(): string {
  const now = new Date();
  return `${now.getFullYear()}-${twoDigits(now.getMonth() + 1)}-${twoDigits(now.getDate())}`;
}

/** The first moment of a month, `YYYY-MM`, or of the one some months from it. */
function monthStart(month: string, from = 0): Date {
  const [year = 1970, of = 1] = month.split("-").map(Number);
  return new Date(Date.UTC(year, of - 1 + from, 1));
}

/** The four layouts beside the board, over the items the layout is about. */
export function ItemsView(props: {
  layout: "list" | "calendar" | "timeline" | "spreadsheet";
  workspaceId: string;
  projectId: string;
  filter: WorkFilter;
  properties?: readonly string[] | undefined;
  cycles: CycleRow[];
  modules: ModuleRow[];
  people: Person[];
  /** The month of the calendar, out of the URL; this one when it says none. */
  month?: string | undefined;
  onMonth: (month: string | undefined) => void;
  onOpen: ItemAction;
}) {
  const { layout, onOpen } = props;
  const thisMonth = todayHere().slice(0, 7);
  const month = /^\d{4}-(0[1-9]|1[0-2])$/.test(props.month ?? "")
    ? (props.month as string)
    : thisMonth;
  const byDate = { order: "due", direction: "asc", limit: 200 } as const;
  const about: WorkFilter =
    layout === "calendar"
      ? {
          ...byDate,
          due_from: monthStart(month).toISOString(),
          due_to: monthStart(month, 1).toISOString(),
        }
      : layout === "timeline"
        ? // The latest first, so that years of what was due are not in front of what is.
          { ...byDate, direction: "desc", due_from: new Date(0).toISOString() }
        : {};
  const query = useInfiniteQuery(
    workItemsQuery(props.workspaceId, props.projectId, { ...props.filter, ...about }),
  );
  const items = rowsOf(query.data);
  // Nothing is said about there being nothing until the api has.
  const waiting = query.data ? null : <Loaded query={query}>{() => null}</Loaded>;
  if (waiting && (query.isError || layout !== "calendar")) return waiting;
  return (
    <>
      {layout === "list" ? <ListView items={items} onOpen={onOpen} /> : null}
      {layout === "calendar" ? (
        <CalendarView
          items={items}
          month={month}
          onMonth={(by) => {
            const next = by === 0 ? thisMonth : monthStart(month, by).toISOString().slice(0, 7);
            props.onMonth(next === thisMonth ? undefined : next);
          }}
          onOpen={onOpen}
        />
      ) : null}
      {layout === "timeline" ? <TimelineView items={items} onOpen={onOpen} /> : null}
      {layout === "spreadsheet" ? (
        <SpreadsheetView
          items={items}
          properties={props.properties}
          cycles={props.cycles}
          modules={props.modules}
          people={props.people}
          onOpen={onOpen}
        />
      ) : null}
      <ShowMore query={query} />
    </>
  );
}

/** A row's identifier, as a button: every layout opens the same panel. */
function Open(props: { item: WorkItemRow; onOpen: ItemAction }) {
  return (
    <button
      type="button"
      className="font-mono text-sm text-fg-muted underline"
      onClick={() => props.onOpen(props.item)}
      aria-label={t("work.select", { identifier: props.item.identifier })}
    >
      {props.item.identifier}
    </button>
  );
}

/** The list: one line per item, the way somebody reads a backlog top to bottom. */
export function ListView(props: { items: WorkItemRow[]; onOpen: ItemAction }) {
  if (props.items.length === 0) return <Empty />;
  return (
    <VirtualList
      rows={props.items}
      label={t("work.layout.list")}
      keyOf={(item) => item.id}
      estimateSize={44}
      className="max-h-[70vh]"
    >
      {(item) => (
        <div
          data-testid="work-row"
          className="flex items-center gap-2 rounded border border-border px-2 py-1"
        >
          <Open item={item} onOpen={props.onOpen} />
          <span className="min-w-0 flex-1 truncate text-sm">{item.title}</span>
          {priorityOf(item) ? (
            <Badge tone={item.priority === 1 ? "danger" : "neutral"}>{priorityOf(item)}</Badge>
          ) : null}
          <Badge>{t(`work.state.${item.state}`)}</Badge>
        </div>
      )}
    </VirtualList>
  );
}

const COLUMNS = ["state", "priority", "assignee", "cycle", "module", "estimate", "due"] as const;
type Column = (typeof COLUMNS)[number];

/**
 * The spreadsheet: the same rows with their properties beside them. Which columns is the view's
 * `display.properties`, so two people can look at the same items and see different things.
 */
export function SpreadsheetView(props: {
  items: WorkItemRow[];
  properties?: readonly string[] | undefined;
  cycles: CycleRow[];
  modules: ModuleRow[];
  people: Person[];
  onOpen: ItemAction;
}) {
  const shown = COLUMNS.filter(
    (column) => !props.properties?.length || props.properties.includes(column),
  );
  const cycleName = (id: string | null) =>
    props.cycles.find((one) => one.id === id)?.name ?? t("work.cycle.none");
  const moduleName = (id: string | null) =>
    props.modules.find((one) => one.id === id)?.name ?? t("work.module.none");
  const cell = (item: WorkItemRow, column: Column): string => {
    switch (column) {
      case "state":
        return t(`work.state.${item.state}`);
      case "priority":
        return priorityOf(item) ?? "—";
      case "assignee":
        return item.assignee_id
          ? (assigneeName(props.people, item) ?? t("work.assignee.gone"))
          : "—";
      case "cycle":
        return cycleName(item.cycle_id);
      case "module":
        return moduleName(item.module_id);
      case "estimate":
        return item.estimate === null ? "—" : String(item.estimate);
      case "due":
        return dayOf(item.due_at) ?? t("work.due.none");
    }
  };

  if (props.items.length === 0) return <Empty />;
  return (
    // The table scrolls inside its own box, so a wide sheet does not stretch a phone.
    <div className="overflow-x-auto">
      <table className="w-full min-w-[40rem] border-collapse text-sm">
        <caption className="sr-only">{t("work.rows", { count: props.items.length })}</caption>
        <thead>
          <tr className="border-border border-b text-left">
            <th scope="col" className="p-2">
              {t("work.column.title")}
            </th>
            {shown.map((column) => (
              <th key={column} scope="col" className="p-2">
                {t(`work.column.${column}`)}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {/* A page at a time (ground rule 7): what is here is what somebody has asked to see. */}
          {props.items.map((item) => (
            <tr key={item.id} data-testid="work-cell-row" className="border-border border-b">
              <td className="p-2">
                <span className="flex items-center gap-2">
                  <Open item={item} onOpen={props.onOpen} />
                  <span className="truncate">{item.title}</span>
                </span>
              </td>
              {shown.map((column) => (
                <td key={column} className="p-2 text-fg-muted">
                  {cell(item, column)}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** The days of a month, starting on the first. */
function monthDays(month: string): string[] {
  const days = monthStart(month, 1).getTime() - monthStart(month).getTime();
  return Array.from({ length: days / 86_400_000 }, (_, at) => `${month}-${twoDigits(at + 1)}`);
}

/**
 * The calendar: a month of due dates, which says which one it is and goes to the others. Items without
 * a date are not here — a calendar is a question about when, and "no date" is not an answer to it.
 */
export function CalendarView(props: {
  items: WorkItemRow[];
  month: string;
  /** To the month before (-1), the one after (1), or the one that it is now (0). */
  onMonth: (by: -1 | 0 | 1) => void;
  onOpen: ItemAction;
}) {
  const say = (day: string, how: Intl.DateTimeFormatOptions) =>
    new Intl.DateTimeFormat(getLocale(), { timeZone: "UTC", ...how }).format(new Date(day));
  const today = todayHere();
  // Weeks run from Monday, so the first is under its own weekday.
  const offset = (monthStart(props.month).getUTCDay() + 6) % 7;
  return (
    <section aria-labelledby="work-month" className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center gap-2">
        <h3 id="work-month" aria-live="polite" className="text-sm font-medium">
          {say(`${props.month}-01`, { month: "long", year: "numeric" })}
        </h3>
        <Button size="sm" onClick={() => props.onMonth(-1)}>
          {t("work.calendar.previous")}
        </Button>
        <Button size="sm" onClick={() => props.onMonth(0)}>
          {t("work.calendar.today")}
        </Button>
        <Button size="sm" onClick={() => props.onMonth(1)}>
          {t("work.calendar.next")}
        </Button>
      </div>
      {props.items.length === 0 ? (
        <p role="status" className="text-sm text-fg-subtle">
          {t("work.calendar.none")}
        </p>
      ) : null}
      {/* One column on a phone, of the days that have something in them; a week to a row on a desk. */}
      <ul
        aria-label={t("work.layout.calendar")}
        className="grid grid-cols-1 gap-2 sm:grid-cols-7"
        data-testid="work-calendar"
      >
        {monthDays(props.month).map((day, at) => {
          const due = props.items.filter((item) => dayOf(item.due_at) === day);
          return (
            <li
              key={day}
              {...(day === today ? { "aria-current": "date" as const } : {})}
              {...(at === 0 ? { style: { "--first": offset + 1 } as CSSProperties } : {})}
              className={`min-h-16 min-w-0 rounded border p-2 ${day === today ? "border-accent" : "border-border"} ${due.length === 0 && day !== today ? "max-sm:hidden" : ""} ${at === 0 ? "sm:[grid-column-start:var(--first)]" : ""}`}
            >
              <p className="text-sm text-fg-muted">
                {say(day, { weekday: "short", day: "numeric" })}
              </p>
              <ul className="flex flex-col gap-1">
                {due.map((item) => (
                  <li key={item.id}>
                    <button
                      type="button"
                      className="w-full truncate text-left text-sm underline"
                      onClick={() => props.onOpen(item)}
                      aria-label={t("work.select", { identifier: item.identifier })}
                    >
                      {item.title}
                    </button>
                  </li>
                ))}
              </ul>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

/**
 * The timeline: a bar per item, from when it was made to when it is due, against the span every
 * dated item covers. Items with no due date are left out for the calendar's reason.
 */
export function TimelineView(props: { items: WorkItemRow[]; onOpen: ItemAction }) {
  const dated = props.items.filter((item) => item.due_at);
  if (dated.length === 0) {
    return (
      <p role="status" className="text-sm text-fg-subtle">
        {t("work.timeline.none")}
      </p>
    );
  }
  const starts = dated.map((item) => new Date(item.created_at).getTime());
  const ends = dated.map((item) => new Date(item.due_at ?? item.created_at).getTime());
  const from = Math.min(...starts);
  const until = Math.max(...ends);
  const span = Math.max(1, until - from);
  return (
    <ul
      aria-label={t("work.layout.timeline")}
      className="flex flex-col gap-2"
      data-testid="work-timeline"
    >
      {dated.map((item) => {
        const begins = new Date(item.created_at).getTime();
        const finishes = new Date(item.due_at ?? item.created_at).getTime();
        const left = ((begins - from) / span) * 100;
        const width = Math.max(4, ((finishes - begins) / span) * 100);
        return (
          <li key={item.id} className="flex items-center gap-2">
            <Open item={item} onOpen={props.onOpen} />
            <span className="min-w-0 flex-1">
              <span className="relative block h-4 rounded bg-raised">
                <span
                  className="absolute inset-y-0 rounded bg-accent"
                  style={{ left: `${left}%`, width: `${width}%` }}
                  // The bar is decoration; the dates beside it are what is read out.
                  aria-hidden="true"
                />
              </span>
            </span>
            <span className="text-sm text-fg-muted">{dayOf(item.due_at)}</span>
          </li>
        );
      })}
    </ul>
  );
}

/** What is waiting in intake, with the two buttons that empty it (spec §4). */
export function IntakeQueue(props: {
  items: WorkItemRow[];
  busy: boolean;
  onAccept: ItemAction;
  onDecline: ItemAction;
  onOpen: ItemAction;
}) {
  if (props.items.length === 0) {
    return (
      <p role="status" className="text-sm text-fg-subtle">
        {t("work.intake.empty")}
      </p>
    );
  }
  return (
    <ul aria-label={t("work.intake")} className="flex flex-col gap-2" data-testid="work-intake">
      {props.items.map((item) => (
        <li
          key={item.id}
          className="flex flex-wrap items-center gap-2 rounded border border-border p-2"
        >
          <Open item={item} onOpen={props.onOpen} />
          <span className="min-w-0 flex-1 truncate text-sm">{item.title}</span>
          <Button size="sm" disabled={props.busy} onClick={() => props.onAccept(item)}>
            {t("work.intake.accept")}
          </Button>
          <Button
            size="sm"
            variant="ghost"
            disabled={props.busy}
            onClick={() => props.onDecline(item)}
          >
            {t("work.intake.decline")}
          </Button>
        </li>
      ))}
    </ul>
  );
}

function Empty() {
  return (
    <p role="status" className="text-sm text-fg-subtle">
      {t("work.nothing")}
    </p>
  );
}

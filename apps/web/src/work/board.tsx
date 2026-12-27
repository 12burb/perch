import "@perch/ui/i18n/work";
import { Badge, Button, EmptyState, Field, Input, t, useIsMobile } from "@perch/ui";
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import { SquareKanban } from "lucide-react";
import {
  type FormEvent,
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useConfirm } from "../components/confirm.tsx";
import { Loaded } from "../components/loaded.tsx";
import { api, RequestFailed, unwrap } from "../lib/api.ts";
import {
  cyclesQuery,
  intakeQuery,
  meQuery,
  modulesQuery,
  projectsQuery,
  type SavedViewRow,
  sessionQuery,
  viewsQuery,
  type WorkFilter,
  type WorkItemRow,
  workBoardQuery,
  workItemCostQuery,
  workItemQuery,
  workItemsQuery,
} from "../lib/queries.ts";
import { useAppShell } from "../shell/app-shell.tsx";
import { AddItem } from "./add-item.tsx";
import { IntakeQueue, ItemsView, rowsOf, ShowMore } from "./layouts.tsx";
import { refreshWork, useLiveBoard } from "./live.ts";
import { assigneeName, type Person, usePeople } from "./people.ts";
import { Burndown, toProject, useWorkSearch } from "./planning.tsx";
import { Uncommitted } from "./uncommitted.tsx";

/**
 * The board (spec §4 "Work (Plane)"; task 3.13). One column per state, in the order §4 names them,
 * and a card per item.
 *
 * Two of the columns are not opinions. `Running` and `Needs you` are where the agent doing the
 * item is, moved by the session rather than by anybody dragging a card — which is why this
 * listens on the workspace topic and reads again when a `work_item.*` event arrives: the board
 * changes while you are looking at it.
 *
 * Every column is a list of its own, a page at a time, and what narrows them (a view, a cycle, a
 * module, words) is asked of the api: a project has more items than a page can hold, and what is
 * not loaded is still there (ADR-0211).
 *
 * Moving a card by hand is a `<select>` rather than a drag, because a drag is a mouse and this
 * has to work on a phone (spec §4: every flow at 390 px).
 */

const ItemPanel = lazy(async () => ({ default: (await import("./item-panel.tsx")).ItemPanel }));
const QueueBranch = lazy(async () => ({ default: (await import("./agents.tsx")).QueueBranch }));

type Item = WorkItemRow;
type State = Item["state"];

function message(err: unknown): string {
  return err instanceof RequestFailed ? err.message : t("common.error");
}

/** The five layouts of §4, in the order the switcher offers them. */
const LAYOUTS = ["board", "list", "calendar", "timeline", "spreadsheet"] as const;
type Layout = (typeof LAYOUTS)[number];

function layoutOf(value: string | undefined): Layout {
  return LAYOUTS.includes(value as Layout) ? (value as Layout) : "board";
}

/** 1 urgent … 4 low; 0 has no badge at all (spec §4's quick-add writes these as `p1`). */
const PRIORITY = {
  1: "work.priority.1",
  2: "work.priority.2",
  3: "work.priority.3",
  4: "work.priority.4",
} as const;

const TONE: Partial<Record<State, "neutral" | "success" | "danger" | "warning">> = {
  running: "success",
  needs_you: "warning",
  in_review: "neutral",
  done: "success",
  cancelled: "neutral",
};

export function WorkMain(props: { workspaceId: string; workspaceSlug: string }) {
  const navigate = useNavigate();
  const search = useWorkSearch();
  const { setPanel, shell } = useAppShell();
  const mobile = useIsMobile();
  const listed = useQuery(projectsQuery(props.workspaceId));
  const projects = listed.data ?? [];
  const chosen = search.project || projects[0]?.id || "";
  const layout = layoutOf(search.layout);
  useLiveBoard(props.workspaceId, chosen);
  const { view, cycle: cycleId, module: moduleId, q } = search;
  // The sidebar narrows the board without changing what it is: a cycle and a module are filters
  // on top of whatever view is open (task 3.26), and so are words.
  const filter = useMemo<WorkFilter>(
    () => ({
      ...(view ? { view } : {}),
      ...(cycleId ? { cycle: cycleId } : {}),
      ...(moduleId ? { module: moduleId } : {}),
      ...(q ? { q } : {}),
    }),
    [view, cycleId, moduleId, q],
  );
  const board = useQuery(workBoardQuery(props.workspaceId, chosen, filter));
  const cycles = useQuery(cyclesQuery(props.workspaceId, chosen)).data?.cycles ?? [];
  const modules = useQuery(modulesQuery(props.workspaceId, chosen)).data?.modules ?? [];
  const views = useQuery(viewsQuery(props.workspaceId, chosen)).data?.views ?? [];
  const intake = useInfiniteQuery(intakeQuery(props.workspaceId, chosen));
  const me = useQuery(meQuery).data;
  const people = usePeople(props.workspaceId);
  const queryClient = useQueryClient();

  // Stable while the URL is: the panel below is memoised on it, and a new closure every render
  // would rebuild the panel every render.
  const go = useCallback(
    (next: Record<string, string | undefined>) =>
      void navigate({
        to: "/$workspace/$mode",
        params: { workspace: props.workspaceSlug, mode: "work" },
        search: { ...search, ...next },
      }),
    [navigate, search, props.workspaceSlug],
  );

  // Read by its own id, not looked for among the rows: a sub-item, a relation or a link can be to an
  // item that no list on this page holds.
  const opened = useQuery(workItemQuery(search.item ?? ""));
  const stateList = board.data?.states;
  const states = useMemo(() => stateList ?? [], [stateList]);

  const triage = useMutation({
    mutationFn: async (input: { id: string; decision: "accept" | "decline" }) =>
      unwrap(
        input.decision === "accept"
          ? await api.POST("/api/work-items/{id}/intake/accept", {
              params: { path: { id: input.id } },
              body: {},
            })
          : await api.POST("/api/work-items/{id}/intake/decline", {
              params: { path: { id: input.id } },
            }),
      ),
    onSuccess: (item) => refreshWork(queryClient, props.workspaceId, item),
  });
  const forget = useMutation({
    mutationFn: async (id: string) =>
      unwrap(await api.DELETE("/api/views/{id}", { params: { path: { id } } })),
    onSuccess: () => {
      go({ view: undefined });
      void queryClient.invalidateQueries({
        queryKey: viewsQuery(props.workspaceId, chosen).queryKey,
      });
    },
  });

  const { ask, question } = useConfirm();

  // The item somebody opened goes in the shell's panel, which is where §4 puts it. Memoised on
  // what it draws, so the effect below runs when the item changes and not on every render.
  const { data: item, error: missing } = opened;
  const panel = useMemo(() => {
    if (!search.item) return null;
    const waiting = (
      <p role="status" className="p-4 text-sm text-fg-muted">
        {missing ? message(missing) : t("common.loading")}
      </p>
    );
    return {
      title: item?.identifier ?? t("work.item"),
      content: item ? (
        <Suspense fallback={waiting}>
          <ItemPanel
            item={item}
            workspaceId={props.workspaceId}
            states={states}
            onOpen={(other) => go({ item: other.id })}
            onClose={() => go({ item: undefined })}
          />
        </Suspense>
      ) : (
        waiting
      ),
    };
  }, [search.item, item, missing, states, go, props.workspaceId]);

  useEffect(() => {
    setPanel(panel);
    return () => setPanel(null);
  }, [panel, setPanel]);

  const show = () =>
    // On a phone the panel is a sheet over the page, the way Code mode's session pane is.
    shell.onStateChange(
      mobile ? { ...shell.state, mobileSheet: "panel" } : { ...shell.state, panelOpen: true },
    );
  // Opening an item shows the panel, once per item: the person can still fold it away with ⌘.
  // and it stays away until they open one again (the same rule Code mode's sessions follow). Not
  // before the item is there: a page that has just loaded puts its shell in order first.
  const shownFor = useRef<string | null>(null);
  const here = search.item && !opened.isPending ? search.item : null;
  useEffect(() => {
    if (shownFor.current === here) return;
    shownFor.current = here;
    if (here) show();
  });

  if (projects.length === 0) {
    return (
      <Loaded query={listed} className="p-4">
        {() => (
          <EmptyState
            icon={<SquareKanban className="size-8" aria-hidden="true" />}
            title={t("shell.work.emptyTitle")}
            hint={t("shell.work.emptyHint")}
          />
        )}
      </Loaded>
    );
  }

  // The one the URL has already is only folded away.
  const onOpen = (one: { id: string }) => (one.id === search.item ? show() : go({ item: one.id }));
  const cycle = cycles.find((one) => one.id === search.cycle) ?? null;
  const mine = views.find((one) => one.id === view && one.owner_id === me?.id);

  return (
    <section aria-labelledby="board-heading" className="flex min-h-0 flex-col gap-3 p-4">
      <div className="flex flex-wrap items-center gap-3">
        <h2 id="board-heading" className="text-md font-semibold">
          {t("work.board")}
        </h2>
        <label className="flex items-center gap-2 text-sm">
          <span className="text-fg-muted">{t("work.project")}</span>
          <select
            className="min-h-touch rounded border border-border bg-surface px-2 py-1"
            value={chosen}
            onChange={(event) => go(toProject(event.currentTarget.value))}
          >
            {projects.map((project) => (
              <option key={project.id} value={project.id}>
                {project.name}
              </option>
            ))}
          </select>
        </label>

        {/* The five layouts of §4. Which one is in the URL, so a link carries it. */}
        <label className="flex items-center gap-2 text-sm">
          <span className="text-fg-muted">{t("work.layout")}</span>
          <select
            className="min-h-touch rounded border border-border bg-surface px-2 py-1"
            value={layout}
            data-testid="work-layout"
            onChange={(event) => go({ layout: event.currentTarget.value })}
          >
            {LAYOUTS.map((one) => (
              <option key={one} value={one}>
                {t(`work.layout.${one}`)}
              </option>
            ))}
          </select>
        </label>

        <label className="flex items-center gap-2 text-sm">
          <span className="text-fg-muted">{t("work.view")}</span>
          <select
            className="min-h-touch rounded border border-border bg-surface px-2 py-1"
            value={search.view ?? ""}
            data-testid="work-view"
            onChange={(event) => {
              const id = event.currentTarget.value;
              const picked = views.find((one) => one.id === id);
              go({
                view: id || undefined,
                ...(picked ? { layout: picked.layout } : {}),
                item: undefined,
              });
            }}
          >
            <option value="">{t("work.view.none")}</option>
            {views.map((one) => (
              <option key={one.id} value={one.id}>
                {one.name}
              </option>
            ))}
          </select>
        </label>
        {mine ? (
          <Button
            size="sm"
            variant="ghost"
            disabled={forget.isPending}
            onClick={() =>
              ask({
                title: t("work.view.deleteTitle", { name: mine.name }),
                words: t("work.view.deleteWords"),
                action: t("common.delete"),
                onConfirm: () => forget.mutate(mine.id),
              })
            }
          >
            {t("work.view.delete")}
          </Button>
        ) : null}

        <Find q={q ?? ""} onFind={(words) => go({ q: words || undefined })} />

        <SaveView
          workspaceId={props.workspaceId}
          projectId={chosen}
          layout={layout}
          of={board.data?.view}
          filter={filter}
        />
      </div>
      {forget.error ? (
        <p role="alert" className="text-sm text-danger">
          {message(forget.error)}
        </p>
      ) : null}
      {question}

      <AddItem
        key={chosen}
        workspaceId={props.workspaceId}
        projectId={chosen}
        cycleId={cycle && cycle.status !== "closed" ? cycle.id : undefined}
        moduleId={moduleId}
        onOpen={onOpen}
      />

      {cycle ? <Burndown key={cycle.id} workspaceId={props.workspaceId} cycle={cycle} /> : null}

      {search.intake === "1" ? (
        <section aria-label={t("work.intake")} className="flex flex-col gap-2">
          <h3 className="text-sm font-medium">
            {t("work.intake")}
            {intake.data
              ? ` · ${t("work.intake.waiting", { count: intake.data.pages.at(-1)?.total ?? 0 })}`
              : null}
          </h3>
          <Loaded query={intake}>
            {(data) => (
              <IntakeQueue
                items={rowsOf(data)}
                busy={triage.isPending}
                onAccept={(item) => triage.mutate({ id: item.id, decision: "accept" })}
                onDecline={(item) => triage.mutate({ id: item.id, decision: "decline" })}
                onOpen={onOpen}
              />
            )}
          </Loaded>
          <ShowMore query={intake} />
          {triage.error ? (
            <p role="alert" className="text-sm text-danger">
              {message(triage.error)}
            </p>
          ) : null}
        </section>
      ) : null}

      <Loaded query={board}>
        {({ total }) =>
          total === 0 ? <p className="text-sm text-fg-muted">{t("work.empty")}</p> : null
        }
      </Loaded>

      {layout === "board" ? (
        // Columns scroll sideways on a phone and sit side by side on a desk.
        /* biome-ignore lint/a11y/noNoninteractiveTabindex: a region that scrolls on its own has to
           be reachable by a keyboard as well as a thumb (axe: scrollable-region-focusable), and an
           empty board holds nothing focusable to reach it by. Unnamed on purpose: a second landmark
           inside the board's own would be a violation of its own (task 4.11). */
        <div className="flex min-h-0 gap-3 overflow-x-auto pb-2" tabIndex={0}>
          {states.map((state) => (
            <Column
              key={state}
              state={state}
              filter={filter}
              states={states}
              people={people}
              workspaceId={props.workspaceId}
              workspaceSlug={props.workspaceSlug}
              projectId={chosen}
              onOpen={onOpen}
            />
          ))}
        </div>
      ) : (
        <ItemsView
          key={layout}
          layout={layout}
          workspaceId={props.workspaceId}
          projectId={chosen}
          filter={filter}
          properties={board.data?.view?.display.properties}
          cycles={cycles}
          modules={modules}
          people={people}
          month={search.month}
          onMonth={(month) => go({ month })}
          onOpen={onOpen}
        />
      )}
    </section>
  );
}

/** Words that narrow what is on screen, or the `KEY-123` of one item. */
function Find(props: { q: string; onFind: (words: string) => void }) {
  const { q } = props;
  const [words, setWords] = useState(q);
  // What the URL says when something else has changed it. What was sent from here is in the box
  // already, or has been typed on since; and the box itself stays, with whoever is typing in it.
  const sent = useRef(q);
  useEffect(() => {
    if (sent.current !== q) setWords(q);
    sent.current = q;
  }, [q]);
  const find = (next: string) => {
    sent.current = next;
    props.onFind(next);
  };
  return (
    <search>
      <form
        className="flex items-end gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          find(words.trim());
        }}
      >
        <Input
          type="search"
          aria-label={t("work.find")}
          placeholder={t("work.find.hint")}
          value={words}
          maxLength={200}
          // Emptied, by hand or with its own cross, there is nothing left to look for.
          onChange={(event) => {
            setWords(event.currentTarget.value);
            if (!event.currentTarget.value && q) find("");
          }}
        />
        <Button type="submit" size="sm">
          {t("work.find")}
        </Button>
      </form>
    </search>
  );
}

/**
 * Saving what you are looking at (spec §4 "saved views with filters and display properties"): the
 * layout, and whatever the board is narrowed to. Shared by default is wrong — a view
 * is somebody's way of looking at the work before it is the team's.
 */
function SaveView(props: {
  workspaceId: string;
  projectId: string;
  layout: Layout;
  /** The view that is open, which what is on screen is already narrowed by. */
  of?: SavedViewRow | undefined;
  filter: WorkFilter;
}) {
  const queryClient = useQueryClient();
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState<string | null>(null);
  const save = useMutation({
    mutationFn: async (input: { name: string; shared: boolean }) =>
      unwrap(
        await api.POST("/api/workspaces/{ws}/views", {
          params: { path: { ws: props.workspaceId } },
          body: {
            name: input.name,
            project_id: props.projectId,
            layout: props.layout,
            filters: {
              ...props.of?.filters,
              ...(props.filter.cycle ? { cycleId: props.filter.cycle } : {}),
              ...(props.filter.module ? { moduleId: props.filter.module } : {}),
              ...(props.filter.q ? { search: props.filter.q } : {}),
            },
            display: props.of?.display ?? {},
            shared: input.shared,
          },
        }),
      ),
    onSuccess: (view) => {
      setError(null);
      setSaved(view.name);
      void queryClient.invalidateQueries({
        queryKey: ["workspace", props.workspaceId, "views", props.projectId],
      });
    },
    onError: (err) => setError(message(err)),
  });

  function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const data = new FormData(form);
    const name = String(data.get("name") ?? "").trim();
    if (!name || !props.projectId) return;
    save.mutate({ name, shared: data.get("shared") === "on" }, { onSuccess: () => form.reset() });
  }

  return (
    <form onSubmit={onSubmit} className="flex flex-wrap items-end gap-2">
      <Field id="work-view-name" label={t("work.view.name")} error={error}>
        {(control) => <Input {...control} name="name" maxLength={120} autoComplete="off" />}
      </Field>
      <label className="flex items-center gap-1 text-sm">
        <input type="checkbox" name="shared" className="size-4" />
        {t("work.view.shared")}
      </label>
      <Button type="submit" size="sm" disabled={save.isPending}>
        {t("work.view.save")}
      </Button>
      {saved ? (
        <span role="status" className="text-sm text-fg-muted">
          {t("work.view.saved", { name: saved })}
        </span>
      ) : null}
    </form>
  );
}

function Column(props: {
  state: State;
  filter: WorkFilter;
  states: State[];
  people: Person[];
  workspaceId: string;
  workspaceSlug: string;
  projectId: string;
  onOpen: (item: Item) => void;
}) {
  const filter = { ...props.filter, state: props.state };
  const query = useInfiniteQuery(workItemsQuery(props.workspaceId, props.projectId, filter));
  // Not known until the column has been read, and then it is not said to be 0.
  const count = query.data?.pages.at(-1)?.total;
  const state = t(`work.state.${props.state}`);
  return (
    <section
      aria-label={count === undefined ? state : t("work.column", { state, count })}
      className="flex w-64 shrink-0 flex-col gap-2"
    >
      <h3 className="flex items-center gap-2 text-sm font-medium">
        {state}
        <span className="text-fg-muted">{count}</span>
      </h3>
      <Loaded query={query}>{() => null}</Loaded>
      {/* A column scrolls on its own, so a long backlog does not stretch the page. */}
      <ul className="flex max-h-[70vh] flex-col gap-2 overflow-y-auto">
        {rowsOf(query.data).map((item) => (
          <li key={item.id}>
            <Card
              item={item}
              states={props.states}
              who={assigneeName(props.people, item)}
              workspaceId={props.workspaceId}
              workspaceSlug={props.workspaceSlug}
              projectId={props.projectId}
              onOpen={props.onOpen}
            />
          </li>
        ))}
      </ul>
      <ShowMore query={query} />
    </section>
  );
}

/** States where the work is over, and the bill is the whole bill. */
const FINISHED: Partial<Record<State, true>> = { done: true, cancelled: true };

function minutes(ms: number): string {
  const total = Math.round(ms / 60_000);
  if (total < 60) return `${total}m`;
  return `${Math.floor(total / 60)}h ${total % 60}m`;
}

/**
 * What the item cost and where its time went (spec §5.7; task 3.22). Shown on a finished card,
 * because that is the moment the question is asked — and the two clocks are different numbers: the
 * time the item took, and the time an agent spent on it, which is larger when a race ran three at
 * once.
 */
function Cost(props: { item: Item }) {
  const rolled = useQuery({ ...workItemCostQuery(props.item.id), enabled: true }).data;
  if (!rolled) return null;
  const spent = rolled.cost_usd > 0 ? `$${rolled.cost_usd.toFixed(2)}` : t("work.free");
  const turns = rolled.turns === 1 ? t("work.turn") : t("work.turns", { count: rolled.turns });
  const time = minutes(rolled.elapsed_ms);
  return (
    <p className="text-sm text-fg-muted">
      {/* Compact enough for a card at 390 px, read out in full by anything reading it aloud. */}
      <span aria-hidden="true">{t("work.cost", { cost: spent, turns, time })}</span>
      <span className="sr-only">
        {t("work.costLabel", {
          identifier: props.item.identifier,
          cost: spent,
          turns,
          time: minutes(rolled.working_ms),
        })}
      </span>
    </p>
  );
}

export function Card(props: {
  item: Item;
  states: State[];
  /** The name of whoever it is for. */
  who?: string | undefined;
  workspaceId: string;
  workspaceSlug: string;
  projectId: string;
  onOpen: (item: Item) => void;
}) {
  const queryClient = useQueryClient();
  const [error, setError] = useState<string | null>(null);
  const refresh = () => refreshWork(queryClient, props.workspaceId, props.item);

  const move = useMutation({
    mutationFn: async (state: State) =>
      unwrap(
        await api.PATCH("/api/work-items/{id}", {
          params: { path: { id: props.item.id } },
          body: { state },
        }),
      ),
    onSuccess: () => {
      setError(null);
      refresh();
    },
    onError: (err) => setError(message(err)),
  });

  const hand = useMutation({
    mutationFn: async () =>
      unwrap(
        await api.POST("/api/work-items/{id}/start-session", {
          params: { path: { id: props.item.id } },
          body: {},
        }),
      ),
    onSuccess: () => {
      setError(null);
      refresh();
    },
    onError: (err) => setError(message(err)),
  });

  // An item that is not `running` may have an agent that asks something, or one that has failed: in
  // `needs_you`, or wherever somebody has put it since. Only the second can be handed on.
  const session = useQuery({
    ...sessionQuery(props.item.session_id ?? ""),
    enabled: props.item.session_id !== null && props.item.state !== "running",
    staleTime: 0,
  }).data;
  const failed = props.item.state !== "running" && session?.status === "error";

  return (
    <article className="flex flex-col gap-2 rounded border border-border bg-surface p-3">
      <div className="flex items-center gap-2">
        {/* The identifier opens the item in the panel, from every layout including this one. */}
        <button
          type="button"
          className="font-mono text-sm text-fg-muted underline"
          onClick={() => props.onOpen(props.item)}
          aria-label={t("work.select", { identifier: props.item.identifier })}
        >
          {props.item.identifier}
        </button>
        <Badge tone={TONE[props.item.state] ?? "neutral"}>
          {t(`work.type.${props.item.type}`)}
        </Badge>
        {props.item.priority in PRIORITY ? (
          <Badge tone={props.item.priority === 1 ? "danger" : "neutral"}>
            {t(PRIORITY[props.item.priority as keyof typeof PRIORITY])}
          </Badge>
        ) : null}
      </div>
      <p className="text-sm">{props.item.title}</p>
      {props.who || props.item.labels.length > 0 ? (
        <p className="flex flex-wrap items-center gap-2 text-sm text-fg-muted">
          {props.who ? <span>{props.who}</span> : null}
          {props.item.labels.map((label) => (
            <Badge key={label}>{label}</Badge>
          ))}
        </p>
      ) : null}
      <Uncommitted item={props.item} />

      {props.item.session_id ? (
        <Link
          to="/$workspace/code/$project"
          params={{ workspace: props.workspaceSlug, project: props.projectId }}
          search={{ session: props.item.session_id }}
          className="text-sm underline"
        >
          {t("work.openSession")}
        </Link>
      ) : null}
      {props.item.pr_url ? (
        <a href={props.item.pr_url} className="text-sm underline" rel="noreferrer noopener">
          {t("work.openPr")}
        </a>
      ) : null}
      {props.item.thread_root_id ? (
        <span className="text-sm text-fg-muted">{t("work.fromThread")}</span>
      ) : null}
      {FINISHED[props.item.state] ? <Cost item={props.item} /> : null}

      <label className="flex items-center gap-2 text-sm">
        <span className="sr-only">{t("work.moveTo", { identifier: props.item.identifier })}</span>
        <select
          className="min-h-touch w-full rounded border border-border bg-surface px-2 py-1"
          value={props.item.state}
          disabled={move.isPending}
          onChange={(event) => move.mutate(event.currentTarget.value as State)}
        >
          {props.states.map((state) => (
            <option key={state} value={state}>
              {t(`work.state.${state}`)}
            </option>
          ))}
        </select>
      </label>

      {props.item.session_id ? (
        <span className="text-sm text-fg-muted">
          {failed ? t("work.agentFailed") : t("work.watching")}
        </span>
      ) : null}
      {props.item.session_id && !failed ? null : (
        <Button size="sm" disabled={hand.isPending} onClick={() => hand.mutate()}>
          {hand.isPending ? t("work.handing") : t("work.hand")}
        </Button>
      )}
      {props.item.state === "in_review" ? (
        <Suspense fallback={null}>
          <QueueBranch workspaceId={props.workspaceId} item={props.item} />
        </Suspense>
      ) : null}
      {error ? (
        <p role="alert" className="text-sm text-danger">
          {error}
        </p>
      ) : null}
    </article>
  );
}

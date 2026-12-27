import "@perch/ui/i18n/work";
import { Button, Field, Input, SidebarItem, SidebarSection, t } from "@perch/ui";
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate, useParams, useSearch } from "@tanstack/react-router";
import { type FormEvent, useState } from "react";
import { useConfirm } from "../components/confirm.tsx";
import { Loaded } from "../components/loaded.tsx";
import { api, RequestFailed, unwrap } from "../lib/api.ts";
import {
  burndownQuery,
  type CycleRow,
  cyclesQuery,
  intakeQuery,
  type MyWorkspace,
  modulesQuery,
  projectsQuery,
  viewsQuery,
} from "../lib/queries.ts";
import { SectionNote } from "../shell/section-note.tsx";

/**
 * Work mode's sidebar (spec §4: "sidebar projects, cycles, modules, views, intake") and the
 * burndown that goes with a cycle (task 3.26).
 *
 * Which project, which cycle, which view, and whether intake is open all live in the URL, the way
 * the Inbox's four sections do (task 2.10): a sidebar item is a link, a view somebody saved can be
 * sent to somebody else, and a reload lands where you were.
 */

export type WorkSearch = {
  project?: string;
  cycle?: string;
  module?: string;
  view?: string;
  layout?: string;
  intake?: string;
  item?: string;
  /** Words the board is narrowed by. */
  q?: string;
  /** The calendar's month, `YYYY-MM`. */
  month?: string;
};

/** Another project's board: everything the URL narrows it by belongs to the project left behind. */
export function toProject(project: string) {
  return {
    project,
    cycle: undefined,
    module: undefined,
    view: undefined,
    item: undefined,
    q: undefined,
  } satisfies { [K in keyof WorkSearch]?: string | undefined };
}

/** What Work mode is looking at right now, out of the URL. */
export function useWorkSearch(): WorkSearch {
  return useSearch({ strict: false }) as WorkSearch;
}

function message(err: unknown): string {
  return err instanceof RequestFailed ? err.message : t("common.error");
}

/** Everything a sidebar section needs to send somebody somewhere in Work mode. */
function useGo(workspace: MyWorkspace) {
  const navigate = useNavigate();
  const search = useWorkSearch();
  const params = useParams({ strict: false }) as { mode?: string };
  return {
    here: params.mode === "work",
    search,
    go: (next: WorkSearch) =>
      void navigate({
        to: "/$workspace/$mode",
        params: { workspace: workspace.slug, mode: "work" },
        search: { ...search, ...next },
      }),
  };
}

/** The projects a board can be about. Choosing one is what the rest of the sidebar is about. */
export function WorkProjectsSection(props: { workspace: MyWorkspace }) {
  const known = useQuery(projectsQuery(props.workspace.id));
  const projects = known.data ?? [];
  const { here, search, go } = useGo(props.workspace);
  const chosen = search.project || projects[0]?.id || "";
  return (
    <SidebarSection title={t("shell.work.projects")}>
      <SectionNote query={known} count={projects.length} empty={t("shell.work.projectsEmpty")} />
      {projects.map((project) => (
        <SidebarItem
          key={project.id}
          label={project.name}
          active={here && chosen === project.id}
          onSelect={() => go(toProject(project.id))}
        />
      ))}
    </SidebarSection>
  );
}

/** A project's cycles, and the form that adds one. Choosing a cycle narrows the board to it. */
export function CyclesSection(props: { workspace: MyWorkspace }) {
  const { here, search, go } = useGo(props.workspace);
  const known = useQuery(projectsQuery(props.workspace.id));
  const projects = known.data ?? [];
  const projectId = search.project || projects[0]?.id || "";
  const listed = useQuery(cyclesQuery(props.workspace.id, projectId));
  const cycles = listed.data?.cycles ?? [];
  const queryClient = useQueryClient();
  const [error, setError] = useState<string | null>(null);

  const add = useMutation({
    mutationFn: async (body: { name: string; starts_at?: string; ends_at?: string }) =>
      unwrap(
        await api.POST("/api/workspaces/{ws}/projects/{project}/cycles", {
          params: { path: { ws: props.workspace.id, project: projectId } },
          body,
        }),
      ),
    onSuccess: () => {
      setError(null);
      void queryClient.invalidateQueries({
        queryKey: ["workspace", props.workspace.id, "cycles", projectId],
      });
    },
    onError: (err) => setError(message(err)),
  });

  function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const data = new FormData(form);
    const name = String(data.get("name") ?? "").trim();
    if (!name || !projectId) return;
    // Days, whole ones: the last is in the cycle.
    const [starts, ends] = [data.get("starts"), data.get("ends")];
    const body = {
      name,
      ...(starts ? { starts_at: `${starts}T00:00:00Z` } : {}),
      ...(ends ? { ends_at: `${ends}T23:59:59Z` } : {}),
    };
    add.mutate(body, { onSuccess: () => form.reset() });
  }

  return (
    <SidebarSection title={t("shell.work.cycles")}>
      {/* With no project there is nothing to ask for, and what is known is the projects. */}
      <SectionNote
        query={projectId ? listed : known}
        count={cycles.length}
        empty={t("shell.work.cyclesEmpty")}
      />
      {cycles.map((cycle) => (
        <SidebarItem
          key={cycle.id}
          label={`${cycle.name} · ${t(`work.cycle.status.${cycle.status}`)}`}
          active={here && search.cycle === cycle.id}
          onSelect={() =>
            go({ cycle: search.cycle === cycle.id ? undefined : cycle.id, item: undefined })
          }
        />
      ))}
      <li className="px-2 py-1">
        <form onSubmit={onSubmit} className="flex flex-col gap-1">
          <Field id="work-cycle-name" label={t("work.cycle.name")} error={error}>
            {(control) => <Input {...control} name="name" maxLength={120} autoComplete="off" />}
          </Field>
          {(["starts", "ends"] as const).map((end) => (
            <Field key={end} id={`work-cycle-${end}`} label={t(`work.cycle.${end}`)}>
              {(control) => <Input {...control} name={end} type="date" />}
            </Field>
          ))}
          <Button type="submit" size="sm" disabled={add.isPending || !projectId}>
            {t("work.cycle.add")}
          </Button>
        </form>
      </li>
    </SidebarSection>
  );
}

/** A project's modules, and the form that adds one. */
export function ModulesSection(props: { workspace: MyWorkspace }) {
  const { here, search, go } = useGo(props.workspace);
  const known = useQuery(projectsQuery(props.workspace.id));
  const projects = known.data ?? [];
  const projectId = search.project || projects[0]?.id || "";
  const listed = useQuery(modulesQuery(props.workspace.id, projectId));
  const modules = listed.data?.modules ?? [];
  const queryClient = useQueryClient();
  const [error, setError] = useState<string | null>(null);

  const add = useMutation({
    mutationFn: async (name: string) =>
      unwrap(
        await api.POST("/api/workspaces/{ws}/projects/{project}/modules", {
          params: { path: { ws: props.workspace.id, project: projectId } },
          body: { name },
        }),
      ),
    onSuccess: () => {
      setError(null);
      void queryClient.invalidateQueries({
        queryKey: ["workspace", props.workspace.id, "modules", projectId],
      });
    },
    onError: (err) => setError(message(err)),
  });

  function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const name = String(new FormData(form).get("name") ?? "").trim();
    if (!name || !projectId) return;
    add.mutate(name, { onSuccess: () => form.reset() });
  }

  return (
    <SidebarSection title={t("shell.work.modules")}>
      {/* With no project there is nothing to ask for, and what is known is the projects. */}
      <SectionNote
        query={projectId ? listed : known}
        count={modules.length}
        empty={t("shell.work.modulesEmpty")}
      />
      {modules.map((one) => (
        <SidebarItem
          key={one.id}
          label={one.name}
          active={here && search.module === one.id}
          onSelect={() =>
            go({ module: search.module === one.id ? undefined : one.id, item: undefined })
          }
        />
      ))}
      <li className="px-2 py-1">
        <form onSubmit={onSubmit} className="flex items-end gap-1">
          <Field id="work-module-name" label={t("work.module.name")} error={error}>
            {(control) => <Input {...control} name="name" maxLength={120} autoComplete="off" />}
          </Field>
          <Button type="submit" size="sm" disabled={add.isPending || !projectId}>
            {t("work.module.add")}
          </Button>
        </form>
      </li>
    </SidebarSection>
  );
}

/** The views this person can see: their own, and the ones somebody shared. */
export function ViewsSection(props: { workspace: MyWorkspace }) {
  const { here, search, go } = useGo(props.workspace);
  const known = useQuery(projectsQuery(props.workspace.id));
  const projects = known.data ?? [];
  const projectId = search.project || projects[0]?.id || "";
  const listed = useQuery(viewsQuery(props.workspace.id, projectId));
  const views = listed.data?.views ?? [];
  return (
    <SidebarSection title={t("shell.work.views")}>
      <SidebarItem
        label={t("work.view.none")}
        active={here && !search.view}
        onSelect={() => go({ view: undefined, item: undefined })}
      />
      {/* With no project there is nothing to ask for, and what is known is the projects. */}
      <SectionNote
        query={projectId ? listed : known}
        count={views.length}
        empty={t("shell.work.viewsEmpty")}
      />
      {views.map((view) => (
        <SidebarItem
          key={view.id}
          label={view.name}
          active={here && search.view === view.id}
          onSelect={() => go({ view: view.id, layout: view.layout, item: undefined })}
        />
      ))}
    </SidebarSection>
  );
}

/** What is waiting to be triaged, with how much of it there is. */
export function IntakeSection(props: { workspace: MyWorkspace }) {
  const { here, search, go } = useGo(props.workspace);
  const known = useQuery(projectsQuery(props.workspace.id));
  const projects = known.data ?? [];
  const projectId = search.project || projects[0]?.id || "";
  const queue = useInfiniteQuery(intakeQuery(props.workspace.id, projectId));
  const waiting = queue.data?.pages.at(-1)?.total ?? 0;
  return (
    <SidebarSection title={t("shell.work.intake")}>
      <SidebarItem
        label={t("work.intake")}
        active={here && search.intake === "1"}
        {...(waiting > 0 ? { unread: waiting } : {})}
        onSelect={() => go({ intake: search.intake === "1" ? undefined : "1", item: undefined })}
      />
      <SectionNote
        query={projectId ? queue : known}
        count={waiting}
        empty={t("shell.work.intakeEmpty")}
      />
    </SidebarSection>
  );
}

/**
 * The burndown of the cycle somebody is looking at (spec §4 "cycles with burndown and agent
 * throughput"). Bars rather than a canvas: it has to be readable at 390 px and by a screen reader,
 * and every day's numbers are in the table underneath the drawing.
 */
export function Burndown(props: { workspaceId: string; cycle: CycleRow }) {
  const { cycle } = props;
  const queryClient = useQueryClient();
  const burndown = useQuery(burndownQuery(cycle.id));
  const chart = burndown.data;
  const { ask, question } = useConfirm();
  const [closed, setClosed] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);

  const close = useMutation({
    mutationFn: async () =>
      unwrap(
        await api.POST("/api/cycles/{id}/close", {
          params: { path: { id: cycle.id } },
          body: {},
        }),
      ),
    onSuccess: (result) => {
      setError(null);
      setClosed(result.carried_over);
      void queryClient.invalidateQueries({ queryKey: ["cycle", cycle.id, "burndown"] });
      void queryClient.invalidateQueries({ queryKey: ["workspace", props.workspaceId] });
    },
    onError: (err) => setError(message(err)),
  });

  if (!chart) return <Loaded query={burndown}>{() => null}</Loaded>;
  if (chart.scope === 0) {
    return (
      <p role="status" className="text-sm text-fg-subtle">
        {t("work.burndown.empty")}
      </p>
    );
  }
  const highest = Math.max(1, ...chart.days.flatMap((day) => [day.remaining, day.ideal]));
  const tall = (items: number) => `${Math.round((items / highest) * 100)}%`;
  return (
    <section
      aria-label={t("work.burndown")}
      data-testid="work-burndown"
      className="flex flex-col gap-2"
    >
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="text-sm font-medium">
          {t("work.burndown")} · {cycle.name}
        </h3>
        <span className="text-sm text-fg-muted">
          {t("work.burndown.scope", { done: chart.done, scope: chart.scope })}
        </span>
        {cycle.status === "closed" ? null : (
          <Button
            size="sm"
            variant="ghost"
            disabled={close.isPending}
            onClick={() =>
              ask({
                title: t("work.cycle.closeTitle", { name: cycle.name }),
                words: t("work.cycle.closeWords"),
                action: t("work.cycle.close"),
                onConfirm: () => close.mutate(),
              })
            }
          >
            {close.isPending ? t("work.cycle.closing") : t("work.cycle.close")}
          </Button>
        )}
      </div>
      {question}
      {closed === null ? null : (
        <p role="status" className="text-sm text-fg-muted" data-testid="work-cycle-closed">
          {t("work.cycle.closed", { count: closed })}
        </p>
      )}
      {error ? (
        <p role="alert" className="text-sm text-danger">
          {error}
        </p>
      ) : null}
      {/* The drawing is decoration; the list below it is the data, and it is what is read out. */}
      <div aria-hidden="true" className="flex h-24 items-end gap-1 overflow-x-auto">
        {chart.days.map((day) => (
          <span key={day.date} className="relative h-full w-3 shrink-0">
            <span
              className="absolute inset-x-0 bottom-0 rounded-t bg-accent"
              style={{ height: tall(day.remaining) }}
            />
            {/* Where an even pace would be: a line across the bars. */}
            <span
              className="absolute -inset-x-0.5 border-fg border-t-2"
              style={{ bottom: tall(day.ideal) }}
            />
          </span>
        ))}
      </div>
      <p className="text-sm text-fg-muted">{t("work.burndown.pace")}</p>
      <ul className="max-h-40 overflow-y-auto text-sm text-fg-muted">
        {/* A cycle is at most ninety days, which is what the API will draw. */}
        {chart.days.map((day, at) => (
          <li key={day.date}>
            {t("work.burndown.day", {
              date: day.date,
              remaining: day.remaining,
              ideal: Math.round(day.ideal * 10) / 10,
              done: day.done,
              agent: chart.throughput[at]?.by_agent ?? 0,
            })}
          </li>
        ))}
      </ul>
    </section>
  );
}

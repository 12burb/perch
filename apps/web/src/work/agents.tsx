import "@perch/ui/i18n/work";
import { Badge, Button, Input, Label, Textarea, t } from "@perch/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { type FormEvent, useId, useState } from "react";
import { RaceCard } from "../chat/race-card.tsx";
import { ENGINES } from "../code/engines.ts";
import { Loaded } from "../components/loaded.tsx";
import { api, RequestFailed, unwrap } from "../lib/api.ts";
import {
  itemRacesQuery,
  mergeQueueQuery,
  type WorkItemFull,
  type WorkItemRow,
} from "../lib/queries.ts";

/**
 * What becomes of the agents' work on an item (spec §5.7): its branch waits in the merge queue and
 * lands, and several engines are asked for the same thing at once. Loaded when it is shown.
 */

function message(err: unknown): string | null {
  return err ? (err instanceof RequestFailed ? err.message : t("common.error")) : null;
}

const LANDING = {
  waiting: "neutral",
  landing: "warning",
  landed: "success",
  failed: "danger",
  cancelled: "neutral",
} as const;

/** Where the item's branch is in the queue, and the way in and out of it. */
export function QueueBranch(props: { workspaceId: string; item: WorkItemRow }) {
  const { workspaceId, item } = props;
  const queryClient = useQueryClient();
  const queue = mergeQueueQuery(workspaceId, item.project_id);
  const entry = useQuery(queue).data?.findLast((one) => one.work_item_id === item.id);
  const path = { ws: workspaceId, project: item.project_id };
  const move = useMutation({
    mutationFn: async (leaving: string | null) =>
      unwrap(
        leaving
          ? await api.DELETE("/api/workspaces/{ws}/projects/{project}/merge-queue/{entry}", {
              params: { path: { ...path, entry: leaving } },
            })
          : await api.POST("/api/workspaces/{ws}/projects/{project}/merge-queue", {
              params: { path },
              body: { work_item_id: item.id },
            }),
      ),
    onSettled: () => queryClient.invalidateQueries({ queryKey: queue.queryKey }),
  });
  const waiting = entry?.state === "waiting";
  return (
    <div className="flex flex-wrap items-center gap-2 text-sm" data-testid="work-queue">
      {entry ? (
        <span role="status" className="flex min-w-0 flex-wrap items-center gap-2">
          <Badge tone={LANDING[entry.state]}>{t(`work.queue.${entry.state}`)}</Badge>
          <span className="min-w-0 break-all font-mono text-fg-muted">{entry.branch}</span>
          {entry.state === "failed" && entry.detail ? (
            <span className="max-h-24 w-full overflow-auto whitespace-pre-wrap break-words text-fg-muted">
              {entry.detail}
            </span>
          ) : null}
        </span>
      ) : null}
      {entry?.state === "landing" ? null : (
        <Button
          size="sm"
          disabled={move.isPending}
          onClick={() => move.mutate(waiting ? entry.id : null)}
        >
          {t(waiting ? "work.queue.leave" : "work.queue.join")}
        </Button>
      )}
      {move.error ? (
        <p role="alert" className="text-danger">
          {message(move.error)}
        </p>
      ) : null}
    </div>
  );
}

type Runner = { engine: (typeof ENGINES)[number]; agent: string };

function RaceForm(props: { workspaceId: string; item: WorkItemFull; onStarted: () => void }) {
  const { item } = props;
  const ids = useId();
  const [runners, setRunners] = useState<Runner[]>([
    { engine: "acp", agent: "" },
    { engine: "opencode", agent: "" },
  ]);
  const [prompt, setPrompt] = useState(`${item.title}\n\n${item.description}`.trim());
  const start = useMutation({
    mutationFn: async () =>
      unwrap(
        await api.POST("/api/workspaces/{ws}/projects/{project}/races", {
          params: { path: { ws: props.workspaceId, project: item.project_id } },
          body: {
            prompt,
            work_item_id: item.id,
            runners: runners.map(({ engine, agent }) => ({
              engine,
              ...(agent.trim() ? { agent: agent.trim() } : {}),
            })),
          },
        }),
      ),
    onSuccess: props.onStarted,
  });
  const change = (at: number, next: Partial<Runner>) =>
    setRunners(runners.map((one, i) => (i === at ? { ...one, ...next } : one)));
  function onSubmit(event: FormEvent) {
    event.preventDefault();
    start.mutate();
  }
  return (
    <form onSubmit={onSubmit} aria-label={t("work.race.start")} className="flex flex-col gap-2">
      <Label htmlFor={`${ids}-prompt`}>{t("work.race.prompt")}</Label>
      <Textarea
        id={`${ids}-prompt`}
        required
        rows={4}
        value={prompt}
        onChange={(event) => setPrompt(event.currentTarget.value)}
      />
      {runners.map((runner, at) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: a row is its place, and only the last one goes
        <fieldset key={at} className="flex flex-wrap items-center gap-2">
          <legend className="text-sm text-fg-muted">{t("work.race.engine", { at: at + 1 })}</legend>
          <select
            aria-label={t("work.race.engineOf", { at: at + 1 })}
            className="min-h-touch rounded border border-border bg-surface px-2 py-1 text-sm"
            value={runner.engine}
            onChange={(event) =>
              change(at, { engine: event.currentTarget.value as Runner["engine"] })
            }
          >
            {ENGINES.map((one) => (
              <option key={one}>{one}</option>
            ))}
          </select>
          <Input
            aria-label={t("work.race.agentOf", { at: at + 1 })}
            placeholder={t("work.race.agent")}
            className="min-w-0 flex-1"
            autoComplete="off"
            value={runner.agent}
            onChange={(event) => change(at, { agent: event.currentTarget.value })}
          />
        </fieldset>
      ))}
      <div className="flex flex-wrap gap-2">
        <Button type="submit" size="sm" variant="primary" disabled={start.isPending}>
          {t("work.race.go")}
        </Button>
        {runners.length < 8 ? (
          <Button
            size="sm"
            variant="ghost"
            onClick={() => setRunners([...runners, { engine: "cli-harness", agent: "" }])}
          >
            {t("work.race.more")}
          </Button>
        ) : null}
        {runners.length > 2 ? (
          <Button size="sm" variant="ghost" onClick={() => setRunners(runners.slice(0, -1))}>
            {t("work.race.fewer")}
          </Button>
        ) : null}
      </div>
      {start.error ? (
        <p role="alert" className="text-sm text-danger">
          {message(start.error)}
        </p>
      ) : null}
    </form>
  );
}

export function Agents(props: { workspaceId: string; item: WorkItemFull }) {
  const { workspaceId, item } = props;
  const queryClient = useQueryClient();
  const [racing, setRacing] = useState(false);
  const query = itemRacesQuery(workspaceId, item.project_id, item.id);
  const ran = useQuery(query);
  const races = ran.data ?? [];
  return (
    <section aria-label={t("work.agents")} className="flex flex-col gap-2">
      <h3 className="text-sm font-medium">{t("work.agents")}</h3>
      <QueueBranch workspaceId={workspaceId} item={item} />
      <Button
        size="sm"
        className="self-start"
        aria-expanded={racing}
        onClick={() => setRacing(!racing)}
      >
        {t("work.race.start")}
      </Button>
      {racing ? (
        <RaceForm
          workspaceId={workspaceId}
          item={item}
          onStarted={() => {
            setRacing(false);
            void queryClient.invalidateQueries({ queryKey: query.queryKey });
          }}
        />
      ) : null}
      {ran.isError ? <Loaded query={ran}>{() => null}</Loaded> : null}
      {races.map((race) => (
        <RaceCard
          key={race.id}
          block={{ raceId: race.id, state: race.state }}
          authorType="system"
        />
      ))}
    </section>
  );
}

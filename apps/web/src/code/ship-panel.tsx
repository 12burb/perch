/**
 * Shipping a project, and looking at its database (spec §5.5; task 2.15).
 *
 * Two drawer tabs that both run on a connection. Deploy asks the provider to build this project and
 * says so in a channel — the card in the thread is the deploy's record, and this panel keeps asking
 * the provider until the build stops moving, so the card in chat fills itself in. Database lists
 * what a connection's database has and runs one read; a statement that writes is refused here the
 * same way it is refused by the api, because a panel that reads should say so before you press it.
 */
import "@perch/ui/i18n/code";
import { Badge, Button, EmptyState, Field, Input, t } from "@perch/ui";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useEffect, useId, useState } from "react";
import { Loaded } from "../components/loaded.tsx";
import { api, RequestFailed, unwrap } from "../lib/api.ts";
import { shownRows } from "../lib/paged.ts";
import { channelsQuery, connectionsQuery, mayDeployQuery, projectsQuery } from "../lib/queries.ts";
import { type Deployed, type Deployment, useDeploys } from "./deploy-store.ts";
import { RepoAddressForm } from "./repo-address.tsx";

function message(error: unknown): string {
  return error instanceof RequestFailed ? error.message : t("common.error");
}

const DONE = new Set(["ready", "error", "canceled"]);
const TONE: Record<Deployment["state"], "accent" | "neutral" | "danger" | "success"> = {
  queued: "neutral",
  building: "accent",
  ready: "success",
  error: "danger",
  canceled: "neutral",
};

/** The Deploy button, and the one card it keeps up to date. */
export function DeployPanel(props: { workspaceId: string; projectId: string }) {
  const id = useId();
  const connections = useQuery(connectionsQuery(props.workspaceId));
  const channels = useQuery(channelsQuery(props.workspaceId));
  const projects = useQuery(projectsQuery(props.workspaceId));
  const may = useQuery(mayDeployQuery(props.workspaceId, props.projectId));
  const project = (projects.data ?? []).find((row) => row.id === props.projectId);
  const [connectionId, setConnectionId] = useState("");
  const [channelId, setChannelId] = useState("");
  const [target, setTarget] = useState<"preview" | "production">("preview");
  const deployed = useDeploys((store) => store.last[props.projectId] ?? null);
  const setDeployed = useDeploys((store) => store.set);
  const deployment = deployed?.deployment ?? null;
  const [error, setError] = useState<string | null>(null);

  // Only a connection that can deploy: the rest of the list would be a choice with one right answer.
  const deployable = (connections.data ?? []).filter((row) => row.provider === "vercel");
  // And only a channel the card can be posted in: one they are in, that is not archived.
  const named = (channels.data ?? []).filter((row) => row.name && row.member && !row.archived);
  const chosenConnection = connectionId || (deployable[0]?.id ?? "");
  const chosenChannel = channelId || (named[0]?.id ?? "");

  const start = useMutation({
    mutationFn: async (connectionId: string) => ({
      connectionId,
      deployment: unwrap(
        await api.POST("/api/workspaces/{ws}/projects/{project}/deploys", {
          params: { path: { ws: props.workspaceId, project: props.projectId } },
          body: { connection_id: connectionId, channel_id: chosenChannel, target },
        }),
      ) as Deployment,
    }),
    onSuccess: (made) => {
      setError(null);
      setDeployed(props.projectId, made);
    },
    onError: (err) => setError(message(err)),
  });

  const refresh = useMutation({
    mutationFn: async ({ connectionId, deployment }: Deployed) => ({
      connectionId,
      deployment: unwrap(
        await api.POST("/api/workspaces/{ws}/projects/{project}/deploys/refresh", {
          params: { path: { ws: props.workspaceId, project: props.projectId } },
          // The one it was made on, which its card knows too; the choice above may be another by now.
          body: { connection_id: connectionId, message_id: deployment.message_id },
        }),
      ) as Deployment,
    }),
    onSuccess: (now) => {
      setError(null);
      setDeployed(props.projectId, now);
    },
    onError: (err) => setError(message(err)),
  });

  // A build takes minutes, so the panel asks again until it stops moving. The api follows it too, for
  // the card in the thread and whoever looks at that (ADR-0223).
  const pending = deployed && !DONE.has(deployed.deployment.state) ? deployed : null;
  const ask = refresh.mutate;
  useEffect(() => {
    if (!pending) return;
    const timer = setInterval(() => ask(pending), 5_000);
    return () => clearInterval(timer);
  }, [pending, ask]);

  // Where the policy leaves it to an admin; the api says so too, when this did not load.
  const refused = may.data && !may.data[target];

  if (deployable.length === 0) {
    return (
      <Loaded query={connections} className="p-2">
        {() => <EmptyState title={t("deploy.noConnection")} hint={t("deploy.noConnectionHint")} />}
      </Loaded>
    );
  }

  // A git-based deploy needs a repository. A project made empty and pushed somewhere later has one
  // and has never been able to say so, so the panel asks rather than refusing.
  if (project && !project.repo_url) {
    return (
      <section aria-label={t("deploy.title")} className="flex flex-col gap-3 p-2">
        <p className="text-sm text-fg-muted">{t("deploy.noRepo")}</p>
        <RepoAddressForm
          workspaceId={props.workspaceId}
          projectId={props.projectId}
          address=""
          hint={t("deploy.repoHint")}
        />
      </section>
    );
  }

  return (
    <section aria-label={t("deploy.title")} className="flex flex-col gap-3 p-2">
      <p className="text-sm text-fg-muted">{t("deploy.hint")}</p>
      <div className="flex flex-wrap items-end gap-2">
        <Field id={`${id}-connection`} label={t("deploy.connection")}>
          {(control) => (
            <select
              {...control}
              className="h-9 rounded border border-border bg-surface px-2"
              value={chosenConnection}
              onChange={(event) => setConnectionId(event.target.value)}
            >
              {deployable.map((row) => (
                <option key={row.id} value={row.id}>
                  {row.account ?? row.provider_name}
                </option>
              ))}
            </select>
          )}
        </Field>
        <Field id={`${id}-channel`} label={t("deploy.channel")}>
          {(control) => (
            <select
              {...control}
              className="h-9 rounded border border-border bg-surface px-2"
              value={chosenChannel}
              onChange={(event) => setChannelId(event.target.value)}
            >
              {named.map((row) => (
                <option key={row.id} value={row.id}>
                  #{row.name}
                </option>
              ))}
            </select>
          )}
        </Field>
        <Field id={`${id}-target`} label={t("deploy.target")}>
          {(control) => (
            <select
              {...control}
              className="h-9 rounded border border-border bg-surface px-2"
              value={target}
              onChange={(event) => setTarget(event.target.value as "preview" | "production")}
            >
              <option value="preview">{t("deploy.target.preview")}</option>
              <option value="production">{t("deploy.target.production")}</option>
            </select>
          )}
        </Field>
        <Button
          variant="primary"
          disabled={start.isPending || !chosenConnection || !chosenChannel || refused}
          aria-describedby={refused ? `${id}-refused` : undefined}
          onClick={() => start.mutate(chosenConnection)}
        >
          {start.isPending ? t("deploy.starting") : t("deploy.start")}
        </Button>
      </div>
      {refused ? (
        <p id={`${id}-refused`} role="status" className="text-sm text-fg-muted">
          {t(`deploy.refused.${target}`)}
        </p>
      ) : null}
      {channels.isError ? <Loaded query={channels}>{() => null}</Loaded> : null}

      {deployed && deployment ? (
        <div
          data-testid="deployment"
          className="flex flex-wrap items-center gap-2 rounded border border-border p-2"
        >
          <Badge tone={TONE[deployment.state]}>{t(`deploy.state.${deployment.state}`)}</Badge>
          {deployment.url ? (
            <a
              className="break-all text-sm text-accent underline"
              href={deployment.url}
              target="_blank"
              rel="noreferrer"
            >
              {deployment.url}
            </a>
          ) : (
            <span role="status" className="text-sm text-fg-muted">
              {t("deploy.waiting")}
            </span>
          )}
          <Button
            size="sm"
            variant="ghost"
            className="ml-auto"
            disabled={refresh.isPending}
            onClick={() => refresh.mutate(deployed)}
          >
            {t("deploy.refresh")}
          </Button>
        </div>
      ) : null}

      {error ? (
        <p role="alert" className="text-sm text-danger">
          {error}
        </p>
      ) : null}
    </section>
  );
}

/** A value of a row as it is: a null is not an empty string, and json is not `[object Object]`. */
function Cell({ value }: { value: unknown }) {
  if (value === null || value === undefined) {
    return <span className="text-fg-subtle italic">{t("db.null")}</span>;
  }
  return typeof value === "object" ? JSON.stringify(value) : String(value);
}

type Table = {
  schema: string;
  name: string;
  rows: number | null;
  columns: { name: string; type: string; nullable: boolean }[];
};

/** The schema browser, and one read-only query box. */
export function DbPanel(props: { workspaceId: string }) {
  const id = useId();
  const connections = useQuery(connectionsQuery(props.workspaceId));
  const [connectionId, setConnectionId] = useState("");
  const [open, setOpen] = useState<string | null>(null);
  const [sql, setSql] = useState("");
  // Ground rule 7: a schema with thousands of tables, or a `select *` over a big table, is drawn a
  // page at a time, with a page more each time the person asks (ADR-0167's `shownRows`).
  const [tablePages, setTablePages] = useState(1);
  const [rowPages, setRowPages] = useState(1);

  // Which connections have a database Perch can browse comes from their manifests.
  const browsable = (connections.data ?? []).filter((row) => row.provider === "supabase");
  const chosen = connectionId || (browsable[0]?.id ?? "");

  const tables = useQuery({
    queryKey: ["workspace", props.workspaceId, "connections", chosen, "db", "tables"],
    enabled: chosen !== "",
    queryFn: async () =>
      unwrap(
        await api.GET("/api/workspaces/{ws}/connections/{id}/db/tables", {
          params: { path: { ws: props.workspaceId, id: chosen }, query: {} },
        }),
      ).tables as Table[],
  });

  const run = useMutation({
    mutationFn: async () =>
      unwrap(
        await api.POST("/api/workspaces/{ws}/connections/{id}/db/query", {
          params: { path: { ws: props.workspaceId, id: chosen } },
          body: { sql },
        }),
      ),
    onMutate: () => setRowPages(1),
  });

  // Of the statement that ran last here: a reset forgets it, and one still on its way with it.
  const result = run.data ?? null;
  const shownTables = shownRows(tables.data ?? [], tablePages);
  const shownResult = result ? shownRows(result.rows, rowPages) : null;

  if (browsable.length === 0) {
    return (
      <Loaded query={connections} className="p-2">
        {() => <EmptyState title={t("db.noConnection")} hint={t("db.noConnectionHint")} />}
      </Loaded>
    );
  }

  return (
    <section aria-label={t("db.title")} className="flex flex-col gap-3 p-2">
      <div className="flex flex-wrap items-end gap-2">
        <Field id={`${id}-connection`} label={t("db.connection")}>
          {(control) => (
            <select
              {...control}
              className="h-9 rounded border border-border bg-surface px-2"
              value={chosen}
              onChange={(event) => {
                setConnectionId(event.target.value);
                setTablePages(1);
                // All of it is about the database that was picked before.
                setRowPages(1);
                setOpen(null);
                run.reset();
              }}
            >
              {browsable.map((row) => (
                <option key={row.id} value={row.id}>
                  {row.account ?? row.provider_name}
                </option>
              ))}
            </select>
          )}
        </Field>
        <Badge>{t("db.readOnly")}</Badge>
      </div>

      {(tables.data ?? []).length === 0 ? (
        <Loaded query={tables}>
          {() => <EmptyState title={t("db.empty")} hint={t("db.emptyHint")} className="py-6" />}
        </Loaded>
      ) : (
        <ul aria-label={t("db.tables")} className="flex flex-col gap-1">
          {shownTables.rows.map((table) => {
            const key = `${table.schema}.${table.name}`;
            return (
              <li key={key} className="rounded border border-border">
                <button
                  type="button"
                  aria-expanded={open === key}
                  onClick={() => setOpen(open === key ? null : key)}
                  className="flex w-full items-center gap-2 px-2 py-1 text-left text-sm"
                >
                  <span className="font-medium">{key}</span>
                  {table.rows === null ? null : (
                    <span className="text-fg-muted">{t("db.rows", { count: table.rows })}</span>
                  )}
                </button>
                {open === key ? (
                  <ul className="flex flex-col gap-0.5 border-t border-border px-2 py-1">
                    {table.columns.map((column) => (
                      <li key={column.name} className="flex gap-2 font-mono text-xs">
                        <span>{column.name}</span>
                        <span className="text-fg-muted">{column.type}</span>
                        {column.nullable ? <span className="text-fg-subtle">null</span> : null}
                      </li>
                    ))}
                  </ul>
                ) : null}
              </li>
            );
          })}
        </ul>
      )}
      {shownTables.hidden > 0 ? (
        <Button
          variant="secondary"
          size="sm"
          className="self-start"
          onClick={() => setTablePages(tablePages + 1)}
        >
          {t("ui.showMore", { count: shownTables.hidden })}
        </Button>
      ) : null}

      <div className="flex flex-wrap items-end gap-2 [&>*:first-child]:flex-1">
        <Field id={`${id}-sql`} label={t("db.sql")} hint={t("db.sqlHint")}>
          {(control) => (
            <Input
              {...control}
              value={sql}
              spellCheck={false}
              className="font-mono"
              onChange={(event) => setSql(event.target.value)}
            />
          )}
        </Field>
        <Button disabled={run.isPending || !sql.trim()} onClick={() => run.mutate()}>
          {t("db.run")}
        </Button>
      </div>

      {run.error ? (
        <p role="alert" className="text-sm text-danger">
          {message(run.error)}
        </p>
      ) : null}
      {result?.rows.length === 0 ? (
        <p role="status" className="text-sm text-fg-muted">
          {t("db.noRows")}
        </p>
      ) : null}

      {result && shownResult && result.rows.length > 0 ? (
        <div className="overflow-x-auto">
          <table className="w-full text-sm" aria-label={t("db.result")}>
            <thead>
              <tr className="text-left text-fg-muted">
                {result.columns.map((column) => (
                  <th key={column} scope="col" className="py-1 pr-3 font-medium">
                    {column}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {shownResult.rows.map((row, index) => (
                // biome-ignore lint/suspicious/noArrayIndexKey: a result set has no key of its own
                <tr key={index} className="border-t border-border">
                  {result.columns.map((column) => (
                    <td key={column} className="py-1 pr-3 font-mono text-xs">
                      <Cell value={row[column]} />
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
          {shownResult.hidden > 0 ? (
            <Button
              variant="secondary"
              size="sm"
              className="mt-2"
              onClick={() => setRowPages(rowPages + 1)}
            >
              {t("ui.showMore", { count: shownResult.hidden })}
            </Button>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}

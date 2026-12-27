/**
 * Connections: the services Perch can reach on your behalf (spec §3.5, §5.5; task 1.16).
 *
 * A token is typed once and never comes back: a row shows the account it speaks as and a hint, so
 * this screen has nothing to redact. Which lanes a service offers comes from its manifest, so a
 * new connector needs no code here.
 */
import "@perch/ui/i18n/settings";
import { Badge, Button, EmptyState, Field, Input, t } from "@perch/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useSearch } from "@tanstack/react-router";
import { type ChangeEvent, type FormEvent, type KeyboardEvent, useId, useState } from "react";
import { api, RequestFailed, unwrap } from "../lib/api.ts";
import type { ConnectOutcome } from "../lib/connect-outcome.ts";
import {
  botsQuery,
  type ConnectionProviderRow,
  type ConnectionRow,
  channelsQuery,
  connectionGrantsQuery,
  connectionProvidersQuery,
  connectionsQuery,
  oauthClientsQuery,
} from "../lib/queries.ts";
import { roomsForCards } from "../lib/rooms.ts";
import { useConfirm } from "./confirm.tsx";
import { GrantForm, limitsOf } from "./grant-form.tsx";
import { Loaded } from "./loaded.tsx";

type Lane = "github_app" | "mcp_oauth" | "oauth2" | "token";

function message(err: unknown): string {
  return err instanceof RequestFailed ? err.message : t("common.error");
}

export function ConnectionsSection(props: { workspaceId: string; canAdmin: boolean }) {
  const providers = useQuery(connectionProvidersQuery(props.workspaceId));
  const connections = useQuery(connectionsQuery(props.workspaceId));
  // How a provider's callback went, carried here by /connections (task 2.14).
  const outcome = useSearch({ strict: false }) as ConnectOutcome;
  // Said of what this workspace's own list has, and not of the address alone.
  const connectedName = connections.data?.find(
    (row) => row.provider === outcome.connected,
  )?.provider_name;
  return (
    <section aria-labelledby="connections-heading" className="flex flex-col gap-4">
      <div className="flex flex-col gap-1">
        <h2 id="connections-heading" className="text-md font-semibold">
          {t("connections.title")}
        </h2>
        <p className="max-w-prose text-sm text-fg-muted">{t("connections.hint")}</p>
      </div>
      {connectedName ? (
        <p role="status" className="text-sm text-success">
          {t("connections.connected", { name: connectedName })}
        </p>
      ) : null}
      {outcome.error ? (
        <p role="alert" className="text-sm text-danger">
          {outcome.error}
        </p>
      ) : null}
      <Loaded query={connections}>
        {(rows) => <ConnectionList workspaceId={props.workspaceId} rows={rows} />}
      </Loaded>
      <Loaded query={providers}>
        {(rows) => (
          <Connect workspaceId={props.workspaceId} canAdmin={props.canAdmin} providers={rows} />
        )}
      </Loaded>
    </section>
  );
}

export function ConnectionList(props: { workspaceId: string; rows: ConnectionRow[] }) {
  const queryClient = useQueryClient();
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const [tested, setTested] = useState<Record<string, string>>({});
  const invalidate = () =>
    queryClient.invalidateQueries({ queryKey: ["workspace", props.workspaceId, "connections"] });
  const test = useMutation({
    mutationFn: async (row: ConnectionRow) => ({
      row,
      result: unwrap(
        await api.POST("/api/workspaces/{ws}/connections/{id}/test", {
          params: { path: { ws: props.workspaceId, id: row.id } },
        }),
      ),
    }),
    onSuccess: ({ row, result }) => {
      setError(null);
      setTested((seen) => ({
        ...seen,
        [row.id]: t("connections.tested", { account: result.account ?? row.provider_name }),
      }));
      void invalidate();
    },
    onError: (err, row) => {
      setError(message(err));
      // What it said the last time is over, and the api has marked the row by now.
      setTested(({ [row.id]: _over, ...others }) => others);
      void invalidate();
    },
  });
  const remove = useMutation({
    mutationFn: async (row: ConnectionRow) => {
      const result = await api.DELETE("/api/workspaces/{ws}/connections/{id}", {
        params: { path: { ws: props.workspaceId, id: row.id } },
      });
      if (result.error) throw new RequestFailed(result.response.status, result.error);
    },
    onSuccess: () => {
      setError(null);
      void invalidate();
    },
    onError: (err) => setError(message(err)),
  });
  const { ask, question } = useConfirm();
  if (props.rows.length === 0) {
    // The title says what is missing rather than repeating the section's own heading.
    return <EmptyState title={t("connections.emptyTitle")} hint={t("connections.empty")} />;
  }
  return (
    <div className="flex flex-col gap-2">
      {error ? (
        <p role="alert" className="text-sm text-danger">
          {error}
        </p>
      ) : null}
      <ul className="flex flex-col gap-2">
        {props.rows.map((row) => {
          const name = row.account ?? row.provider_name;
          return (
            <li
              key={row.id}
              className="flex flex-wrap items-center gap-2 rounded border border-border p-2"
            >
              <span className="font-medium">{row.provider_name}</span>
              {/* What it speaks as, else the hint of the token, else how it was connected. */}
              <span className="text-sm text-fg-muted">
                {row.account ?? row.hint ?? t(`connections.lane.${row.kind}`)}
              </span>
              <Badge tone={row.owner_type === "workspace" ? "accent" : "neutral"}>
                {t(
                  row.owner_type === "workspace"
                    ? "connections.scope.workspace"
                    : "connections.scope.user",
                )}
              </Badge>
              {row.status === "invalid" || row.status === "expired" ? (
                <Badge tone="danger">{t(`connections.${row.status}`)}</Badge>
              ) : row.status === "unreachable" ? (
                <Badge tone="warning">{t("connections.unreachable")}</Badge>
              ) : null}
              {row.testable === false ? (
                <span className="text-sm text-fg-subtle">{t("connections.untestable")}</span>
              ) : null}
              {tested[row.id] ? (
                <span role="status" className="text-sm text-success">
                  {tested[row.id]}
                </span>
              ) : null}
              <span className="ml-auto flex gap-2">
                <Button
                  size="sm"
                  variant="ghost"
                  aria-expanded={open === row.id}
                  onClick={() => setOpen(open === row.id ? null : row.id)}
                >
                  {t("connections.grants")}
                </Button>
                {row.testable === false ? null : (
                  <Button
                    size="sm"
                    onClick={() => test.mutate(row)}
                    disabled={test.isPending}
                    aria-label={t("connections.test", { name })}
                  >
                    {t("common.test")}
                  </Button>
                )}
                <Button
                  size="sm"
                  variant="danger"
                  onClick={() =>
                    ask({
                      title: t("connections.disconnectTitle", { name }),
                      words: t("connections.disconnectWords"),
                      action: t("connections.disconnectConfirm"),
                      onConfirm: () => remove.mutate(row),
                    })
                  }
                  disabled={remove.isPending}
                  aria-label={t("connections.disconnect", { name })}
                >
                  {t("settings.removeShort")}
                </Button>
              </span>
              {open === row.id ? <Grants workspaceId={props.workspaceId} row={row} /> : null}
            </li>
          );
        })}
      </ul>
      {question}
    </div>
  );
}

/**
 * Who may use a connection (spec §3.5 "grants UI … on-behalf-of rule"; task 2.14). A connection that
 * belongs to one person can be given to a bot the whole workspace talks to only on that person's
 * behalf, and the api refuses anything else — so the box here is a statement of that, not a choice
 * that could quietly widen it. What each may do with it is under its name (ADR-0222).
 *
 * A session is given its owner's connections when it opens and loses them when it ends. Nobody chose
 * those one by one and they have no name to go by, so they are a number under the ones somebody did.
 */
export function Grants(props: { workspaceId: string; row: ConnectionRow }) {
  const queryClient = useQueryClient();
  const list = useQuery(connectionGrantsQuery(props.workspaceId, props.row.id));
  const grants = list.data ?? [];
  const given = grants.filter((one) => one.subject_type !== "session");
  const sessions = grants.length - given.length;
  const roster = useQuery(botsQuery(props.workspaceId));
  const bots = roster.data ?? [];
  // Limits name channels by id as well, and a grant without any needs none of them.
  const limited = given.some((one) => one.channels);
  const channels = useQuery({ ...channelsQuery(props.workspaceId), enabled: limited }).data ?? [];
  const [changing, setChanging] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const invalidate = () =>
    queryClient.invalidateQueries({
      queryKey: ["workspace", props.workspaceId, "connections", props.row.id, "grants"],
    });

  const revoke = useMutation({
    mutationFn: async (grantId: string) => {
      const result = await api.DELETE("/api/workspaces/{ws}/connections/{id}/grants/{grant}", {
        params: { path: { ws: props.workspaceId, id: props.row.id, grant: grantId } },
      });
      if (result.error) throw new RequestFailed(result.response.status, result.error);
    },
    onSuccess: () => {
      setError(null);
      void invalidate();
    },
    onError: (err) => setError(message(err)),
  });

  // One that has it already is changed where it is listed, and not given it a second time.
  const others = bots.filter((bot) => !given.some((one) => one.subject_id === bot.id));
  const nameOf = (subjectId: string) => bots.find((one) => one.id === subjectId)?.name ?? subjectId;

  return (
    <section
      aria-label={t("connections.grants")}
      data-testid="connection-grants"
      className="flex w-full flex-col gap-2 border-t border-border pt-2"
    >
      <p className="text-sm text-fg-muted">{t("connections.grantsHint")}</p>
      <Loaded query={list}>
        {(rows) =>
          rows.length === 0 ? (
            <p className="text-sm text-fg-subtle">{t("connections.grantsEmpty")}</p>
          ) : null
        }
      </Loaded>
      {given.length > 0 ? (
        <ul className="flex flex-col gap-1">
          {given.map((one) => {
            const name = nameOf(one.subject_id);
            return (
              <li key={one.id} data-testid="grant" className="flex flex-col gap-1 text-sm">
                <div className="flex flex-wrap items-center gap-2">
                  <span>{name}</span>
                  {one.obo ? <Badge>{t("connections.grantObo")}</Badge> : null}
                  <span className="ml-auto flex gap-1">
                    {one.subject_type === "bot" ? (
                      <Button
                        size="sm"
                        variant="ghost"
                        aria-label={t("connections.limitsChange", { name })}
                        aria-expanded={changing === one.id}
                        onClick={() => setChanging(changing === one.id ? null : one.id)}
                      >
                        {t("connections.limits")}
                      </Button>
                    ) : null}
                    <Button
                      size="sm"
                      variant="ghost"
                      aria-label={t("connections.grantRemove", { name })}
                      disabled={revoke.isPending}
                      onClick={() => revoke.mutate(one.id)}
                    >
                      {t("settings.removeShort")}
                    </Button>
                  </span>
                </div>
                {changing === one.id ? (
                  <GrantForm
                    workspaceId={props.workspaceId}
                    row={props.row}
                    bots={bots}
                    grant={one}
                    onDone={() => setChanging(null)}
                  />
                ) : (
                  limitsOf(one, channels).map((line) => (
                    <p key={line} className="break-words text-fg-muted">
                      {line}
                    </p>
                  ))
                )}
              </li>
            );
          })}
        </ul>
      ) : null}
      {sessions > 0 ? (
        <p data-testid="grant-sessions" className="text-sm text-fg-muted">
          {t("connections.grantSessions", { count: sessions })}
        </p>
      ) : null}
      {bots.length === 0 ? (
        <Loaded query={roster}>
          {() => <p className="text-sm text-fg-subtle">{t("connections.grantNoBots")}</p>}
        </Loaded>
      ) : list.data && others.length > 0 ? (
        // A grant is one bot's: the next one starts with nothing of the last one's.
        <GrantForm
          key={given.length}
          workspaceId={props.workspaceId}
          row={props.row}
          bots={others}
          onDone={() => setError(null)}
        />
      ) : null}
      {error ? (
        <p role="alert" className="text-sm text-danger">
          {error}
        </p>
      ) : null}
    </section>
  );
}

function Connect(props: {
  workspaceId: string;
  canAdmin: boolean;
  providers: ConnectionProviderRow[];
}) {
  const queryClient = useQueryClient();
  const formId = useId();
  const [providerId, setProviderId] = useState("github");
  const [lane, setLane] = useState<Lane>("token");
  const [error, setError] = useState<string | null>(null);
  const provider = props.providers.find((row) => row.id === providerId);
  const lanes = (provider?.lanes ?? ["token"]) as Lane[];
  const chosen: Lane = lanes.includes(lane) ? lane : (lanes[0] ?? "token");
  const invalidate = () =>
    queryClient.invalidateQueries({ queryKey: ["workspace", props.workspaceId, "connections"] });

  const connect = useMutation({
    mutationFn: async (body: Record<string, unknown>) =>
      unwrap(
        await api.POST("/api/workspaces/{ws}/connections", {
          params: { path: { ws: props.workspaceId } },
          // The body is a discriminated union the SDK types per lane; the form builds one shape.
          body: body as never,
        }),
      ),
    onSuccess: () => {
      setError(null);
      void invalidate();
    },
    onError: (err) => setError(message(err)),
  });

  const start = useMutation({
    mutationFn: async (body: {
      provider: string;
      owner_type: "user" | "workspace";
      lane?: "mcp" | "oauth2";
      mcp_url?: string;
    }) =>
      unwrap(
        await api.POST("/api/workspaces/{ws}/connections/start", {
          params: { path: { ws: props.workspaceId } },
          body,
        }),
      ),
    // The provider takes it from here; the callback lands back on this page.
    onSuccess: (result) => {
      window.location.href = result.url;
    },
    onError: (err) => setError(message(err)),
  });

  function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const data = new FormData(form);
    const scope = data.get("owner_type") === "workspace" ? "workspace" : "user";
    if (chosen === "oauth2") {
      start.mutate({ provider: providerId, owner_type: scope });
      return;
    }
    // The MCP lane: Perch asks the provider's own MCP server how to authorize (task 2.14).
    if (chosen === "mcp_oauth") {
      const mcpUrl = String(data.get("mcp_url") ?? "").trim();
      start.mutate({
        provider: providerId,
        owner_type: scope,
        lane: "mcp",
        ...(mcpUrl ? { mcp_url: mcpUrl } : {}),
      });
      return;
    }
    // Where the service lives, for anyone running it themselves: an empty box is the public one.
    const apiBase = String(data.get("api_base") ?? "").trim();
    const mcpUrl = String(data.get("mcp_url") ?? "").trim();
    const base = {
      ...(apiBase ? { api_base: apiBase } : {}),
      ...(mcpUrl ? { mcp_url: mcpUrl } : {}),
    };
    connect.mutate(
      chosen === "token"
        ? {
            kind: "token",
            provider: providerId,
            token: String(data.get("token") ?? "").trim(),
            owner_type: scope,
            ...base,
          }
        : {
            kind: "github_app",
            provider: providerId,
            app_id: String(data.get("app_id") ?? "").trim(),
            private_key: String(data.get("private_key") ?? ""),
            installation_id: String(data.get("installation_id") ?? "").trim(),
            owner_type: scope,
            ...base,
          },
      { onSuccess: () => form.reset() },
    );
  }

  return (
    <form
      onSubmit={onSubmit}
      aria-label={t("connections.connect")}
      className="flex max-w-lg flex-col gap-3"
    >
      <Field id={`${formId}-provider`} label={t("connections.provider")}>
        {(control) => (
          <select
            {...control}
            value={providerId}
            onChange={(event) => setProviderId(event.target.value)}
            className="h-9 rounded border border-border bg-surface px-2"
          >
            {props.providers.map((row) => (
              <option key={row.id} value={row.id}>
                {row.name}
              </option>
            ))}
          </select>
        )}
      </Field>
      <Field id={`${formId}-lane`} label={t("connections.lane")}>
        {(control) => (
          <select
            {...control}
            value={chosen}
            onChange={(event) => setLane(event.target.value as Lane)}
            className="h-9 rounded border border-border bg-surface px-2"
          >
            {lanes.map((option) => (
              <option key={option} value={option}>
                {t(`connections.lane.${option}`)}
              </option>
            ))}
          </select>
        )}
      </Field>

      {chosen === "token" ? (
        <Field
          // A token typed for one service is not sent to the next one.
          key={provider?.id}
          id={`${formId}-token`}
          label={t("connections.token")}
          hint={provider?.token_prefix.join(", ")}
        >
          {(control) => (
            <Input {...control} name="token" type="password" required autoComplete="off" />
          )}
        </Field>
      ) : null}

      {chosen === "github_app" && provider ? (
        <AppWizard
          formId={formId}
          workspaceId={props.workspaceId}
          canAdmin={props.canAdmin}
          provider={provider}
        />
      ) : null}

      {(chosen === "mcp_oauth" || chosen === "oauth2") && provider ? (
        <ByoApp workspaceId={props.workspaceId} canAdmin={props.canAdmin} provider={provider} />
      ) : null}

      {chosen === "mcp_oauth" || (chosen === "token" && lanes.includes("mcp_oauth")) ? (
        <Field
          id={`${formId}-mcp-url`}
          label={t("connections.mcpUrl")}
          hint={t("connections.mcpUrlHint")}
        >
          {(control) => (
            <Input {...control} name="mcp_url" type="url" autoComplete="off" spellCheck={false} />
          )}
        </Field>
      ) : null}

      {chosen === "oauth2" || chosen === "mcp_oauth" ? null : (
        <Field
          id={`${formId}-api-base`}
          label={t("connections.apiBase")}
          hint={t("connections.apiBaseHint")}
        >
          {(control) => (
            <Input {...control} name="api_base" type="url" autoComplete="off" spellCheck={false} />
          )}
        </Field>
      )}

      <Field id={`${formId}-scope`} label={t("connections.scope")} error={error}>
        {(control) => (
          <select
            {...control}
            name="owner_type"
            defaultValue="user"
            className="h-9 rounded border border-border bg-surface px-2"
          >
            <option value="user">{t("connections.scope.user")}</option>
            {props.canAdmin ? (
              <option value="workspace">{t("connections.scope.workspace")}</option>
            ) : null}
          </select>
        )}
      </Field>
      <div>
        <Button type="submit" variant="primary" disabled={connect.isPending || start.isPending}>
          {start.isPending ? t("connections.connecting") : t("connections.connect")}
        </Button>
      </div>
    </form>
  );
}

/**
 * Registering your own app with a provider (spec §3.5's pre-registered lane; task 2.14). Perch
 * prefers an app somebody registered here over registering one itself, so this is the first lane
 * tried once it is filled in.
 */
export function ByoApp(props: ByoAppProps) {
  // One service's app is not another's: its fields and its "saved" go with the service.
  return <OneApp key={props.provider.id} {...props} />;
}

type ByoAppProps = { workspaceId: string; canAdmin: boolean; provider: ConnectionProviderRow };

function OneApp(props: ByoAppProps) {
  const id = useId();
  const queryClient = useQueryClient();
  const clients = oauthClientsQuery(props.workspaceId);
  const app = useQuery(clients).data?.find((one) => one.provider === props.provider.id);
  const invalidate = () => queryClient.invalidateQueries({ queryKey: clients.queryKey });
  const [clientId, setClientId] = useState("");
  const [secret, setSecret] = useState("");
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const save = useMutation({
    mutationFn: async () =>
      unwrap(
        await api.POST("/api/workspaces/{ws}/oauth-clients", {
          params: { path: { ws: props.workspaceId } },
          body: {
            provider: props.provider.id,
            client_id: clientId.trim(),
            ...(secret ? { client_secret: secret } : {}),
          },
        }),
      ),
    onSuccess: () => {
      setError(null);
      setSaved(true);
      setClientId("");
      setSecret("");
      void invalidate();
    },
    onError: (err) => setError(message(err)),
  });
  const forget = useMutation({
    mutationFn: async () => {
      const result = await api.DELETE("/api/workspaces/{ws}/oauth-clients/{provider}", {
        params: { path: { ws: props.workspaceId, provider: props.provider.id } },
      });
      if (result.error) throw new RequestFailed(result.response.status, result.error);
    },
    onSuccess: () => {
      setError(null);
      setSaved(false);
      void invalidate();
    },
    onError: (err) => setError(message(err)),
  });
  const { ask, question } = useConfirm();
  const submit = () => {
    if (clientId.trim() && !save.isPending) save.mutate();
  };
  // These fields are inside the form that connects, and Enter in them is for this Save.
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key !== "Enter") return;
    event.preventDefault();
    submit();
  };
  const typed = (set: (value: string) => void) => (event: ChangeEvent<HTMLInputElement>) => {
    set(event.currentTarget.value);
    setSaved(false);
  };
  return (
    <section
      aria-label={t("connections.byoApp")}
      className="flex flex-col gap-2 rounded border border-border bg-raised p-2"
    >
      <h4 className="text-sm font-semibold">{t("connections.byoApp")}</h4>
      <p className="text-sm text-fg-muted">{t("connections.byoAppHint")}</p>
      <p className="text-sm text-fg-muted">
        {t("connections.callbackUrl")}: <code>{props.provider.callback_url}</code>
      </p>
      {app ? (
        <div data-testid="app-registered" className="flex flex-wrap items-center gap-2 text-sm">
          <span className="min-w-0 break-all">
            {t(app.has_secret ? "connections.appIs" : "connections.appIsPublic", {
              id: app.client_id,
            })}
          </span>
          {props.canAdmin && !app.instance ? (
            <Button
              size="sm"
              variant="ghost"
              aria-label={t("connections.appRemove", { name: props.provider.name })}
              disabled={forget.isPending}
              onClick={() =>
                ask({
                  title: t("connections.appRemoveTitle", { name: props.provider.name }),
                  words: t("connections.appRemoveWords"),
                  action: t("settings.removeShort"),
                  onConfirm: () => forget.mutate(),
                })
              }
            >
              {t("settings.removeShort")}
            </Button>
          ) : null}
        </div>
      ) : null}
      <div className="flex flex-wrap items-end gap-2">
        <Field id={`${id}-client`} label={t("connections.clientId")}>
          {(control) => (
            <Input
              {...control}
              name="client_id"
              autoComplete="off"
              value={clientId}
              onChange={typed(setClientId)}
              onKeyDown={onKeyDown}
            />
          )}
        </Field>
        <Field
          id={`${id}-secret`}
          label={t("connections.clientSecret")}
          hint={app?.has_secret ? t("connections.appSecretKept") : undefined}
        >
          {(control) => (
            <Input
              {...control}
              name="client_secret"
              type="password"
              autoComplete="off"
              value={secret}
              onChange={typed(setSecret)}
              onKeyDown={onKeyDown}
            />
          )}
        </Field>
        <Button size="sm" disabled={save.isPending} onClick={submit}>
          {t("connections.saveApp")}
        </Button>
        {saved ? (
          <Badge tone="accent" data-testid="app-saved">
            {t("connections.appSaved")}
          </Badge>
        ) : null}
      </div>
      {error ? (
        <p role="alert" className="text-sm text-danger">
          {error}
        </p>
      ) : null}
      {question}
    </section>
  );
}

/**
 * What a GitHub App needs from Perch, so nobody has to work it out: the callback URL, prefilled,
 * and a webhook endpoint of its own (below) — a URL with that endpoint's id in it and the secret
 * GitHub signs deliveries with.
 */
function AppWizard(props: {
  formId: string;
  workspaceId: string;
  canAdmin: boolean;
  provider: ConnectionProviderRow;
}) {
  const [copied, setCopied] = useState<string | null>(null);
  const copy = (label: string, value: string) => {
    void navigator.clipboard?.writeText(value).then(() => setCopied(label));
  };
  return (
    <div className="flex flex-col gap-3 rounded border border-border p-3">
      <div className="flex flex-col gap-1">
        <h3 className="text-sm font-semibold">{t("connections.wizard")}</h3>
        <p className="text-sm text-fg-muted">{t("connections.wizardHint")}</p>
        {props.provider.docs_url ? (
          <a
            className="text-sm text-accent underline"
            href={props.provider.docs_url}
            target="_blank"
            rel="noreferrer"
          >
            {t("connections.docs")}
          </a>
        ) : null}
      </div>
      <CopyRow
        label={t("connections.callbackUrl")}
        value={props.provider.callback_url}
        copied={copied}
        onCopy={copy}
      />
      <AppWebhook
        workspaceId={props.workspaceId}
        canAdmin={props.canAdmin}
        provider={props.provider}
        copied={copied}
        onCopy={copy}
      />
      <Field id={`${props.formId}-app-id`} label={t("connections.appId")}>
        {(control) => <Input {...control} name="app_id" required maxLength={64} />}
      </Field>
      <Field id={`${props.formId}-installation`} label={t("connections.installationId")}>
        {(control) => <Input {...control} name="installation_id" required maxLength={64} />}
      </Field>
      <Field id={`${props.formId}-key`} label={t("connections.privateKey")}>
        {(control) => (
          <textarea
            {...control}
            name="private_key"
            required
            rows={4}
            autoComplete="off"
            className="rounded border border-border bg-surface px-2 py-1 font-mono text-xs"
          />
        )}
      </Field>
    </div>
  );
}

/** One value to paste somewhere else, with a button that copies it. */
export function CopyRow(props: {
  label: string;
  value: string;
  copied: string | null;
  onCopy: (label: string, value: string) => void;
}) {
  return (
    <div className="flex flex-wrap items-center gap-2">
      <span className="text-sm font-medium">{props.label}</span>
      {/* Wrapped, not scrolled: a scrollable box would need its own focus stop, and a URL that
          wraps is easier to read on a phone than one that scrolls sideways. */}
      <code className="min-w-0 flex-1 break-all rounded bg-raised px-2 py-1 text-xs">
        {props.value}
      </code>
      <Button
        size="sm"
        onClick={() => props.onCopy(props.label, props.value)}
        aria-label={t("connections.copy", { label: props.label })}
      >
        {props.copied === props.label ? t("connections.copied") : t("common.copy")}
      </Button>
    </div>
  );
}

/**
 * The webhook half of a GitHub App. A delivery lands on an endpoint made under `.../webhooks`: its
 * URL carries the endpoint's id, its secret is what GitHub signs with, and it is wired to the
 * channel its cards go to. So the card makes one — an admin's call, like every webhook — and shows
 * the URL and the secret, the secret exactly once.
 */
function AppWebhook(props: {
  workspaceId: string;
  canAdmin: boolean;
  provider: ConnectionProviderRow;
  copied: string | null;
  onCopy: (label: string, value: string) => void;
}) {
  const id = useId();
  const channels = useQuery({
    ...channelsQuery(props.workspaceId),
    enabled: props.canAdmin && props.workspaceId !== "",
  });
  const named = roomsForCards(channels.data ?? []);
  const [channelId, setChannelId] = useState("");
  const chosen = channelId || (named[0]?.id ?? "");
  const [error, setError] = useState<string | null>(null);
  const make = useMutation({
    mutationFn: async (channel: string) =>
      unwrap(
        await api.POST("/api/workspaces/{ws}/webhooks", {
          params: { path: { ws: props.workspaceId } },
          body: {
            provider: props.provider.id,
            name: t("connections.webhookName", { name: props.provider.name }),
            channel_id: channel,
          },
        }),
      ),
    onSuccess: () => setError(null),
    onError: (err) => setError(message(err)),
  });
  if (!props.canAdmin) {
    return <p className="text-sm text-fg-muted">{t("connections.webhookAdminOnly")}</p>;
  }
  const made = make.data;
  return (
    <section
      aria-label={t("connections.webhook")}
      className="flex flex-col gap-2 rounded border border-border bg-raised p-2"
    >
      <h4 className="text-sm font-semibold">{t("connections.webhook")}</h4>
      <p className="text-sm text-fg-muted">{t("connections.webhookHint")}</p>
      {made ? (
        <>
          <CopyRow
            label={t("connections.webhookUrl")}
            value={made.webhook.url}
            copied={props.copied}
            onCopy={props.onCopy}
          />
          {made.secret ? (
            <CopyRow
              label={t("connections.webhookSecret")}
              value={made.secret}
              copied={props.copied}
              onCopy={props.onCopy}
            />
          ) : null}
          <p role="status" className="text-sm text-fg-muted">
            {t("connections.webhookSecretOnce")}
          </p>
        </>
      ) : named.length === 0 ? (
        <Loaded query={channels}>
          {() => <p className="text-sm text-fg-muted">{t("connections.webhookNoChannels")}</p>}
        </Loaded>
      ) : (
        <div className="flex flex-wrap items-end gap-2">
          <Field id={`${id}-channel`} label={t("connections.webhookChannel")}>
            {(control) => (
              <select
                {...control}
                value={chosen}
                onChange={(event) => setChannelId(event.target.value)}
                className="h-9 rounded border border-border bg-surface px-2"
              >
                {named.map((row) => (
                  <option key={row.id} value={row.id}>
                    {`#${row.name}`}
                  </option>
                ))}
              </select>
            )}
          </Field>
          <Button
            size="sm"
            disabled={!chosen || make.isPending}
            onClick={() => make.mutate(chosen)}
          >
            {t("connections.webhookMake")}
          </Button>
        </div>
      )}
      {error ? (
        <p role="alert" className="text-sm text-danger">
          {error}
        </p>
      ) : null}
    </section>
  );
}

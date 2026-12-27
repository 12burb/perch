/**
 * Incoming webhooks: the endpoints providers post to, and the channels their cards go in (spec §3.5;
 * ADR-0221). An admin's page: whoever makes an endpoint decides what may write in a channel.
 *
 * Who makes the secret is the provider's doing and its manifest says which. Perch's is shown once,
 * to paste into the provider; a provider's own is pasted in here, and not shown again either.
 */
import "@perch/ui/i18n/settings";
import { Badge, Button, EmptyState, Field, Input, t } from "@perch/ui";
import { dayOf, exactly } from "@perch/ui/when";
import { queryOptions, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { type FormEvent, useId, useState } from "react";
import { api, RequestFailed, unwrap } from "../lib/api.ts";
import {
  type ChannelRow,
  channelsQuery,
  connectionProvidersQuery,
  type WebhookRow,
} from "../lib/queries.ts";
import { useConfirm } from "./confirm.tsx";
import { CopyRow } from "./connections-section.tsx";
import { Loaded } from "./loaded.tsx";

const SELECT = "h-9 max-w-full rounded border border-border bg-surface px-2";

function message(err: unknown): string {
  return err instanceof RequestFailed ? err.message : t("common.error");
}

/** An admin's to read, and this page's alone. */
function webhooksQuery(workspaceId: string) {
  return queryOptions({
    queryKey: ["workspace", workspaceId, "webhooks"],
    queryFn: async () =>
      unwrap(
        await api.GET("/api/workspaces/{ws}/webhooks", { params: { path: { ws: workspaceId } } }),
      ).webhooks,
  });
}

export function WebhooksSection(props: { workspaceId: string }) {
  const queryClient = useQueryClient();
  const webhooks = useQuery(webhooksQuery(props.workspaceId));
  const offered = useQuery(connectionProvidersQuery(props.workspaceId));
  const providers = offered.data ?? [];
  const rooms = useQuery(channelsQuery(props.workspaceId));
  const channels = rooms.data ?? [];
  const [copied, setCopied] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const refresh = () =>
    queryClient.invalidateQueries({ queryKey: webhooksQuery(props.workspaceId).queryKey });
  const copy = (label: string, value: string) =>
    void navigator.clipboard.writeText(value).then(
      () => setCopied(label),
      () => setCopied(null),
    );
  const remove = useMutation({
    mutationFn: async (row: WebhookRow) => {
      const result = await api.DELETE("/api/workspaces/{ws}/webhooks/{id}", {
        params: { path: { ws: props.workspaceId, id: row.id } },
      });
      if (result.error) throw new RequestFailed(result.response.status, result.error);
    },
    onSuccess: () => {
      setError(null);
      void refresh();
    },
    onError: (err) => setError(message(err)),
  });
  const { ask, question } = useConfirm();
  const rows = webhooks.data ?? [];
  return (
    <section aria-labelledby="webhooks-heading" className="flex flex-col gap-4">
      <div className="flex flex-col gap-1">
        <h2 id="webhooks-heading" className="text-md font-semibold">
          {t("webhooks.title")}
        </h2>
        <p className="max-w-prose text-sm text-fg-muted">{t("webhooks.hint")}</p>
      </div>
      {error ? (
        <p role="alert" className="text-sm text-danger">
          {error}
        </p>
      ) : null}
      {rows.length === 0 ? (
        <Loaded query={webhooks}>
          {() => <EmptyState title={t("webhooks.emptyTitle")} hint={t("webhooks.empty")} />}
        </Loaded>
      ) : (
        <ul className="flex flex-col gap-2">
          {rows.map((row) => {
            const channel = channels.find((one) => one.id === row.channel_id)?.name;
            const url = t("webhooks.urlOf", { name: row.name });
            return (
              <li
                key={row.id}
                className="flex flex-col gap-2 rounded border border-border p-2 text-sm"
              >
                <div className="flex flex-wrap items-center gap-2">
                  <span className="min-w-0 break-words font-medium">{row.name}</span>
                  <Badge>
                    {providers.find((one) => one.id === row.provider)?.name ?? row.provider}
                  </Badge>
                  <span className="text-fg-muted">
                    {channel ? `#${channel}` : t("webhooks.otherChannel")}
                  </span>
                  <Button
                    size="sm"
                    variant="danger"
                    className="ml-auto"
                    onClick={() =>
                      ask({
                        title: t("webhooks.removeTitle", { name: row.name }),
                        words: t("webhooks.removeWords"),
                        action: t("settings.removeShort"),
                        onConfirm: () => remove.mutate(row),
                      })
                    }
                    disabled={remove.isPending}
                    aria-label={t("webhooks.remove", { name: row.name })}
                  >
                    {t("settings.removeShort")}
                  </Button>
                </div>
                <CopyRow label={url} value={row.url} copied={copied} onCopy={copy} />
                <p className="text-fg-muted">
                  {row.last_delivery_at ? (
                    <time
                      dateTime={row.last_delivery_at}
                      title={exactly(row.last_delivery_at)}
                      data-testid="webhook-last"
                    >
                      {t("webhooks.last", {
                        count: row.deliveries,
                        day: dayOf(row.last_delivery_at),
                      })}
                    </time>
                  ) : (
                    t("webhooks.never")
                  )}
                </p>
              </li>
            );
          })}
        </ul>
      )}
      {question}
      <Loaded query={offered}>
        {() => (
          <Loaded query={rooms}>
            {() => (
              <MakeWebhook
                workspaceId={props.workspaceId}
                providers={providers}
                channels={channels}
                copied={copied}
                onCopy={copy}
                onMade={() => void refresh()}
              />
            )}
          </Loaded>
        )}
      </Loaded>
    </section>
  );
}

function MakeWebhook(props: {
  workspaceId: string;
  providers: { id: string; name: string; webhook: WebhookScheme }[];
  channels: Pick<ChannelRow, "id" | "name" | "archived" | "type" | "member">[];
  copied: string | null;
  onCopy: (label: string, value: string) => void;
  onMade: () => void;
}) {
  const id = useId();
  const [provider, setProvider] = useState("github");
  const [key, setKey] = useState("");
  const chosen = props.providers.find((one) => one.id === provider);
  // A private one that is only there to be looked into (ADR-0220) is wired up by somebody in it.
  const rooms = props.channels.filter(
    (row) => row.name && !row.archived && (row.member || row.type === "public"),
  );
  const make = useMutation({
    mutationFn: async (body: {
      provider: string;
      name: string;
      channel_id: string;
      key?: string;
    }) =>
      unwrap(
        await api.POST("/api/workspaces/{ws}/webhooks", {
          params: { path: { ws: props.workspaceId } },
          body,
        }),
      ),
    onSuccess: () => {
      // Kept no longer than it takes to send: it is somebody's secret.
      setKey("");
      props.onMade();
    },
  });
  if (!chosen) return null;
  const { secret_from: from, secret_hint: hint } = chosen.webhook;
  const theirs = from === "provider";
  const made = make.data;
  function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    make.mutate({
      provider,
      name: String(data.get("name") ?? "").trim() || (chosen?.name ?? provider),
      channel_id: String(data.get("channel") ?? ""),
      ...(theirs ? { key } : {}),
    });
  }
  if (rooms.length === 0) {
    return <p className="text-sm text-fg-muted">{t("connections.webhookNoChannels")}</p>;
  }
  return (
    <form
      aria-label={t("webhooks.make")}
      onSubmit={onSubmit}
      className="flex max-w-lg flex-col gap-3 rounded border border-border p-3"
    >
      <h3 className="text-sm font-semibold">{t("webhooks.make")}</h3>
      <Field id={`${id}-provider`} label={t("connections.provider")}>
        {(control) => (
          <select
            {...control}
            value={provider}
            onChange={(event) => {
              setProvider(event.target.value);
              make.reset();
            }}
            className={SELECT}
          >
            {props.providers.map((one) => (
              <option key={one.id} value={one.id}>
                {one.name}
              </option>
            ))}
          </select>
        )}
      </Field>
      <Field id={`${id}-name`} label={t("webhooks.name")} hint={t("webhooks.nameHint")}>
        {(control) => <Input {...control} name="name" maxLength={120} />}
      </Field>
      <Field id={`${id}-channel`} label={t("connections.webhookChannel")}>
        {(control) => (
          <select {...control} name="channel" className={SELECT}>
            {rooms.map((row) => (
              <option key={row.id} value={row.id}>
                {`#${row.name}`}
              </option>
            ))}
          </select>
        )}
      </Field>
      {theirs ? (
        <Field
          id={`${id}-key`}
          label={t("webhooks.key", { name: chosen.name })}
          hint={t("webhooks.keyHint", { where: hint ?? t("webhooks.keyAnywhere") })}
        >
          {(control) => (
            <Input
              {...control}
              type="password"
              autoComplete="off"
              required
              maxLength={200}
              value={key}
              onChange={(event) => setKey(event.target.value)}
            />
          )}
        </Field>
      ) : null}
      {from === null ? (
        <p className="text-sm text-warning">{t("webhooks.unsigned", { name: chosen.name })}</p>
      ) : null}
      {make.error ? (
        <p role="alert" className="text-sm text-danger">
          {message(make.error)}
        </p>
      ) : null}
      <Button type="submit" size="sm" className="self-start" disabled={make.isPending}>
        {t("connections.webhookMake")}
      </Button>
      {made ? (
        <div className="flex flex-col gap-2 rounded border border-border bg-raised p-2">
          <CopyRow
            label={t("connections.webhookUrl")}
            value={made.webhook.url}
            copied={props.copied}
            onCopy={props.onCopy}
          />
          {made.secret && from === "perch" ? (
            <CopyRow
              label={t("connections.webhookSecret")}
              value={made.secret}
              copied={props.copied}
              onCopy={props.onCopy}
            />
          ) : null}
          <p role="status" className="text-sm text-fg-muted">
            {t(from === "perch" ? "webhooks.madeSecret" : "webhooks.made", { name: chosen.name })}
          </p>
        </div>
      ) : null}
    </form>
  );
}

type WebhookScheme = {
  secret_from: "perch" | "provider" | null;
  secret_hint: string | null;
};

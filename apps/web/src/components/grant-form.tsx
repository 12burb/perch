/**
 * Giving a bot the use of a connection, and what it may do with it (spec §3.5 "explicit grants (bots,
 * channels, tools)"; ADR-0222): which tools, which of them a person is asked about each time, and in
 * which channels. The same form changes a grant that is there, starting from what it says.
 */
import "@perch/ui/i18n/settings";
import { Badge, Button, Field, t } from "@perch/ui";
import { VirtualList } from "@perch/ui/virtual-list";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useId, useState } from "react";
import { api, RequestFailed, unwrap } from "../lib/api.ts";
import {
  type ConnectionGrantRow,
  type ConnectionRow,
  channelsQuery,
  connectionGrantsQuery,
  connectionToolsQuery,
} from "../lib/queries.ts";

/** What a grant says of one tool. */
type Leave = "yes" | "ask" | "no";
type Bot = { id: string; name: string };
type ChannelRow = { id: string; name: string | null };

/** The channel a grant means, which may be written down as an id or as a name. */
function channelOf(said: string, channels: readonly ChannelRow[]): ChannelRow | undefined {
  const name = said.replace(/^#/, "").toLowerCase();
  return channels.find((one) => one.id === said || one.name?.toLowerCase() === name);
}

/** The tools a person is asked about. Asking is a limit on what is allowed, and allows nothing itself. */
function asksOf(grant: ConnectionGrantRow): string[] {
  const { allowed_tools: allowed, requires_permission: asks } = grant;
  return (asks ?? []).filter((name) => !allowed || allowed.includes(name));
}

/** A grant's limits in words, one line each. */
export function limitsOf(grant: ConnectionGrantRow, channels: readonly ChannelRow[]): string[] {
  const names = (grant.channels ?? []).map((said) => {
    const found = channelOf(said, channels);
    return found?.name ? `#${found.name}` : said;
  });
  const asks = asksOf(grant);
  return [
    grant.allowed_tools
      ? t("connections.limitTools", { names: grant.allowed_tools.join(", ") })
      : t("connections.limitNoTools"),
    ...(asks.length > 0 ? [t("connections.limitAsks", { names: asks.join(", ") })] : []),
    ...(grant.channels ? [t("connections.limitChannels", { names: names.join(", ") })] : []),
  ];
}

export function GrantForm(props: {
  workspaceId: string;
  row: ConnectionRow;
  /** The bots it can be given to. */
  bots: readonly Bot[];
  /** The grant being changed, when there is one. */
  grant?: ConnectionGrantRow | undefined;
  onDone: () => void;
}) {
  const { workspaceId, row, grant } = props;
  const queryClient = useQueryClient();
  const id = useId();
  const personal = row.owner_type === "user";
  const [botId, setBotId] = useState("");
  const [obo, setObo] = useState(grant?.obo ?? personal);
  // Asking a provider for its tools is a call to it, made for somebody who wants to choose.
  const [open, setOpen] = useState(grant !== undefined);
  const [every, setEvery] = useState(!grant?.allowed_tools);
  const [chosen, setChosen] = useState<ReadonlyMap<string, Leave>>(
    () =>
      new Map<string, Leave>([
        ...(grant?.allowed_tools ?? []).map((name) => [name, "yes"] as const),
        ...(grant ? asksOf(grant) : []).map((name) => [name, "ask"] as const),
      ]),
  );
  const [everywhere, setEverywhere] = useState(!grant?.channels);
  const [places, setPlaces] = useState<readonly string[]>(grant?.channels ?? []);
  const tools = useQuery({ ...connectionToolsQuery(workspaceId, row.id), enabled: open });
  const channels = (useQuery({ ...channelsQuery(workspaceId), enabled: open }).data ?? []).filter(
    (one) => one.name,
  );
  const subject = grant ? grant.subject_id : botId || (props.bots[0]?.id ?? "");

  // What the grant names and the provider does not have now is still in the grant, so it is listed.
  const listed = tools.data ?? [];
  const gone = [...chosen.keys()].filter((name) => !listed.some((one) => one.name === name));
  const rows = [...listed, ...gone.map((name) => ({ name, description: null }))];
  const leaveOf = (name: string): Leave => {
    const said = chosen.get(name);
    return said && said !== "no" ? said : every ? "yes" : "no";
  };
  const named = (leave: Leave) => rows.map((one) => one.name).filter((n) => leaveOf(n) === leave);
  const limits = () => {
    const ask = named("ask");
    return {
      allowed_tools: every ? null : rows.map((one) => one.name).filter((n) => leaveOf(n) !== "no"),
      requires_permission: ask.length > 0 ? ask : null,
      channels: everywhere ? null : [...places],
    };
  };
  const nothing =
    open &&
    ((!every && named("no").length === rows.length) || (!everywhere && places.length === 0));

  const save = useMutation({
    mutationFn: async () =>
      unwrap(
        await api.POST("/api/workspaces/{ws}/connections/{id}/grants", {
          params: { path: { ws: workspaceId, id: row.id } },
          body: { subject_type: "bot", subject_id: subject, obo, ...(open ? limits() : {}) },
        }),
      ),
    onSuccess: () => {
      void queryClient.invalidateQueries({
        queryKey: connectionGrantsQuery(workspaceId, row.id).queryKey,
      });
      props.onDone();
    },
  });

  const placed = (channel: ChannelRow) =>
    places.some((said) => channelOf(said, channels)?.id === channel.id);
  const place = (channel: ChannelRow, on: boolean) =>
    setPlaces((was) => {
      const others = was.filter((said) => channelOf(said, channels)?.id !== channel.id);
      return on ? [...others, channel.id] : others;
    });

  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-wrap items-end gap-2">
        {grant ? null : (
          <Field id={`${id}-bot`} label={t("connections.grantSubject")}>
            {(control) => (
              <select
                {...control}
                className="h-9 rounded border border-border bg-surface px-2"
                value={subject}
                onChange={(event) => setBotId(event.target.value)}
              >
                {props.bots.map((one) => (
                  <option key={one.id} value={one.id}>
                    {one.name}
                  </option>
                ))}
              </select>
            )}
          </Field>
        )}
        {/* A workspace's connection has nobody whose behalf it could be on. */}
        {personal ? (
          <label className="flex h-9 items-center gap-1 text-sm">
            <input type="checkbox" checked={obo} onChange={(e) => setObo(e.target.checked)} />
            {t("connections.grantObo")}
          </label>
        ) : null}
        {grant ? null : (
          <Button size="sm" variant="ghost" aria-expanded={open} onClick={() => setOpen(!open)}>
            {t("connections.limits")}
          </Button>
        )}
      </div>

      {open ? (
        <>
          <fieldset className="flex min-w-0 flex-col gap-1">
            <legend className="text-sm font-medium">{t("connections.limitsTools")}</legend>
            <label className="flex items-center gap-1 text-sm">
              <input
                type="checkbox"
                checked={every}
                onChange={(event) => setEvery(event.target.checked)}
              />
              {t("connections.everyTool")}
            </label>
            {tools.isPending ? (
              <p role="status" className="text-sm text-fg-subtle">
                {t("connections.toolsLoading")}
              </p>
            ) : null}
            {tools.isError ? (
              <p role="alert" className="text-sm text-danger">
                {t("connections.toolsFailed", {
                  reason: tools.error instanceof RequestFailed ? tools.error.message : "",
                })}
              </p>
            ) : null}
            {rows.length > 0 ? (
              <VirtualList
                rows={rows}
                keyOf={(one) => one.name}
                label={t("connections.limitsTools")}
                estimateSize={48}
                className="max-h-72 rounded border border-border"
                rowClassName="border-b border-border px-2 py-1"
              >
                {(one) => (
                  <div className="flex items-center gap-2 text-sm">
                    <span className="flex min-w-0 flex-1 flex-col">
                      <span className="break-all">{one.name}</span>
                      {one.description ? (
                        <span className="truncate text-xs text-fg-muted">{one.description}</span>
                      ) : null}
                    </span>
                    <select
                      aria-label={t("connections.toolLeave", { name: one.name })}
                      className="h-8 shrink-0 rounded border border-border bg-surface px-1"
                      value={leaveOf(one.name)}
                      onChange={(event) => {
                        const leave = event.target.value as Leave;
                        setChosen((was) => new Map(was).set(one.name, leave));
                      }}
                    >
                      <option value="yes">{t("connections.toolYes")}</option>
                      <option value="ask">{t("connections.toolAsk")}</option>
                      {every ? null : <option value="no">{t("connections.toolNo")}</option>}
                    </select>
                  </div>
                )}
              </VirtualList>
            ) : null}
          </fieldset>

          <fieldset className="flex min-w-0 flex-col gap-1">
            <legend className="text-sm font-medium">{t("connections.limitsChannels")}</legend>
            <label className="flex items-center gap-1 text-sm">
              <input
                type="checkbox"
                checked={everywhere}
                onChange={(event) => setEverywhere(event.target.checked)}
              />
              {t("connections.everyChannel")}
            </label>
            {everywhere ? null : (
              <VirtualList
                rows={channels}
                keyOf={(one) => one.id}
                label={t("connections.limitsChannels")}
                estimateSize={32}
                className="max-h-48 rounded border border-border"
                rowClassName="px-2 py-1"
              >
                {(one) => (
                  <label className="flex items-center gap-1 text-sm">
                    <input
                      type="checkbox"
                      checked={placed(one)}
                      onChange={(event) => place(one, event.target.checked)}
                    />
                    {`#${one.name}`}
                  </label>
                )}
              </VirtualList>
            )}
          </fieldset>
        </>
      ) : null}

      <div className="flex flex-wrap items-center gap-2">
        <Button
          size="sm"
          disabled={save.isPending || !subject || nothing}
          onClick={() => save.mutate()}
        >
          {grant ? t("common.save") : t("connections.grantAdd")}
        </Button>
        {grant ? (
          <Button size="sm" variant="ghost" onClick={props.onDone}>
            {t("common.cancel")}
          </Button>
        ) : null}
        {nothing ? <Badge>{t("connections.limitsNothing")}</Badge> : null}
      </div>
      {save.isError ? (
        <p role="alert" className="text-sm text-danger">
          {save.error instanceof RequestFailed ? save.error.message : t("common.error")}
        </p>
      ) : null}
    </div>
  );
}

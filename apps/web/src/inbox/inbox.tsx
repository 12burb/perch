/**
 * The Inbox mode (spec §4 "Inbox: sidebar needs-you/mentions/threads/later; main approvals +
 * activity", §5.7 "approval inbox"; task 2.10).
 *
 * One queue of things waiting for one person, across every workspace they are in. The sidebar's
 * four sections are the same queue asked for differently, so the filter lives in the URL: a link to
 * what needs you is a link somebody can send.
 */
import "@perch/ui/i18n/inbox";
import { Button, type MessageKey, t } from "@perch/ui";
import { InboxList, type InboxRow } from "@perch/ui/inbox";
import { useInfiniteQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { useEffect } from "react";
import { NotLoaded } from "../components/not-loaded.tsx";
import { api, RequestFailed, unwrap } from "../lib/api.ts";
import { linkOf } from "../lib/push.ts";
import {
  type InboxItemRow,
  type InboxKindFilter,
  type InboxStatusFilter,
  inboxCounts,
  inboxQuery,
} from "../lib/queries.ts";
import { getSocket } from "../lib/ws.ts";
import { answerItem, each } from "./answer.ts";

/** The sidebar's four sections, as what each one asks the api for. */
export const INBOX_FILTERS = ["needs-you", "mentions", "threads", "later"] as const;
export type InboxFilter = (typeof INBOX_FILTERS)[number];

export function isFilter(value: unknown): value is InboxFilter {
  return typeof value === "string" && (INBOX_FILTERS as readonly string[]).includes(value);
}

export function askFor(filter: InboxFilter): {
  status: InboxStatusFilter;
  kind?: InboxKindFilter;
} {
  switch (filter) {
    case "mentions":
      return { status: "open", kind: "mention" };
    case "threads":
      return { status: "open", kind: "chain,reply" };
    case "later":
      return { status: "snoozed" };
    default:
      return { status: "open" };
  }
}

/** Tomorrow morning, which is what "later" means when nobody says when. */
export function tomorrow(from = new Date()): Date {
  const when = new Date(from);
  when.setDate(when.getDate() + 1);
  when.setHours(9, 0, 0, 0);
  return when.getTime() <= from.getTime() ? new Date(from.getTime() + 60 * 60 * 1000) : when;
}

function rowOf(item: InboxItemRow): InboxRow {
  return {
    id: item.id,
    kind: item.kind,
    title: item.title,
    body: item.body,
    detail: item.detail,
    url: item.url,
    status: item.status,
    snoozedUntil: item.snoozed_until,
    createdAt: item.created_at,
  };
}

/** Refetches the queue whenever something lands in it or leaves it (spec §7.2 `inbox:<user>`). */
export function useLiveInbox(userId: string): void {
  const queryClient = useQueryClient();
  useEffect(() => {
    if (!userId) return;
    const socket = getSocket();
    socket.subscribe(`inbox:${userId}`);
    return socket.onEvent((envelope) => {
      if (envelope.topic !== `inbox:${userId}`) return;
      // What is done with somebody's own connection, bot, token or name is told to them here too, and
      // is no item.
      if (/^(connection|tools|bot|api_token|user)\./.test(envelope.type)) return;
      void queryClient.invalidateQueries({ queryKey: ["inbox"] });
    });
  }, [userId, queryClient]);
}

export function InboxMain(props: { filter: InboxFilter }) {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const ask = askFor(props.filter);
  const queue = useInfiniteQuery(inboxQuery(ask));
  const items = queue.data?.pages.flatMap((page) => page.items) ?? [];
  const { total } = inboxCounts(queue.data);

  const invalidate = () => queryClient.invalidateQueries({ queryKey: ["inbox"] });

  // Whatever came of it, the queue is asked for again: an item somebody else dealt with is gone.
  const resolve = useMutation({
    mutationFn: (ids: string[]) =>
      each(ids, async (id) => {
        const result = await api.POST("/api/inbox/{id}/resolve", { params: { path: { id } } });
        if (result.error) throw new RequestFailed(result.response.status, result.error);
      }),
    onSettled: invalidate,
  });

  const answer = useMutation({
    mutationFn: (input: { ids: string[]; decision: "allow" | "deny" }) =>
      each(
        items.filter((one) => input.ids.includes(one.id)),
        (item) => answerItem(api, item, input.decision),
      ),
    onSettled: invalidate,
  });

  const snooze = useMutation({
    mutationFn: (ids: string[]) => {
      const until = tomorrow().toISOString();
      return each(ids, async (id) => {
        unwrap(
          await api.POST("/api/inbox/{id}/snooze", { params: { path: { id } }, body: { until } }),
        );
      });
    },
    onSettled: invalidate,
  });

  /** One line for the last thing done, so an old refusal does not outlive the next try. */
  const last = [resolve, answer, snooze].reduce((one, other) =>
    other.submittedAt > one.submittedAt ? other : one,
  );

  return (
    // The list is the landmark (InboxList labels itself), so this is a plain box around it.
    <div className="flex h-full min-h-0 flex-col">
      <header className="flex flex-wrap items-center gap-2 border-b border-border p-3">
        <h2 className="text-md font-semibold">{t(headingOf(props.filter))}</h2>
        {queue.data ? (
          <span className="text-sm text-fg-muted" data-testid="inbox-count">
            {t("inbox.waiting", { count: total })}
          </span>
        ) : null}
      </header>
      {last.error ? (
        <p role="alert" className="px-3 pt-2 text-sm text-danger">
          {last.error.message}
        </p>
      ) : null}
      <div className="min-h-0 flex-1 overflow-auto py-2">
        {queue.isError ? (
          // Whatever was read before stays up under it, and may be out of date.
          <NotLoaded what={t("inbox.notRead")} onRetry={() => void queue.refetch()} />
        ) : null}
        {queue.data ? (
          <InboxList
            rows={items.map(rowOf)}
            busy={resolve.isPending || snooze.isPending || answer.isPending}
            onAnswer={(ids, decision) => answer.mutate({ ids, decision })}
            onResolve={(ids) => resolve.mutate(ids)}
            onSnooze={(ids) => snooze.mutate(ids)}
            onOpen={(row) => {
              const item = items.find((one) => one.id === row.id);
              if (item?.url) void navigate(linkOf(item.url));
            }}
          />
        ) : queue.isError ? null : (
          <p className="px-4 text-sm text-fg-subtle">{t("common.loading")}</p>
        )}
        {queue.hasNextPage ? (
          <Button
            className="mx-2 mt-2 max-md:min-h-touch"
            disabled={queue.isFetchingNextPage}
            onClick={() => void queue.fetchNextPage()}
          >
            {t("ui.showMore", { count: Math.max(total - items.length, 1) })}
          </Button>
        ) : null}
      </div>
    </div>
  );
}

/** The heading each section carries, which is the sidebar section's own name (spec §4). */
function headingOf(filter: InboxFilter): MessageKey {
  switch (filter) {
    case "mentions":
      return "shell.inbox.mentions";
    case "threads":
      return "shell.inbox.threads";
    case "later":
      return "shell.inbox.later";
    default:
      return "shell.inbox.needsYou";
  }
}

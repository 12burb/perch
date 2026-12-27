/**
 * The Pull Requests page (spec §5.1 "Pull Requests page in Phase 3 with inline comments, request
 * changes, 'ask the agent to address review'"; task 3.20).
 *
 * Everything here is the connection's. Perch keeps no copy of a pull request, so this reads them
 * live and writes a review straight back — and the one thing it adds is the button that hands the
 * review to an agent.
 */
import "@perch/ui/i18n/code";
import { Badge, Button, t } from "@perch/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { Loaded } from "../components/loaded.tsx";
import { NotLoaded } from "../components/not-loaded.tsx";
import { api, RequestFailed, unwrap } from "../lib/api.ts";
import { shownRows } from "../lib/paged.ts";
import {
  connectionsQuery,
  pullRequestQuery,
  pullRequestsQuery,
  sessionQuery,
} from "../lib/queries.ts";

function said(error: unknown): string {
  return error instanceof RequestFailed ? error.message : t("common.error");
}

/** How often the panel looks whether the agent is done, when the session's own pane does not say. */
const ANSWER_EVERY_MS = 2_000;

/** Whether a session has said all it will about the review it was given. */
function isOver(status: string | undefined): boolean {
  return status === "ended" || status === "error";
}

/**
 * Whether there is anything in a review for the agent to do, by the api's own rule: a comment on a line,
 * or what a review says itself, which is all that Request changes writes. An approval asks for nothing.
 */
function asksForSomething(pr: {
  comments: unknown[];
  reviews: { state: string; body: string }[];
}): boolean {
  const asks = (one: { state: string; body: string }) =>
    one.body.trim() !== "" && one.state.toUpperCase() !== "APPROVED";
  return pr.comments.length > 0 || pr.reviews.some(asks);
}

/** What a check came to. One that was skipped, or has no opinion, has not failed. */
function checkState(conclusion: string | null, status: string): "passed" | "failed" | "running" {
  if (status !== "completed") return "running";
  return ["success", "neutral", "skipped"].includes(conclusion ?? "") ? "passed" : "failed";
}

const CHECK = {
  passed: { tone: "success", mark: "\u2713" },
  failed: { tone: "danger", mark: "\u2717" },
  running: { tone: "warning", mark: "\u2026" },
} as const;

/** Where a reviewer stands, in the provider's word for it: the ones that decide something stand out. */
const REVIEW_TONE: Record<string, "success" | "danger"> = {
  APPROVED: "success",
  CHANGES_REQUESTED: "danger",
};

const REVIEW_STATES = {
  APPROVED: "pr.state.APPROVED",
  CHANGES_REQUESTED: "pr.state.CHANGES_REQUESTED",
  COMMENTED: "pr.state.COMMENTED",
  DISMISSED: "pr.state.DISMISSED",
  PENDING: "pr.state.PENDING",
} as const;

/** A word of another provider's is shown as it came. */
function reviewState(state: string): string {
  const key = REVIEW_STATES[state.toUpperCase() as keyof typeof REVIEW_STATES];
  return key ? t(key) : state;
}

export function PullRequestsPanel(props: {
  workspaceId: string;
  projectId: string;
  /** Opening the session the agent answers in is the route's business, not this panel's. */
  onOpenSession?: (sessionId: string) => void;
}) {
  const connections = useQuery(connectionsQuery(props.workspaceId));
  const [connectionId, setConnectionId] = useState("");
  const [open, setOpen] = useState<number | null>(null);
  /** How many hundreds of each list are drawn (ADR-0167). */
  const [pages, setPages] = useState(1);
  /** What is being written about each, so that one's words never go out under another. */
  const [notes, setNotes] = useState<Record<number, string>>({});
  /** The session answering the review: said while it works and when it is done, never in silence. */
  const [started, setStarted] = useState<{ sessionId: string; branch: string } | null>(null);
  const queryClient = useQueryClient();
  const answer = useQuery({
    ...sessionQuery(started?.sessionId ?? ""),
    refetchInterval: (query) => (isOver(query.state.data?.status) ? false : ANSWER_EVERY_MS),
  });
  const over = started !== null && isOver(answer.data?.status);

  const list = useQuery(pullRequestsQuery(props.workspaceId, props.projectId, connectionId));
  const one = useQuery(
    pullRequestQuery(props.workspaceId, props.projectId, connectionId, open ?? 0),
  );

  const refresh = () =>
    queryClient.invalidateQueries({
      queryKey: ["pull-requests", props.workspaceId, props.projectId],
    });

  // The answer is a push, so the checks and the comments shown beside it are the ones from before it.
  useEffect(() => {
    if (!over) return;
    void queryClient.invalidateQueries({
      queryKey: ["pull-requests", props.workspaceId, props.projectId],
    });
  }, [over, queryClient, props.workspaceId, props.projectId]);

  const review = useMutation({
    mutationFn: async (wanted: {
      number: number;
      verdict: "approve" | "request_changes" | "comment";
      body: string;
    }) =>
      unwrap(
        await api.POST("/api/workspaces/{ws}/projects/{project}/pull-requests/{number}/reviews", {
          params: {
            path: { ws: props.workspaceId, project: props.projectId, number: wanted.number },
          },
          body: {
            connection_id: connectionId,
            verdict: wanted.verdict,
            ...(wanted.body ? { body: wanted.body } : {}),
          },
        }),
      ),
    onSuccess: (_reviewed, { number }) => {
      setNotes((all) => ({ ...all, [number]: "" }));
      void refresh();
    },
  });

  const address = useMutation({
    mutationFn: async () =>
      unwrap(
        await api.POST("/api/workspaces/{ws}/projects/{project}/pull-requests/{number}/address", {
          params: {
            path: { ws: props.workspaceId, project: props.projectId, number: open ?? 0 },
          },
          body: { connection_id: connectionId },
        }),
      ),
    onMutate: () => setStarted(null),
    onSuccess: (made) => {
      // The session list shows it, and the route opens it in the panel.
      void queryClient.invalidateQueries({
        queryKey: ["sessions", props.workspaceId, props.projectId],
      });
      setStarted({ sessionId: made.session_id, branch: made.branch });
      props.onOpenSession?.(made.session_id);
    },
  });

  /** Another one, or the list: what went wrong or right with the last one is not about it. */
  const show = (number: number | null) => {
    setOpen(number);
    setPages(1);
    setStarted(null);
    review.reset();
    address.reset();
  };

  const usable = connections.data ?? [];
  const pr = one.data;
  const hidden = pr
    ? Math.max(
        ...[pr.checks, pr.reviews, pr.comments].map((all) => shownRows<unknown>(all, pages).hidden),
      )
    : 0;
  const note = open === null ? "" : (notes[open] ?? "");
  const send = (verdict: "approve" | "request_changes" | "comment") => {
    if (open !== null) review.mutate({ number: open, verdict, body: note.trim() });
  };

  return (
    <div className="flex h-full flex-col gap-2 overflow-y-auto p-2" data-testid="pull-requests">
      <label className="flex items-center gap-2 text-sm">
        <span className="text-fg-muted">{t("git.connection")}</span>
        <select
          aria-label={t("git.connection")}
          className="rounded border border-border bg-surface px-2 py-1"
          value={connectionId}
          onChange={(event) => {
            setConnectionId(event.target.value);
            show(null);
          }}
        >
          <option value="">{t("git.connectionNone")}</option>
          {usable.map((row) => (
            <option key={row.id} value={row.id}>
              {row.provider}
            </option>
          ))}
        </select>
      </label>
      {connections.isError ? <Loaded query={connections}>{() => null}</Loaded> : null}

      {!connectionId ? (
        <p className="text-sm text-fg-subtle">{t("pr.pickConnection")}</p>
      ) : open === null ? (
        <>
          {/* A refusal is not an empty list: without this it read as nothing to review. */}
          <Loaded query={list}>{() => null}</Loaded>
          {list.data ? (
            <ul aria-label={t("pr.title")} className="flex flex-col gap-1">
              {list.data.pull_requests.length === 0 ? (
                <li className="text-sm text-fg-subtle">{t("pr.none")}</li>
              ) : (
                shownRows(list.data.pull_requests, pages).rows.map((row) => (
                  <li key={row.number}>
                    <button
                      type="button"
                      data-testid="pr-row"
                      className="flex w-full flex-col gap-0.5 rounded px-2 py-1 text-left hover:bg-raised"
                      onClick={() => show(row.number)}
                    >
                      <span className="truncate text-sm">
                        #{row.number} {row.title}
                      </span>
                      <span className="text-xs text-fg-subtle">
                        {row.head.branch} → {row.base.branch} · {row.author}
                        {row.draft ? ` · ${t("pr.draft")}` : ""}
                      </span>
                    </button>
                  </li>
                ))
              )}
              {shownRows(list.data.pull_requests, pages).hidden > 0 ? (
                <li>
                  <Button size="sm" variant="ghost" onClick={() => setPages(pages + 1)}>
                    {t("ui.showMore", {
                      count: shownRows(list.data.pull_requests, pages).hidden,
                    })}
                  </Button>
                </li>
              ) : null}
              {list.data.truncated ? (
                <li className="text-sm text-warning">{t("pr.listTruncated")}</li>
              ) : null}
            </ul>
          ) : null}
        </>
      ) : (
        <div className="flex flex-col gap-2">
          <Button size="sm" variant="ghost" onClick={() => show(null)}>
            {t("pr.back")}
          </Button>
          {!pr ? (
            <Loaded query={one}>{() => null}</Loaded>
          ) : (
            <>
              <span className="flex flex-wrap items-center gap-2">
                <a href={pr.url} className="font-medium hover:underline">
                  #{pr.number} {pr.title}
                </a>
                <span className="font-mono text-xs text-fg-subtle">{pr.head.branch}</span>
              </span>

              {pr.truncated ? <p className="text-sm text-warning">{t("pr.truncated")}</p> : null}
              {pr.checks_unread ? (
                <NotLoaded
                  className=""
                  what={t("pr.checksUnread")}
                  onRetry={() => void one.refetch()}
                />
              ) : null}
              {pr.checks.length > 0 ? (
                <ul aria-label={t("pr.checks")} className="flex flex-wrap items-center gap-1">
                  {shownRows(pr.checks, pages).rows.map((check, at) => {
                    const state = checkState(check.conclusion, check.status);
                    return (
                      // A matrix can run one name twice.
                      // biome-ignore lint/suspicious/noArrayIndexKey: sorted by the api, and only read
                      <li key={`${check.name} ${at}`}>
                        <Badge tone={CHECK[state].tone}>
                          <span aria-hidden="true">
                            {CHECK[state].mark} {check.name}
                          </span>
                          <span className="sr-only">
                            {t(`pr.check.${state}`, { name: check.name })}
                          </span>
                        </Badge>
                      </li>
                    );
                  })}
                </ul>
              ) : null}

              {pr.reviews.length > 0 ? (
                <ul aria-label={t("pr.reviews")} className="flex flex-col gap-1">
                  {shownRows(pr.reviews, pages).rows.map((one) => (
                    <li
                      key={one.id}
                      data-testid="pr-review"
                      className="flex flex-col gap-1 rounded border border-border p-2 text-sm"
                    >
                      <span className="flex flex-wrap items-center gap-2">
                        <span className="font-medium">{one.author}</span>
                        <Badge tone={REVIEW_TONE[one.state.toUpperCase()] ?? "neutral"}>
                          {reviewState(one.state)}
                        </Badge>
                      </span>
                      {one.body ? (
                        <p className="whitespace-pre-wrap break-words">{one.body}</p>
                      ) : null}
                    </li>
                  ))}
                </ul>
              ) : null}

              <ul aria-label={t("pr.comments")} className="flex flex-col gap-1">
                {pr.comments.length === 0 ? (
                  <li className="text-sm text-fg-subtle">{t("pr.noComments")}</li>
                ) : (
                  shownRows(pr.comments, pages).rows.map((comment) => (
                    <li
                      key={comment.id}
                      data-testid="pr-comment"
                      className="rounded border border-border bg-raised p-2 text-sm"
                    >
                      <span className="font-mono text-xs text-fg-subtle">
                        {comment.path}
                        {comment.line === null ? "" : `:${comment.line}`} · {comment.author}
                      </span>
                      <p className="whitespace-pre-wrap break-words">{comment.body}</p>
                    </li>
                  ))
                )}
              </ul>

              {hidden > 0 ? (
                <Button
                  size="sm"
                  variant="ghost"
                  className="self-start"
                  onClick={() => setPages(pages + 1)}
                >
                  {t("ui.showMore", { count: hidden })}
                </Button>
              ) : null}

              <label className="flex flex-col gap-1 text-sm">
                <span className="text-fg-muted">{t("pr.say")}</span>
                <textarea
                  className="min-h-16 rounded border border-border bg-surface px-2 py-1"
                  value={note}
                  onChange={(event) => setNotes({ ...notes, [open]: event.target.value })}
                />
              </label>
              <span className="flex flex-wrap gap-2">
                <Button size="sm" disabled={review.isPending} onClick={() => send("approve")}>
                  {t("pr.approve")}
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={review.isPending}
                  onClick={() => send("request_changes")}
                >
                  {t("pr.requestChanges")}
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={review.isPending}
                  onClick={() => send("comment")}
                >
                  {t("pr.comment")}
                </Button>
                <Button
                  size="sm"
                  disabled={
                    address.isPending || (started !== null && !over) || !asksForSomething(pr)
                  }
                  onClick={() => address.mutate()}
                >
                  {t("pr.address")}
                </Button>
              </span>
              {started ? (
                <span
                  role={answer.data?.status === "error" ? "alert" : "status"}
                  data-testid="pr-answer"
                  className={`break-words text-sm ${
                    answer.data?.status === "error" ? "text-danger" : "text-fg-muted"
                  }`}
                >
                  {over
                    ? (answer.data?.status_message ?? t("pr.addressDone"))
                    : t("pr.addressStarted", { branch: started.branch })}
                </span>
              ) : null}
              {review.error || address.error ? (
                <span role="alert" className="text-sm text-danger">
                  {said(review.error ?? address.error)}
                </span>
              ) : null}
            </>
          )}
        </div>
      )}
    </div>
  );
}

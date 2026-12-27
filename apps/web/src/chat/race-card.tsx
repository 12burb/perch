import "@perch/ui/i18n/chat";
import { Badge, Button, t } from "@perch/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { useConfirm } from "../components/confirm.tsx";
import { api, RequestFailed, unwrap } from "../lib/api.ts";
import type { MessageRow } from "../lib/queries.ts";
import { canPick, isOpen, raceView } from "./cards.ts";

function message(error: unknown): string {
  return error instanceof RequestFailed ? error.message : t("common.error");
}

/**
 * A race, as the comparison a person is being asked to make (spec §5.7; task 3.16): a row per
 * engine with what it changed, what it cost, and what the checks made of it, and a Pick on each
 * while the race is still open. The winner's diff is applied and the rest are discarded, so the
 * row is the whole decision — which is why the numbers are next to each other rather than in
 * four separate cards.
 *
 * It draws the race the api has, not the one the card describes: the rows come from
 * `GET /api/races/{id}` once it answers, and Pick is offered only then, only on a card the system
 * posted (ADR-0174). The card's own rows are shown while the race loads, to read.
 */
export function RaceCard(props: {
  block: Record<string, unknown>;
  authorType?: MessageRow["author_type"] | undefined;
}) {
  const client = useQueryClient();
  const raceId = String(props.block.raceId ?? "");
  // The card is rewritten in place as the race moves; its own state is part of the key so the
  // race is read again whenever the card changes.
  const stamp = JSON.stringify([props.block.state, props.block.entrants]);
  const race = useQuery({
    queryKey: ["race", raceId, stamp],
    enabled: raceId !== "",
    retry: false,
    queryFn: async () =>
      unwrap(await api.GET("/api/races/{id}", { params: { path: { id: raceId } } })),
  });
  const view = raceView(props.block, race.data);
  const state = view.state;
  const [failed, setFailed] = useState("");
  const pick = useMutation({
    mutationFn: async (entrant: string) => {
      unwrap(
        await api.POST("/api/races/{id}/pick/{entrant}", {
          params: { path: { id: raceId, entrant } },
        }),
      );
    },
    onSuccess: () => {
      setFailed("");
      void client.invalidateQueries();
    },
    onError: (error: unknown) => setFailed(message(error)),
  });
  const cancel = useMutation({
    mutationFn: async () => {
      unwrap(await api.POST("/api/races/{id}/cancel", { params: { path: { id: raceId } } }));
    },
    onSuccess: () => {
      setFailed("");
      void client.invalidateQueries();
    },
    onError: (error: unknown) => setFailed(message(error)),
  });
  const { ask, question } = useConfirm();
  const busy = pick.isPending || cancel.isPending;
  const tone = (one: string) =>
    one === "won"
      ? "success"
      : one === "failed"
        ? "danger"
        : one === "discarded"
          ? "neutral"
          : "warning";

  return (
    <div
      data-testid="race-card"
      className="my-1 flex flex-col gap-1 rounded border border-border bg-raised p-2"
    >
      <span className="flex flex-wrap items-center gap-2">
        <span className="font-medium">{t("chat.race")}</span>
        <Badge
          tone={state === "decided" ? "success" : state === "cancelled" ? "neutral" : "warning"}
        >
          {t(`chat.race.${state}` as "chat.race.running")}
        </Badge>
        {props.block.identifier ? (
          <span className="font-mono text-sm text-fg-muted">{String(props.block.identifier)}</span>
        ) : null}
        {view.decidedBy ? (
          <span className="text-sm text-fg-muted">
            {t(`chat.raceBy.${view.decidedBy}` as "chat.raceBy.checks")}
          </span>
        ) : null}
        {isOpen(view, props.authorType) ? (
          <Button
            size="compact"
            variant="ghost"
            className="ml-auto"
            aria-label={t("chat.raceCancelThis")}
            disabled={busy}
            onClick={() =>
              ask({
                title: t("chat.raceCancelTitle"),
                words: t("chat.raceCancelWords"),
                action: t("chat.raceCancel"),
                keep: t("chat.raceKeep"),
                onConfirm: () => cancel.mutate(),
              })
            }
          >
            {t("chat.raceCancel")}
          </Button>
        ) : null}
      </span>
      <ul aria-label={t("chat.raceEntrants")} className="flex flex-col gap-1">
        {view.entrants.map((one) => {
          const entrantState = one.state;
          const { checks, costUsd: cost, additions, deletions } = one;
          return (
            <li
              key={one.id}
              data-testid="race-entrant"
              className="flex flex-wrap items-center gap-2 text-sm"
            >
              <span className="font-medium">{one.engine}</span>
              <Badge tone={tone(entrantState)}>
                {t(`chat.raceEntrant.${entrantState}` as "chat.raceEntrant.running")}
              </Badge>
              {additions !== null || deletions !== null ? (
                <span className="font-mono text-fg-muted">
                  {t("chat.raceDiff", {
                    additions: String(additions ?? 0),
                    deletions: String(deletions ?? 0),
                  })}
                </span>
              ) : null}
              {cost !== null ? (
                <span className="text-fg-muted">
                  {t("chat.raceCost", { cost: cost.toFixed(2) })}
                </span>
              ) : null}
              {checks !== null ? (
                <span className={checks === 0 ? "text-success" : "text-danger"}>
                  {checks === 0 ? t("chat.raceChecksPass") : t("chat.raceChecksFail")}
                </span>
              ) : null}
              {canPick(view, props.authorType, one) ? (
                <Button
                  size="compact"
                  variant="ghost"
                  aria-label={t("chat.racePickOne", { engine: one.engine })}
                  disabled={busy}
                  onClick={() => pick.mutate(one.id)}
                >
                  {t("chat.racePick")}
                </Button>
              ) : null}
              {one.detail ? (
                <span className="w-full break-words text-fg-muted">{one.detail}</span>
              ) : null}
            </li>
          );
        })}
      </ul>
      {failed ? (
        <span role="alert" className="text-sm text-danger">
          {failed}
        </span>
      ) : null}
      {question}
    </div>
  );
}

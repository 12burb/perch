import "@perch/ui/i18n/settings";
import { Badge, Button, EmptyState, t } from "@perch/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { api, RequestFailed } from "../lib/api.ts";
import { useLiveRunners } from "../lib/live-runners.ts";
import { type RunnerRow, runnersQuery } from "../lib/queries.ts";
import { useConfirm } from "./confirm.tsx";
import { Loaded } from "./loaded.tsx";
import { RunnerStatus, TokenNotice } from "./runner-status.tsx";

function message(err: unknown): string {
  return err instanceof RequestFailed ? err.message : t("common.error");
}

function kindLabel(runner: RunnerRow): string {
  if (runner.workspace_id === null) return t("environments.kind.shared");
  return t(`environments.kind.${runner.kind}`);
}

/** The machines the workspace runs on, and which of them somebody may take away. */
export function RunnerList(props: { workspaceId: string; myId: string; canAdmin: boolean }) {
  useLiveRunners(props.workspaceId);
  const queryClient = useQueryClient();
  const runners = useQuery(runnersQuery(props.workspaceId));
  const [error, setError] = useState<string | null>(null);
  const remove = useMutation({
    mutationFn: async (runnerId: string) => {
      const result = await api.DELETE("/api/workspaces/{ws}/runners/{runner}", {
        params: { path: { ws: props.workspaceId, runner: runnerId } },
      });
      if (result.error) throw new RequestFailed(result.response.status, result.error);
      return runnerId;
    },
    onSuccess: async () => {
      setError(null);
      await queryClient.invalidateQueries({
        queryKey: ["workspace", props.workspaceId, "runners"],
      });
    },
    onError: (err) => setError(message(err)),
  });
  const { ask, question } = useConfirm();
  const rows = runners.data ?? [];
  if (rows.length === 0) {
    return (
      <Loaded query={runners}>
        {() => <EmptyState title={t("environments.empty")} hint={t("environments.emptyHint")} />}
      </Loaded>
    );
  }
  return (
    <section aria-labelledby="runners-heading" className="flex flex-col gap-3">
      <h2 id="runners-heading" className="text-md font-semibold">
        {t("environments.title")}
      </h2>
      {error ? (
        <p role="alert" className="text-sm text-danger">
          {error}
        </p>
      ) : null}
      <div>
        <table className="w-full table-fixed text-sm break-words">
          <thead>
            <tr className="text-left text-fg-muted">
              <th scope="col" className="py-1 pr-3 font-medium">
                {t("environments.machineName")}
              </th>
              <th scope="col" className="py-1 pr-3 font-medium">
                {t("environments.status")}
              </th>
              <th scope="col" className="hidden py-1 pr-3 font-medium sm:table-cell">
                {t("environments.kind")}
              </th>
              <th scope="col" className="hidden py-1 pr-3 font-medium sm:table-cell">
                {t("environments.lastSeen")}
              </th>
              <th scope="col" className="py-1 pr-3 font-medium">
                <span className="sr-only">{t("settings.actions")}</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {rows.map((runner) => {
              const mine = runner.owner_user_id === props.myId;
              const online = runner.connected;
              return (
                <tr key={runner.id} className="border-t border-border" data-testid="runner-row">
                  <td className="py-2 pr-3">
                    <span className="font-medium">{runner.name}</span>
                    {mine ? <Badge className="ml-2">{t("environments.you")}</Badge> : null}
                    {mine || props.canAdmin ? <TokenNotice runner={runner} /> : null}
                  </td>
                  <td className="py-2 pr-3">
                    <RunnerStatus runner={runner} />
                    {online && runner.sessions > 0 ? (
                      <span className="ml-2 text-fg-muted">
                        {t("environments.sessions", { count: runner.sessions })}
                      </span>
                    ) : null}
                  </td>
                  <td className="hidden py-2 pr-3 sm:table-cell">
                    {kindLabel(runner)}
                    {runner.platform ? (
                      <span className="ml-1 text-fg-muted">
                        {runner.platform}/{runner.arch ?? "?"}
                      </span>
                    ) : null}
                  </td>
                  <td className="hidden py-2 pr-3 text-fg-muted sm:table-cell">
                    {runner.last_seen_at
                      ? new Date(runner.last_seen_at).toLocaleString()
                      : t("environments.never")}
                  </td>
                  <td className="py-2 text-right">
                    {mine || props.canAdmin ? (
                      <Button
                        variant="danger"
                        size="sm"
                        aria-label={t("environments.removeOf", { name: runner.name })}
                        disabled={remove.isPending}
                        onClick={() =>
                          ask({
                            title: t("environments.removeTitle", { name: runner.name }),
                            words: t("environments.removeWords"),
                            action: t("environments.remove"),
                            onConfirm: () => remove.mutate(runner.id),
                          })
                        }
                      >
                        {t("environments.remove")}
                      </Button>
                    ) : null}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      {question}
    </section>
  );
}

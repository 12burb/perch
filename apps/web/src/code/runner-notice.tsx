import "@perch/ui/i18n/code";
import { t } from "@perch/ui";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef } from "react";
import { useLiveRunners } from "../lib/live-runners.ts";
import { runnersQuery } from "../lib/queries.ts";

/**
 * What a project page says while the runner its files are on is not there (ADR-0205). A hosted one is
 * started by whatever on the page needs it, and that waits: this is what it is waiting for. Whatever
 * could not wait any longer is asked again as soon as the runner is there.
 */
export function RunnerNotice(props: { workspaceId: string; runnerId: string }) {
  useLiveRunners(props.workspaceId);
  const queryClient = useQueryClient();
  const runners = useQuery(runnersQuery(props.workspaceId));
  const runner = runners.data?.find((one) => one.id === props.runnerId);
  const connected = runner?.connected;

  const wasAway = useRef(false);
  useEffect(() => {
    if (connected === undefined) return;
    if (connected && wasAway.current) {
      void queryClient.invalidateQueries({ predicate: (query) => query.state.status === "error" });
    }
    wasAway.current = !connected;
  }, [connected, queryClient]);

  if (!runner || runner.connected) return null;
  if (runner.kind !== "hosted") {
    return <Line>{t("runner.away", { name: runner.name })}</Line>;
  }
  if (runner.status === "failed") return <Line alert>{t("runner.failed")}</Line>;
  if (runner.status === "pulling") return <Line>{t("runner.pulling")}</Line>;
  if (runner.status === "starting") return <Line>{t("runner.starting")}</Line>;
  // Stopped, and nothing here has needed it yet.
  return null;
}

function Line(props: { alert?: boolean; children: string }) {
  return (
    <p
      role={props.alert ? "alert" : "status"}
      data-testid="runner-notice"
      className={`border-b border-border px-3 py-2 text-sm ${props.alert ? "text-danger" : "text-fg-muted"}`}
    >
      {props.children}
    </p>
  );
}

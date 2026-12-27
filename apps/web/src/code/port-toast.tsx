/**
 * "This project is listening on port 5173" (spec §5.6 "auto-detect ports … → toast"). A dev server
 * started in a terminal, by an agent or on the machine itself is otherwise found by whoever thinks of
 * looking under Previews.
 */
import "@perch/ui/i18n/code";
import { Button, t } from "@perch/ui";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { previewsQuery } from "../lib/queries.ts";
import { getSocket } from "../lib/ws.ts";

export function PortToast(props: {
  workspaceId: string;
  projectId: string;
  /** The Preview is on screen, which says as much itself. */
  previewing: boolean;
  onOpen: (port: number) => void;
}) {
  const { workspaceId, projectId, previewing } = props;
  const queryClient = useQueryClient();
  const [port, setPort] = useState<number | null>(null);

  useEffect(() => {
    setPort(null);
    if (previewing) return;
    let left = false;
    const socket = getSocket();
    socket.subscribe(`ws:${workspaceId}`);
    const off = socket.onEvent(async (envelope) => {
      if (envelope.type !== "preview.port_detected" || envelope.topic !== `ws:${workspaceId}`)
        return;
      const detected = (envelope.payload as { port: number }).port;
      // The whole workspace is told. Whether it is this project's, and on a machine that serves this
      // member, is for the list to say.
      const listed = await queryClient
        .fetchQuery({ ...previewsQuery(workspaceId, projectId), staleTime: 0 })
        .catch(() => null);
      const here = listed?.ports.some((one) => one.port === detected && one.runner_id !== "");
      if (here && !left) setPort(detected);
    });
    return () => {
      left = true;
      off();
    };
  }, [queryClient, workspaceId, projectId, previewing]);

  // The region is there before it has anything to say, or a screen reader would not hear it.
  return (
    <div role="status" className="absolute inset-x-2 top-2 z-40 sm:left-auto sm:w-80">
      {port === null ? null : (
        <div
          data-testid="port-toast"
          className="rounded border border-border bg-surface p-2 shadow-md"
        >
          <p className="text-sm">{t("preview.detected", { port: String(port) })}</p>
          <div className="mt-1 flex items-center gap-2">
            <Button size="sm" variant="secondary" onClick={() => props.onOpen(port)}>
              {t("preview.open")}
            </Button>
            <Button size="sm" variant="ghost" onClick={() => setPort(null)}>
              {t("common.dismiss")}
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}

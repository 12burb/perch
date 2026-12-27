import { useQueryClient } from "@tanstack/react-query";
import { useEffect } from "react";
import { getSocket } from "./ws.ts";

/**
 * Refetches the workspace's runners whenever a runner.* event arrives on its topic, and when somebody
 * leaves: the machines they had connected go with them, online or not (ADR-0199).
 */
export function useLiveRunners(workspaceId: string) {
  const queryClient = useQueryClient();
  useEffect(() => {
    const socket = getSocket();
    socket.subscribe(`ws:${workspaceId}`);
    return socket.onEvent((envelope) => {
      if (envelope.topic !== `ws:${workspaceId}`) return;
      if (envelope.type.startsWith("runner.") || envelope.type === "member.removed") {
        void queryClient.invalidateQueries({ queryKey: ["workspace", workspaceId, "runners"] });
      }
    });
  }, [queryClient, workspaceId]);
}

import { useQueryClient } from "@tanstack/react-query";
import { useEffect } from "react";
import { getSocket } from "./ws.ts";

/** Refetches the workspace's projects whenever a project.* event arrives on its topic. */
export function useLiveProjects(workspaceId: string | null): void {
  const queryClient = useQueryClient();
  useEffect(() => {
    if (!workspaceId) return;
    const socket = getSocket();
    socket.subscribe(`ws:${workspaceId}`);
    return socket.onEvent((envelope) => {
      if (envelope.topic === `ws:${workspaceId}` && envelope.type.startsWith("project.")) {
        void queryClient.invalidateQueries({ queryKey: ["workspace", workspaceId, "projects"] });
      }
    });
  }, [queryClient, workspaceId]);
}

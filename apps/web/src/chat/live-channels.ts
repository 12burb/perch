import { useQueryClient } from "@tanstack/react-query";
import { useEffect } from "react";
import { getSocket } from "../lib/ws.ts";
import { coalesced } from "./live.ts";

/**
 * Keeps the workspace's rooms as they are now, on every screen: which there are, who is in them, and
 * how much of each is unread (ADR-0215). The count is the api's, so it is read again when something
 * is said or taken down anywhere, and when this person has read something, here or on another device.
 * However much is said, that is one reading at a time.
 */
export function useLiveChannels(workspaceId: string, myId: string): void {
  const queryClient = useQueryClient();
  useEffect(() => {
    if (!workspaceId) return;
    const topic = `ws:${workspaceId}`;
    const queryKey = ["workspace", workspaceId, "channels"];
    const counts = coalesced(() => queryClient.invalidateQueries({ queryKey, exact: true }));
    const rooms = coalesced(() => queryClient.invalidateQueries({ queryKey }));
    const socket = getSocket();
    socket.subscribe(topic);
    const off = socket.onEvent((envelope) => {
      if (envelope.topic !== topic) return;
      const { type } = envelope;
      if (type.startsWith("channel.")) rooms.ask();
      else if (type === "message.created" || type === "message.deleted") counts.ask();
      else if (type === "message.updated") {
        // An edit, or a bot's finished answer, that names this person now, or does not any more.
        const { named = [], unnamed = [] } = envelope.payload as Partial<Record<string, string[]>>;
        if (named.includes(myId) || unnamed.includes(myId)) counts.ask();
      } else if (type === "read_state.updated") {
        if ((envelope.payload as { userId: string }).userId === myId) counts.ask();
      }
    });
    return () => {
      off();
      counts.stop();
      rooms.stop();
    };
  }, [workspaceId, myId, queryClient]);
}

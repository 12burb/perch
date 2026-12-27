import type { WsServerEnvelope } from "@perch/events";
import { type QueryClient, type QueryKey, useQueryClient } from "@tanstack/react-query";
import { useEffect } from "react";
import { getSocket } from "../lib/ws.ts";

/**
 * What an event leaves out of date on Work's screens: the lists, the item that is open, the chart of a
 * cycle, what a card knows of its session. An agent that was asking and then failed leaves its item
 * where it was, so no event names the item. The lists are of the project the event is about, which need
 * not be the one on the board: an item of another one can be open in the panel.
 */
export function staleOnBoard(
  envelope: Pick<WsServerEnvelope, "topic" | "type" | "payload">,
  workspaceId: string,
  projectId: string,
): QueryKey[] {
  if (envelope.topic !== `ws:${workspaceId}`) return [];
  const said = (envelope.payload ?? {}) as {
    projectId?: string;
    workItemId?: string;
    sessionId?: string;
    raceId?: string;
  };
  const list = (name: string): QueryKey => [
    "workspace",
    workspaceId,
    name,
    said.projectId ?? projectId,
  ];
  switch (envelope.type.split(".")[0]) {
    case "work_item":
    case "intake":
      return [
        list("work"),
        list("intake"),
        ["cycle"],
        ["work-relations"],
        ...(said.workItemId ? [["work-item", said.workItemId]] : []),
      ];
    case "cycle":
      return [list("cycles"), ["cycle"]];
    case "module":
      return [list("modules")];
    case "view":
      return [list("views"), list("work")];
    case "merge":
      return [list("merge-queue")];
    case "race":
      return [list("races"), ...(said.raceId ? [["race", said.raceId]] : [])];
    case "session":
      return envelope.type === "session.status" && said.sessionId
        ? [["session", said.sessionId]]
        : [];
    default:
      return [];
  }
}

/** After this person has changed an item: what everybody else's screen does when it hears of it. */
export function refreshWork(
  queryClient: QueryClient,
  workspaceId: string,
  item: { id: string; project_id: string },
): void {
  const heard = {
    topic: `ws:${workspaceId}`,
    type: "work_item.updated",
    payload: { projectId: item.project_id, workItemId: item.id },
  };
  for (const queryKey of staleOnBoard(heard, workspaceId, item.project_id)) {
    void queryClient.invalidateQueries({ queryKey });
  }
}

/** One move is several events, and an agent makes several moves: they are read again together. */
const TOGETHER_MS = 100;

/** The board changes while you are looking at it, because the sessions doing its items do. */
export function useLiveBoard(workspaceId: string, projectId: string): void {
  const queryClient = useQueryClient();
  useEffect(() => {
    if (!projectId) return;
    const socket = getSocket();
    socket.subscribe(`ws:${workspaceId}`);
    const stale = new Map<string, QueryKey>();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const readAgain = () => {
      timer = undefined;
      for (const queryKey of stale.values()) void queryClient.invalidateQueries({ queryKey });
      stale.clear();
    };
    const stop = socket.onEvent((envelope) => {
      for (const key of staleOnBoard(envelope, workspaceId, projectId)) {
        stale.set(JSON.stringify(key), key);
      }
      if (stale.size > 0) timer ??= setTimeout(readAgain, TOGETHER_MS);
    });
    return () => {
      stop();
      clearTimeout(timer);
      readAgain();
    };
  }, [queryClient, workspaceId, projectId]);
}

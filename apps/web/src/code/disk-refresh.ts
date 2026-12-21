/**
 * Files change under the editor: an agent's round writes them, somebody else saves one. The open
 * tabs, the tree and the Git panel then show what was there before, and a save from a tab like
 * that writes the old text over the agent's work. The api says when it may have happened, on the
 * workspace's topic; this is what the client does about it.
 */
import type { WsServerEnvelope } from "@perch/events";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect } from "react";
import { type FsFile, fsKey, fsReadQuery } from "../lib/queries.ts";
import { getSocket } from "../lib/ws.ts";
import { editorFor, useEditorStore } from "./editor-store.ts";

/**
 * Whether an event means that this project's files may have changed: a write through the api, a
 * session that stopped running (the event names no project, so any of the workspace's counts), a
 * restored checkpoint, or a gap in what this tab heard.
 */
export function touchesFiles(
  envelope: WsServerEnvelope,
  workspaceId: string,
  projectId: string,
): boolean {
  if (envelope.topic !== `ws:${workspaceId}`) return false;
  const payload = envelope.payload as {
    projectId?: string;
    changes?: string[];
    status?: string;
  };
  switch (envelope.type) {
    case "project.updated":
      return payload.projectId === projectId && payload.changes?.includes("files") === true;
    case "session.status":
      return payload.status !== "running";
    case "checkpoint.restored":
    case "resync":
      return true;
    default:
      return false;
  }
}

/**
 * Reads the open files again and shows what is there now. A tab with unsaved changes is left as it
 * is, and so is one that was edited or saved while its file was being read.
 */
export async function refreshOpenFiles(
  projectId: string,
  read: (path: string) => Promise<FsFile>,
): Promise<void> {
  const { files } = editorFor(useEditorStore.getState(), projectId);
  await Promise.all(
    files
      .filter((file) => file.loaded && !file.error && file.content === file.original)
      .map(async (file) => {
        try {
          const now = await read(file.path);
          useEditorStore.getState().refreshed(projectId, file.path, file.original, now);
        } catch {
          // Gone, or the runner is away: the tab keeps what it has.
        }
      }),
  );
}

/** Keeps an open project's tabs, file queries and Git panel in step with its files. */
export function useFilesOnDisk(workspaceId: string | null, projectId: string | null): void {
  const queryClient = useQueryClient();
  useEffect(() => {
    if (!workspaceId || !projectId) return;
    const socket = getSocket();
    socket.subscribe(`ws:${workspaceId}`);
    return socket.onEvent((envelope) => {
      if (!touchesFiles(envelope, workspaceId, projectId)) return;
      void queryClient.invalidateQueries({ queryKey: fsKey(workspaceId, projectId) });
      void queryClient.invalidateQueries({ queryKey: ["git", workspaceId, projectId] });
      void refreshOpenFiles(projectId, (path) =>
        queryClient.fetchQuery(fsReadQuery(workspaceId, projectId, path)),
      );
    });
  }, [queryClient, workspaceId, projectId]);
}

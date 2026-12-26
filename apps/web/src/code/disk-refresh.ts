/**
 * Files change under the editor: an agent's round writes them, somebody else saves one. The open
 * tabs, the tree and the Git panel then show what was there before, and a save from a tab like
 * that writes the old text over the agent's work. The api says when it may have happened, on the
 * workspace's topic; this is what the client does about it, and it does the same when somebody comes
 * back to the project. What it misses all the same (a command in a terminal says nothing) the save
 * finds: it names the version it was made from (ADR-0207).
 */
import type { WsServerEnvelope } from "@perch/events";
import { type QueryClient, useQueryClient } from "@tanstack/react-query";
import { useEffect } from "react";
import { api, unwrap } from "../lib/api.ts";
import { type FsFile, fsKey, fsReadQuery } from "../lib/queries.ts";
import { getSocket } from "../lib/ws.ts";
import { editorFor, useEditorStore } from "./editor-store.ts";

/**
 * Whether an event means that this project's files may have changed: a write through the api, a
 * session that stopped running (the event names no project, so any of the workspace's counts), a
 * restored checkpoint, a rejected hunk, or a gap in what this tab heard.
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
    case "diff.applied":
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

/** What is at a path now, or null when there is no file there any more. */
export async function onDisk(
  queryClient: QueryClient,
  workspaceId: string,
  projectId: string,
  path: string,
): Promise<FsFile | null> {
  try {
    return await queryClient.fetchQuery(fsReadQuery(workspaceId, projectId, path));
  } catch (failure) {
    // A read says the same of a file that is gone and of a runner that is.
    const { exists } = unwrap(
      await api.GET("/api/workspaces/{ws}/projects/{project}/fs/stat", {
        params: { path: { ws: workspaceId, project: projectId }, query: { path } },
      }),
    );
    if (!exists) return null;
    throw failure;
  }
}

/** Keeps an open project's tabs, file queries and Git panel in step with its files. */
export function useFilesOnDisk(workspaceId: string | null, projectId: string | null): void {
  const queryClient = useQueryClient();
  useEffect(() => {
    if (!workspaceId || !projectId) return;
    const refresh = () => {
      void queryClient.invalidateQueries({ queryKey: fsKey(workspaceId, projectId) });
      void queryClient.invalidateQueries({ queryKey: ["git", workspaceId, projectId] });
      void refreshOpenFiles(projectId, (path) =>
        queryClient.fetchQuery(fsReadQuery(workspaceId, projectId, path)),
      );
    };
    const socket = getSocket();
    socket.subscribe(`ws:${workspaceId}`);
    const off = socket.onEvent((envelope) => {
      if (touchesFiles(envelope, workspaceId, projectId)) refresh();
    });
    // The tabs outlive the page, and nobody listened for this project while it was away.
    refresh();
    return off;
  }, [queryClient, workspaceId, projectId]);
}

/**
 * The ways into a session from the keyboard (spec §4: ⌘I agent panel, ⌘L new session) and from ⌘K's
 * quick actions (task 2.18): which session it is, and what is said when there is none to be had.
 */
import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useMemo, useRef, useState } from "react";
import { api, unwrap } from "../lib/api.ts";
import { meQuery, sessionsQuery } from "../lib/queries.ts";
import { useActionQueue } from "./action-store.ts";

export type OpenSession = {
  /** This person's newest session here, or a new one. */
  newest: () => void;
  /** A new one, on the project's own choice of engine and brain. */
  fresh: () => void;
  /** Runs a prompt action in the session that is open, in sight, or in the newest one. */
  act: (actionId: string) => void;
  /** ⌘I: folds the open session away and back; with none open, opens the newest. */
  toggle: () => void;
  /** Why the last of these came to nothing. */
  error: Error | null;
  dismiss: () => void;
};

export function useOpenSession(input: {
  workspaceId: string | null;
  projectId: string | null;
  sessionId: string | undefined;
  open: (sessionId: string) => void;
  showPanel: () => void;
  togglePanel: () => void;
}): OpenSession {
  const { workspaceId, projectId, sessionId, open, showPanel, togglePanel } = input;
  const queryClient = useQueryClient();
  const queue = useActionQueue((store) => store.run);
  const [error, setError] = useState<Error | null>(null);
  /** One at a time: a key pressed again while the api thinks is the same ask. */
  const busy = useRef(false);

  const start = useCallback(
    async (anew: boolean) => {
      if (!workspaceId || !projectId || busy.current) return;
      busy.current = true;
      setError(null);
      try {
        // Somebody else's would refuse the turn (ADR-0196).
        const mine = anew ? null : await queryClient.ensureQueryData(meQuery);
        const listed = mine
          ? await queryClient.fetchQuery(sessionsQuery(workspaceId, projectId))
          : [];
        const there = listed.find((one) => one.status !== "ended" && one.user_id === mine?.id);
        if (there) {
          open(there.id);
          return;
        }
        const made = unwrap(
          await api.POST("/api/workspaces/{ws}/projects/{project}/sessions", {
            params: { path: { ws: workspaceId, project: projectId } },
            body: {},
          }),
        );
        void queryClient.invalidateQueries({ queryKey: ["sessions", workspaceId, projectId] });
        open(made.id);
      } catch (failure) {
        // There is nobody to take what was queued for it, and whoever opens a session later did not
        // ask for that. One that waits for the session that is open goes on waiting.
        if (!anew || !sessionId) useActionQueue.getState().take(projectId);
        setError(failure instanceof Error ? failure : new Error(String(failure)));
      } finally {
        busy.current = false;
      }
    },
    [workspaceId, projectId, sessionId, queryClient, open],
  );

  return useMemo(
    () => ({
      newest: () => void start(false),
      fresh: () => void start(true),
      act: (actionId) => {
        if (!projectId) return;
        queue(projectId, actionId);
        // The pane that takes it is there only while the panel is.
        if (sessionId) showPanel();
        else void start(false);
      },
      toggle: () => (sessionId ? togglePanel() : void start(false)),
      error,
      dismiss: () => setError(null),
    }),
    [start, projectId, sessionId, queue, showPanel, togglePanel, error],
  );
}

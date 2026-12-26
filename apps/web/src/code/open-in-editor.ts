import type { ShellState } from "@perch/ui";
import type { useNavigate } from "@tanstack/react-router";
import { useCallback, useRef } from "react";
import { useEditorStore } from "./editor-store.ts";

/**
 * Opens a file where it can be seen: a path in the terminal, a file of a diff, a hit in the codebase
 * and a row of the tree all mean "show me". On a phone the sheet that covers the editor closes, and
 * the Preview gives main back. The session in the panel stays open: a file is often opened to look at
 * what the agent just changed. The callback stays the same for as long as the screen is up, for the
 * reason `useOpenDrawer` gives.
 */
export function useOpenInEditor(place: {
  shell: { state: ShellState; onStateChange: (state: ShellState) => void };
  navigate: ReturnType<typeof useNavigate>;
  workspace: string;
  project: { id: string; key: string } | null | undefined;
}): (path: string, line?: number) => void {
  const latest = useRef(place);
  latest.current = place;
  return useCallback((path, line) => {
    const { shell, navigate, workspace, project } = latest.current;
    if (!project) return;
    useEditorStore.getState().open(project.id, path, line === undefined ? undefined : { line });
    if (shell.state.mobileSheet) shell.onStateChange({ ...shell.state, mobileSheet: null });
    void navigate({
      to: "/$workspace/code/$project",
      params: { workspace, project: project.key },
      search: (previous: Record<string, unknown>) =>
        typeof previous.session === "string" && previous.session
          ? { session: previous.session }
          : {},
    });
  }, []);
}

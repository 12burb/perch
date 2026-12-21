import type { ShellState } from "@perch/ui";
import { useCallback, useRef } from "react";

/**
 * Opens the drawer from anywhere on a screen, as a callback that stays the same for as long as the
 * screen is up. The shell's value is a new object on every render of the shell, so a callback that
 * closes over it is new every time as well; a screen that hands such a callback to the panel or to
 * ⌘K (an effect that sets shell state) would render the shell again, and again, without end.
 */
export function useOpenDrawer(shell: {
  state: ShellState;
  onStateChange: (state: ShellState) => void;
}): () => void {
  const latest = useRef(shell);
  latest.current = shell;
  return useCallback(() => {
    const { state, onStateChange } = latest.current;
    onStateChange({ ...state, drawerOpen: true });
  }, []);
}

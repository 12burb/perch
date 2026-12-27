import type { ShellState } from "@perch/ui";
import { useCallback, useRef } from "react";

type Shell = { state: ShellState; onStateChange: (state: ShellState) => void };

/**
 * Changes the shell from anywhere on a screen, through a callback that stays the same for as long as
 * the screen is up. The shell's value is a new object on every render of the shell, so a callback that
 * closes over it is new every time as well; a screen that hands such a callback to the panel or to
 * ⌘K (an effect that sets shell state) would render the shell again, and again, without end.
 */
function useShellChange<Args extends unknown[]>(
  shell: Shell,
  change: (state: ShellState, ...args: Args) => Partial<ShellState>,
): (...args: Args) => void {
  const latest = useRef({ shell, change });
  latest.current = { shell, change };
  return useCallback((...args: Args) => {
    const { shell, change } = latest.current;
    shell.onStateChange({ ...shell.state, ...change(shell.state, ...args) });
  }, []);
}

export function useOpenDrawer(shell: Shell): () => void {
  return useShellChange(shell, () => ({ drawerOpen: true }));
}

/** The panel: a region beside the page, and on a phone a sheet over it. */
export function useOpenPanel(shell: Shell, mobile: boolean): () => void {
  return useShellChange(shell, () => (mobile ? { mobileSheet: "panel" } : { panelOpen: true }));
}

export function useTogglePanel(shell: Shell, mobile: boolean): () => void {
  return useShellChange(shell, ({ mobileSheet, panelOpen }) =>
    mobile ? { mobileSheet: mobileSheet === "panel" ? null : "panel" } : { panelOpen: !panelOpen },
  );
}

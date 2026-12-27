import { useEffect } from "react";

/** One of chat's keys (spec §4), which is a command of the palette as well. */
export type ChatKey = {
  id: "unreads" | "search" | "dms";
  /** With ⌘ or Ctrl. */
  key: string;
  shift: boolean;
  shortcut: string;
  run: () => void;
};

/**
 * Binds them where what they are for is on screen: elsewhere the same keys are somebody else's. Whoever
 * is nearer to a key has it first: the terminal's Ctrl+L clears it. A key that is held down is pressed
 * once: it goes on being ours, so that the browser does not take it, and runs nothing more.
 */
export function useKeys(keys: readonly Pick<ChatKey, "key" | "shift" | "run">[]): void {
  useEffect(() => {
    if (keys.length === 0) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented || !(event.metaKey || event.ctrlKey) || event.altKey) return;
      const pressed = keys.find(
        (one) => one.key === event.key.toLowerCase() && one.shift === event.shiftKey,
      );
      if (!pressed) return;
      event.preventDefault();
      if (!event.repeat) pressed.run();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [keys]);
}

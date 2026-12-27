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

/** Binds them where chat is on screen: elsewhere the same keys are somebody else's. */
export function useChatKeys(keys: readonly ChatKey[]): void {
  useEffect(() => {
    if (keys.length === 0) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented || !(event.metaKey || event.ctrlKey) || event.altKey) return;
      const pressed = keys.find(
        (one) => one.key === event.key.toLowerCase() && one.shift === event.shiftKey,
      );
      if (!pressed) return;
      event.preventDefault();
      pressed.run();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [keys]);
}

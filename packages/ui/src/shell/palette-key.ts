import { useEffect } from "react";

/**
 * ⌘K / Ctrl+K opens the palette, except when an editor claimed that very keydown for an inline
 * edit (spec §4). The editor sees the event first, so it answers for the event, not for a state.
 */
export function useCommandPaletteShortcut(
  onOpen: () => void,
  options: { isEditorOwning?: (event: KeyboardEvent) => boolean } = {},
): void {
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (
        event.key.toLowerCase() !== "k" ||
        !(event.metaKey || event.ctrlKey) ||
        event.shiftKey ||
        event.altKey
      )
        return;
      if (options.isEditorOwning?.(event)) return;
      event.preventDefault();
      onOpen();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onOpen, options.isEditorOwning]);
}

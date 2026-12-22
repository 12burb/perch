import { useEffect } from "react";
import { useEditorStore } from "./editor-store.ts";

/** Whether any open file, in any project, holds changes that are not on disk. */
export function hasUnsaved(): boolean {
  return Object.values(useEditorStore.getState().byProject).some((editor) =>
    editor.files.some((file) => file.content !== file.original),
  );
}

/**
 * Has the browser ask before a page with unsaved files goes away. The buffers live in this tab's
 * memory only, and more than closing the tab ends them: a reload does, and so does every link that
 * loads a page afresh, which the sidebar's are.
 */
export function useUnsavedGuard(): void {
  useEffect(() => {
    const onLeave = (event: BeforeUnloadEvent) => {
      if (hasUnsaved()) event.preventDefault();
    };
    window.addEventListener("beforeunload", onLeave);
    return () => window.removeEventListener("beforeunload", onLeave);
  }, []);
}

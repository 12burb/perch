import { useEffect } from "react";
import { useDrafts } from "../work/drafts.ts";
import { useEditorStore } from "./editor-store.ts";

/**
 * Whether anything typed in this tab is not stored: an open file, in any project, or the description
 * of a work item.
 */
export function hasUnsaved(): boolean {
  return (
    Object.keys(useDrafts.getState().byItem).length > 0 ||
    Object.values(useEditorStore.getState().byProject).some((editor) =>
      editor.files.some((file) => file.content !== file.original),
    )
  );
}

/** Lets go of all of it, for the person who is signing out: the next one in this tab is somebody else. */
export function forgetUnsaved(): void {
  useEditorStore.setState({ byProject: {} });
  useDrafts.setState({ byItem: {} });
}

/**
 * Has the browser ask before a page with unsaved typing goes away. The buffers live in this tab's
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

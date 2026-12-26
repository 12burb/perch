/**
 * The question before a write that would take somebody's unsaved typing with it (ADR-0207): a
 * rejected hunk, an applied code block, a drafted AGENTS.md, an element edit, another branch. The
 * tab of a file that is written over is loaded again, and what was typed there is not on any disk.
 */
import "@perch/ui/i18n/code";
import { Button, Dialog, t } from "@perch/ui";
import { type ReactNode, useCallback, useState } from "react";
import { editorFor, useEditorStore } from "./editor-store.ts";

/** What somebody agreed to lose: the text of each tab as it was when they were asked. */
export type Dropped = ReadonlyMap<string, string>;

/** Nobody was asked, or nothing was unsaved. */
export const NOTHING: Dropped = new Map();

const open = (projectId: string) => editorFor(useEditorStore.getState(), projectId).files;

/** The unsaved text of the open files among `paths`, or of every open file. */
export function unsaved(projectId: string, paths?: readonly string[]): Dropped {
  return new Map(
    open(projectId)
      .filter((file) => file.content !== file.original && (!paths || paths.includes(file.path)))
      .map((file) => [file.path, file.content]),
  );
}

/**
 * Of the files a write has changed, the ones whose tab may show what is there now: nothing unsaved
 * in it, or just what its person let go. Typing that began after the question stays, and the next
 * save of it says that the file has changed.
 */
export function replaceable(
  projectId: string,
  paths: readonly string[],
  dropped: Dropped,
): string[] {
  const kept = open(projectId).filter(
    (file) => file.content !== file.original && dropped.get(file.path) !== file.content,
  );
  return paths.filter((path) => !kept.some((file) => file.path === path));
}

export function useDiscardQuestion(projectId: string): {
  /** What may be dropped, once somebody says so where there is anything; null when they do not. */
  ask: (paths?: readonly string[]) => Promise<Dropped | null>;
  question: ReactNode;
} {
  const [asked, setAsked] = useState<{
    dropped: Dropped;
    answer: (dropped: Dropped | null) => void;
  } | null>(null);
  const ask = useCallback(
    (paths?: readonly string[]) => {
      const dropped = unsaved(projectId, paths);
      if (dropped.size === 0) return Promise.resolve(dropped);
      return new Promise<Dropped | null>((answer) => setAsked({ dropped, answer }));
    },
    [projectId],
  );
  const settle = (yes: boolean) => {
    asked?.answer(yes ? asked.dropped : null);
    setAsked(null);
  };
  const question = asked ? (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) settle(false);
      }}
      title={t("editor.discard.title")}
      description={t("editor.discard.body")}
    >
      <ul className="pb-3 font-mono text-sm">
        {[...asked.dropped.keys()].map((path) => (
          <li key={path} className="break-all">
            {path}
          </li>
        ))}
      </ul>
      <div className="flex flex-wrap justify-end gap-2">
        <Button variant="ghost" onClick={() => settle(false)}>
          {t("common.cancel")}
        </Button>
        <Button variant="danger" onClick={() => settle(true)}>
          {t("editor.discard.confirm")}
        </Button>
      </div>
    </Dialog>
  ) : null;
  return { ask, question };
}

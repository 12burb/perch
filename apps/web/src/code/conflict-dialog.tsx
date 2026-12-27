/**
 * A save that would have written over somebody's work (ADR-0207): the file changed after it was
 * opened, so nothing was written, and this asks which of the two stays. Closing it decides nothing;
 * the tab keeps its unsaved changes and the next save asks again.
 */
import "@perch/ui/i18n/code";
import { Button, Dialog, t } from "@perch/ui";
import { lazy, Suspense, useState } from "react";
import type { FsFile } from "../lib/queries.ts";

const Difference = lazy(() => import("./difference.tsx").then((m) => ({ default: m.Difference })));

export function ConflictDialog(props: {
  path: string;
  /** The buffer that could not be saved. */
  mine: string;
  /** What is there now, or null when the file is gone. */
  now: FsFile | null;
  onKeepMine: () => void;
  /** The other one takes the tab; with no file left there is none, and the tab closes. */
  onTakeOther: () => void;
  onClose: () => void;
}) {
  const { now } = props;
  const [comparing, setComparing] = useState(false);
  const name = props.path.slice(props.path.lastIndexOf("/") + 1);
  const comparable = now !== null && now.encoding === "utf8" && !now.truncated;
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) props.onClose();
      }}
      title={t(now ? "editor.conflict.title" : "editor.conflict.goneTitle", { name })}
      description={t(now ? "editor.conflict.body" : "editor.conflict.goneBody", {
        path: props.path,
      })}
    >
      <div className="flex flex-col gap-3" data-testid="save-conflict">
        {comparable && comparing ? (
          <Suspense fallback={<p className="text-fg-muted text-sm">{t("common.loading")}</p>}>
            <Difference path={props.path} onDisk={now.content} mine={props.mine} />
          </Suspense>
        ) : null}
        <div className="flex flex-wrap justify-end gap-2">
          {comparable ? (
            <Button
              variant="ghost"
              aria-expanded={comparing}
              onClick={() => setComparing(!comparing)}
            >
              {t(comparing ? "editor.conflict.hide" : "editor.conflict.compare")}
            </Button>
          ) : null}
          <Button variant="ghost" onClick={props.onTakeOther}>
            {t(now ? "editor.conflict.theirs" : "editor.conflict.closeTab")}
          </Button>
          <Button variant="primary" onClick={props.onKeepMine}>
            {t(now ? "editor.conflict.mine" : "editor.conflict.writeAgain")}
          </Button>
        </div>
      </div>
    </Dialog>
  );
}

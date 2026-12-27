/**
 * The difference between the file as it is and a buffer nobody could save yet, in the same view a
 * session's changes have. Its own chunk: it brings the line diff, and few saves ever need it.
 */
import "@perch/ui/i18n/code";
import { Chunk } from "@codemirror/merge";
import { Text } from "@codemirror/state";
import { t } from "@perch/ui";
import { type DiffHunkView, DiffView } from "@perch/ui/diff";
import { useMemo } from "react";
import { withPlainBreaks } from "./file-text.ts";

/** Unchanged lines around a change, as in every unified diff. */
const CONTEXT = 3;
/** Past this the diff gets coarser rather than slower: a person is waiting for it. */
const LIMITS = { scanLimit: 500, timeout: 500 };

const textOf = (text: string) => Text.of(withPlainBreaks(text).split("\n"));

/** For the line diff alone: it loses a blank line that goes from, or comes to, the very top. */
const TOP = Text.of(["top", ""]);

/** The number of the line a position under TOP begins, one past the last for the end of the text. */
const lineAt = (text: Text, pos: number) =>
  pos - TOP.length > text.length ? text.lines + 1 : text.lineAt(pos - TOP.length).number;

const lines = (text: Text, from: number, to: number, mark: string) =>
  Array.from({ length: Math.max(0, to - from) }, (_, i) => mark + text.line(from + i).text);

/** What turns `before` into `after`, as the hunks of a unified diff. */
export function hunksBetween(before: string, after: string): DiffHunkView[] {
  const a = textOf(before);
  const b = textOf(after);
  // Every change as line numbers: from the first that differs to the first that does not.
  const changes = Chunk.build(TOP.append(a), TOP.append(b), LIMITS).map((chunk) => {
    const change = {
      a: lineAt(a, chunk.fromA),
      aEnd: lineAt(a, chunk.toA),
      b: lineAt(b, chunk.fromB),
      bEnd: lineAt(b, chunk.toB),
    };
    // Lines added after the last one take that one into the change with them; it is the same line.
    while (
      change.a < change.aEnd &&
      change.b < change.bEnd &&
      a.line(change.a).text === b.line(change.b).text
    ) {
      change.a += 1;
      change.b += 1;
    }
    return change;
  });
  const groups: (typeof changes)[] = [];
  for (const change of changes) {
    const last = groups.at(-1);
    const close = last && change.a - (last.at(-1)?.aEnd ?? 0) <= 2 * CONTEXT;
    if (close) last.push(change);
    else groups.push([change]);
  }
  return groups.flatMap((group, index) => {
    const [first] = group;
    const last = group.at(-1);
    if (!first || !last) return [];
    const from = Math.max(1, first.a - CONTEXT);
    const end = Math.min(a.lines + 1, last.aEnd + CONTEXT);
    const fromB = from + first.b - first.a;
    const out: string[] = [];
    let at = from;
    for (const change of group) {
      out.push(...lines(a, at, change.a, " "));
      out.push(...lines(a, change.a, change.aEnd, "-"), ...lines(b, change.b, change.bEnd, "+"));
      at = change.aEnd;
    }
    out.push(...lines(a, at, end, " "));
    const count = (mark: string) => out.filter((line) => line[0] === " " || line[0] === mark);
    const header = `@@ -${from},${count("-").length} +${fromB},${count("+").length} @@`;
    return [{ index, header, lines: out }];
  });
}

export function Difference(props: { path: string; onDisk: string; mine: string }) {
  const hunks = useMemo(() => hunksBetween(props.onDisk, props.mine), [props.onDisk, props.mine]);
  if (hunks.length === 0) {
    return <p className="text-sm">{t("editor.conflict.breaksOnly")}</p>;
  }
  const count = (mark: string) =>
    hunks.reduce((sum, hunk) => sum + hunk.lines.filter((line) => line[0] === mark).length, 0);
  return (
    <>
      <p className="pb-1 text-fg-muted text-xs">{t("editor.conflict.legend")}</p>
      <DiffView
        label={t("editor.conflict.difference")}
        className="h-[40vh] rounded border border-border"
        files={[{ path: props.path, additions: count("+"), deletions: count("-"), hunks }]}
      />
    </>
  );
}

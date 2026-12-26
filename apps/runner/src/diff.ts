/**
 * A unified diff between two texts (task 1.9): what an ACP agent reports as a `diff` content block
 * (path, oldText, newText) becomes the spec's FileDiff (a patch with additions and deletions). An
 * agent hands over whole files, a lockfile of 50,000 lines included, and this runs in the runner's
 * own process: it has to stay small whatever it is given.
 */

export type UnifiedDiff = { patch: string; additions: number; deletions: number };

type Op = { kind: " " | "+" | "-"; line: string };

function splitLines(text: string): string[] {
  if (text === "") return [];
  const lines = text.split("\n");
  if (lines.at(-1) === "") lines.pop();
  return lines;
}

/**
 * How many lines may differ before looking for what the two texts still share stops being worth it:
 * the search keeps a row per difference, so this bounds it at some 16 MB whatever the files are.
 */
const MAX_DIFFERENCES = 2_000;

/**
 * Edit script between two line arrays. The lines they begin and end with alike are set aside first,
 * which is nearly all of a large file with one change in it, and the rest is Myers' greedy search:
 * its cost grows with the number of differences and not with the size of the files. Two texts with
 * more than `MAX_DIFFERENCES` are one block out and one block in.
 */
function edits(a: string[], b: string[]): Op[] {
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head++;
  let tail = 0;
  while (
    tail < a.length - head &&
    tail < b.length - head &&
    a[a.length - 1 - tail] === b[b.length - 1 - tail]
  ) {
    tail++;
  }
  const same = (line: string): Op => ({ kind: " ", line });
  return [
    ...a.slice(0, head).map(same),
    ...changes(a.slice(head, a.length - tail), b.slice(head, b.length - tail)),
    ...a.slice(a.length - tail).map(same),
  ];
}

function changes(a: string[], b: string[]): Op[] {
  const block = (): Op[] => [
    ...a.map((line): Op => ({ kind: "-", line })),
    ...b.map((line): Op => ({ kind: "+", line })),
  ];
  if (a.length === 0 || b.length === 0) return block();
  // reached[d][k + d]: how far into `a` a path with d differences gets on diagonal k = i - j.
  const reached: Int32Array[] = [];
  let found = false;
  for (let d = 0; !found; d++) {
    if (d > MAX_DIFFERENCES) return block();
    const before = reached[d - 1];
    const row = new Int32Array(2 * d + 1);
    for (let k = -d; k <= d && !found; k += 2) {
      let i = before ? step(before, d, k).from : 0;
      if (before && !step(before, d, k).added) i++;
      let j = i - k;
      while (i < a.length && j < b.length && a[i] === b[j]) {
        i++;
        j++;
      }
      row[k + d] = i;
      found = i >= a.length && j >= b.length;
    }
    reached.push(row);
  }
  const ops: Op[] = [];
  let i = a.length;
  let j = b.length;
  for (let d = reached.length - 1; d > 0; d--) {
    const { from, added } = step(reached[d - 1] as Int32Array, d, i - j);
    const start = added ? from : from + 1;
    while (i > start) {
      ops.push({ kind: " ", line: a[--i] as string });
      j--;
    }
    if (added) ops.push({ kind: "+", line: b[--j] as string });
    else ops.push({ kind: "-", line: a[--i] as string });
  }
  while (i > 0) ops.push({ kind: " ", line: a[--i] as string });
  return ops.reverse();
}

/** The path a d-th difference on diagonal k is best made from: a line of `b` more, or one of `a` less. */
function step(before: Int32Array, d: number, k: number): { from: number; added: boolean } {
  const at = (diagonal: number) => before[diagonal + d - 1] ?? 0;
  const added = k === -d || (k !== d && at(k - 1) < at(k + 1));
  return { from: at(added ? k + 1 : k - 1), added };
}

/** A unified diff with `context` lines around each change (git's default of 3). */
export function unifiedDiff(
  path: string,
  oldText: string | null | undefined,
  newText: string,
  context = 3,
): UnifiedDiff {
  const before = splitLines(oldText ?? "");
  const after = splitLines(newText);
  const ops = edits(before, after);
  let additions = 0;
  let deletions = 0;
  for (const op of ops) {
    if (op.kind === "+") additions++;
    else if (op.kind === "-") deletions++;
  }
  const header = `--- ${oldText == null ? "/dev/null" : `a/${path}`}\n+++ b/${path}\n`;
  if (additions === 0 && deletions === 0) return { patch: "", additions, deletions };

  // Group changes into hunks separated by more than 2·context unchanged lines.
  const hunks: string[] = [];
  let index = 0;
  let oldLine = 1;
  let newLine = 1;
  while (index < ops.length) {
    // skip to the next change
    while (index < ops.length && ops[index]?.kind === " ") {
      index++;
      oldLine++;
      newLine++;
    }
    if (index >= ops.length) break;
    const start = Math.max(0, index - context);
    const leading = index - start;
    let hunkOldStart = oldLine - leading;
    let hunkNewStart = newLine - leading;
    if (hunkOldStart < 1) hunkOldStart = 1;
    if (hunkNewStart < 1) hunkNewStart = 1;
    const lines: string[] = [];
    let oldCount = 0;
    let newCount = 0;
    for (let k = start; k < index; k++) {
      lines.push(` ${ops[k]?.line ?? ""}`);
      oldCount++;
      newCount++;
    }
    // consume changes and trailing context, merging nearby changes
    let unchangedRun = 0;
    while (index < ops.length) {
      const op = ops[index] as Op;
      if (op.kind === " ") {
        unchangedRun++;
        if (unchangedRun > 2 * context) {
          // Close the hunk after `context` trailing lines: the current line is not pushed yet, so
          // the run has unchangedRun - 1 lines in the hunk; back the surplus out.
          const extra = unchangedRun - 1 - context;
          lines.splice(lines.length - extra, extra);
          oldCount -= extra;
          newCount -= extra;
          oldLine -= extra;
          newLine -= extra;
          index -= extra;
          break;
        }
        lines.push(` ${op.line}`);
        oldCount++;
        newCount++;
        oldLine++;
        newLine++;
        index++;
        continue;
      }
      unchangedRun = 0;
      lines.push(`${op.kind}${op.line}`);
      if (op.kind === "-") {
        oldCount++;
        oldLine++;
      } else {
        newCount++;
        newLine++;
      }
      index++;
    }
    // trailing context beyond the hunk end (when the file ended inside the unchanged run) is already included
    if (unchangedRun > context && unchangedRun <= 2 * context) {
      const extra = unchangedRun - context;
      lines.splice(lines.length - extra, extra);
      oldCount -= extra;
      newCount -= extra;
      oldLine -= extra;
      newLine -= extra;
      index -= extra;
    }
    hunks.push(
      `@@ -${hunkOldStart},${oldCount} +${hunkNewStart},${newCount} @@\n${lines.join("\n")}\n`,
    );
  }
  return { patch: header + hunks.join(""), additions, deletions };
}

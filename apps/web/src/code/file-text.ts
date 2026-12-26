/**
 * The file behind the editor. CodeMirror holds every line break as one "\n", so its document is not
 * what a file with Windows line endings holds, and saving the document would rewrite each of its
 * lines. This keeps the text of the file itself beside the document and carries every edit over to
 * it: a line nobody touched keeps the ending it had, in a file that mixes them too, and a new line
 * gets the ending the file mostly has.
 */
import {
  type ChangeSet,
  EditorState,
  type Extension,
  StateEffect,
  StateField,
  type TransactionSpec,
} from "@codemirror/state";

/** The text as the editor holds it. */
export function withPlainBreaks(text: string): string {
  return text.includes("\r") ? text.replace(/\r\n?/g, "\n") : text;
}

/** The text with every "\n" in it made the ending that most of the file's lines have. */
function withBreaksOf(file: string, text: string): string {
  if (!text.includes("\n")) return text;
  const count = (pattern: RegExp) => file.match(pattern)?.length ?? 0;
  const both = count(/\r\n/g);
  const lf = count(/\n/g) - both;
  const cr = count(/\r/g) - both;
  if (lf > both && lf > cr) return text;
  return text.replaceAll("\n", cr > both ? "\r" : "\r\n");
}

/** Text somebody else wrote, with the line endings of the file it is to replace. */
export function asIn(file: string, text: string): string {
  const plain = withPlainBreaks(text);
  return file.includes("\r") ? withBreaksOf(file, plain) : plain;
}

const CR = 13;
const LF = 10;

/** The file's text after an edit of the document, which reads `doc` once the edit is made. */
function carried(file: string, changes: ChangeSet, doc: string): string {
  if (!file.includes("\r")) return doc;
  let out = "";
  // The same place in both: `at` in the file, `seen` in the document, where "\r\n" is one.
  let at = 0;
  let seen = 0;
  const goTo = (place: number) => {
    for (; seen < place; seen += 1) {
      at += file.charCodeAt(at) === CR && file.charCodeAt(at + 1) === LF ? 2 : 1;
    }
  };
  changes.iterChanges((from, to, _fromNow, _toNow, inserted) => {
    const kept = at;
    goTo(from);
    out += file.slice(kept, at) + withBreaksOf(file, inserted.toString());
    goTo(to);
  });
  out += file.slice(at);
  // A lone "\r" left beside a "\n" would read as one line break where the document has two.
  return withPlainBreaks(out) === doc ? out : withBreaksOf(file, doc);
}

/** The document becomes this file, by somebody else's hand: another reading of it, a save. */
export const setFileText = StateEffect.define<string>();

/** The text of the file the document stands for, edits included. */
export const fileText = StateField.define<string>({
  create: (state) => state.doc.toString(),
  update(file, tr) {
    for (const effect of tr.effects) if (effect.is(setFileText)) return effect.value;
    return tr.docChanged ? carried(file, tr.changes, tr.newDoc.toString()) : file;
  },
});

/** An editor's state for a file, which it holds as it was read. */
export function stateOf(file: string, extensions: Extension = []): EditorState {
  return EditorState.create({ doc: file, extensions: [fileText.init(() => file), extensions] });
}

/** The one stretch that differs, so a file read again keeps the cursor and the scroll in place. */
export function changed(
  before: string,
  after: string,
): { from: number; to: number; insert: string } {
  const shorter = Math.min(before.length, after.length);
  let from = 0;
  while (from < shorter && before[from] === after[from]) from += 1;
  let tail = 0;
  while (
    tail < shorter - from &&
    before[before.length - 1 - tail] === after[after.length - 1 - tail]
  ) {
    tail += 1;
  }
  return { from, to: before.length - tail, insert: after.slice(from, after.length - tail) };
}

/** What shows `file` in an editor that holds something else, or null when it holds just that. */
export function toShow(state: EditorState, file: string): TransactionSpec | null {
  if (state.field(fileText) === file) return null;
  return {
    changes: changed(state.doc.toString(), withPlainBreaks(file)),
    effects: setFileText.of(file),
  };
}

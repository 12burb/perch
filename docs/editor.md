# The editor (Code mode)

Task 1.6 (spec §5.1, §4): open a project from Code mode and its files are yours to browse, edit,
and save from the browser or the desktop app, on any runner the project lives on.

## What is there

- **File tree** (sidebar, Code mode, with a project open): directories load when expanded, the
  visible rows are virtualized, and the whole tree is an ARIA tree you can drive with the keyboard
  (arrows, Home/End, Enter). "All projects" goes back to the list. A search box above the tree runs
  `fs.search` on the runner (literal, smart case, ripgrep when the runner has it) and lists matches
  that open the file at that line.
- **Editor group** (main): tabs with a dirty marker, breadcrumbs of the open file's path, and the
  editor. Tabs move with ←/→, Home/End; Delete or ⌘W closes the focused tab; the breadcrumb bar's
  Close button closes the active one (the pointer-only × on each tab is not in the accessibility
  tree, since a tablist may own nothing but tabs).
- **CodeMirror 6** with the language picked from the filename (~40 languages, loaded on demand),
  line numbers, folding, bracket matching, multiple selections and rectangular selection,
  search/replace (⌘F / ⌘⌥F), history. ⌘S or the Save button writes the file back through the api
  (`PUT …/fs/write`). Typing on while a save is on its way is kept: the save marks what it sent as
  saved, and the tab stays dirty with the rest.
- A file over 2 MiB opens **read-only** with a notice and shows its first 2 MiB. The focus reaches it
  like any other, so ⌘F and the keys that move about work in it, and nothing can be typed or saved.
- **Markdown** opens in preview (rendered from the @lezer/markdown tree straight into React: no HTML
  pass-through, so a README cannot script the app; CommonMark plus GFM tables, strikethrough, task
  lists) with a Source / Preview toggle. Opened at a line, from a search or a stack trace, it shows its
  source. Its links stay in the project or go outside in a tab of their own:

  | A link to | Does |
  |---|---|
  | `./CONTRIBUTING.md`, `docs/a.md`, `/README.md`, `src/app.ts#L42` | opens that file in the editor, from the directory of the file that names it, or from the project's root with a leading `/`; ⌘-click opens it in another browser tab |
  | `#set-it-up` | goes to that heading of the page |
  | `https://…`, `//host/…`, `mailto:…` | leaves Perch, in a browser tab of its own |
  | a path out of the project, a directory, any other scheme | nothing: it shows as words |

  Links by label (`[docs][1]`), entities (`&amp;`) and pictures that are files of the project work as
  well. Raw HTML shows as text, and so do the pictures and links in it.
- **Images** (png, jpg, gif, webp, bmp, ico, avif, svg) preview; other binary files say so.
- Closing a tab with unsaved changes asks first. Tabs live in memory for the session; the files
  live on the runner.

## A file is saved as it was opened

Opening a file is no change to it. Its line endings stay: a line nobody touched keeps the one it had,
also in a file that mixes them, and a new line gets the one most of the file has. So do a UTF-8
byte-order mark, which the editor does not show, and a missing or present newline at the end.

## When something else writes the file

An open tab without unsaved changes follows the file: after an agent's round, somebody else's save, a
restore or a rejected hunk, and when you come back to the project from another page. One with unsaved
changes is left alone.

A save names the version of the file it was made from. When the file has changed since, by an agent,
another person, or a command in the terminal that told nobody, **nothing is written** and Perch asks:
keep yours, take the other one, or see the difference first. Closing the question decides nothing; the
tab keeps your changes and the next save asks again. Taking the other one can be undone with ⌘Z. A
file that is gone can be written again, or its tab closed.

## The api behind it

`/api/workspaces/{ws}/projects/{project}/fs/*` forwards to the project's runner as the §7.6 fs
methods with the member as `user_id` (ADR-0071):

| Route | Runner method | Policy action |
|---|---|---|
| `GET …/fs/list?path=` | `fs.list` | `projects.read` |
| `GET …/fs/read?path=` | `fs.read` | `projects.read` |
| `GET …/fs/stat?path=` | `fs.stat` | `projects.read` |
| `PUT …/fs/write` `{path, content, encoding?, if_match?}` | `fs.write` (emits `project.updated` with `files`) | `projects.update` |
| `GET …/fs/search?q=&glob=&limit=&regex=&ignore_case=` | `fs.search` | `projects.read` |

Paths are validated at the api (relative, no `..`, no drive letters → 422) and again on the
runner; a runner policy refusal (writing under `.git/`) is a 451 `policy_violation`; a project still
setting up is a 409; a runner that is offline is a 409 too.

`fs/read` answers with the file's `version`, a hash of its bytes, and `fs/write` with the version it
made. Send the one you read as `if_match` and the write happens only while the file is still that one;
otherwise nothing is written and the answer is a 409 whose `details.reason` is `file_changed`. `null`
is for a file that is not to be there yet. Without `if_match` the write replaces what is there. A file
that was read only in part has no version, and neither has one from a runner older than this.

## From code

```ts
import { EditorGroup } from "@perch/ui"; // tabs + breadcrumbs + the tabpanel; the editor is the child
```

`apps/web/src/code/` holds the rest: `code-editor.tsx` (CodeMirror), `file-text.ts` (the file's own
text behind it, line endings and all), `markdown.tsx` (the renderer), `file-tree.tsx`,
`editor-store.ts` (open files per project, zustand), `editor-pane.tsx`, `disk-refresh.ts` (the tabs
follow the disk), `conflict-dialog.tsx` (a save that was refused) and `discard.tsx` (the question
before a write that would take unsaved typing with it).

## ⌘K inline edit (task 1.14)

Select something in the editor and press ⌘K (Ctrl+K): a bar above the editor asks what to change.
The agent answers with the replacement, which lands in the buffer with the replaced lines struck
through above it and the new lines highlighted — the diff in place of spec §4.

- **Accept** keeps the proposal in the buffer. Nothing is written until ⌘S, like any other edit.
- **Reject** puts the original text back, and so does anything that takes the proposal off the
  screen without an answer: Esc, switching tabs, closing the tab, toggling the markdown preview, or
  pressing ⌘K again on another selection. Only one proposal stands at a time, and it never outlives
  the view it was made in — the buffer already holds the agent's text, so leaving it there with no
  way to review it would be the one thing worse than dropping it.
- The agent is asked for the replacement and nothing else, and is told not to edit files; a
  permission it asks for mid-round is refused, since nobody is watching (ADR-0080).
- ⌘K with no selection is still the command palette. The editor claims the keydown only when it
  has a selection, and the palette stands down for that one event.

`POST /api/workspaces/{ws}/projects/{p}/inline-edit` `{path, selection, instruction, language?}`
answers `{replacement, session_id}`. The round runs on a hidden session of kind `inline`, one per
person and project, reused across edits and kept out of the Sessions list; its events stay on
`session:<id>` because its turns carry the selection.

The session pane (task 1.12) opens in the panel beside the editor from the sidebar's Sessions
section; see [`sessions.md`](sessions.md).

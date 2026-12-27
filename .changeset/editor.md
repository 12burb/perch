---
"@perch/api": minor
"@perch/web": minor
"@perch/runner": minor
"@perch/cli": patch
"@perch/desktop": patch
"@perch/events": minor
"@perch/ui": patch
"@perch/api-client": minor
---

**The editor no longer writes over somebody else's work.** When an agent, a colleague or a command in
the terminal has changed a file since you opened it, Save writes nothing and asks: keep yours, take the
other one, or see the difference first. Files left open in Code mode are read again when you come back
to the project. Rejecting a hunk, applying a code block, writing an element edit to source and
switching branches ask before they throw away something you typed and have not saved, and saving a
drafted `AGENTS.md` asks before it replaces the one the project has.

**A file is saved as it was opened.** One with Windows line endings is no longer marked changed when
you open it, nor rewritten line by line when you save it or apply a code block to it, and a byte-order
mark stays. A large file in any language opens as text, and you can reach and search a read-only one
with the keyboard.

**Markdown previews look like a page**, with headings, lists, tables and links you can see. A link to
another file of the project opens it in the editor in place of loading a page that is not there; links by
label, links to a heading, pictures of the project and characters such as `&amp;` work.

Also:

- **Open** in a session's changes, a path in the terminal and a hit in the Codebase tab show the file
  when the Preview is open, and on a phone.
- The Git panel no longer commits every changed file when the one you ticked has no changes any more, or
  after **Select none**.
- What you write about one pull request is not in the box of the next one.
- What you ticked, wrote or were saving in one project stays there when the browser jumps to another.
- **Upload files** takes a whole folder, also a large one. An upload that is refused says which file, and one with a
  `.git` in it is refused before anything is written.

For scripts: `fs/read` answers with a `version`, and `fs/write` takes it as `if_match` and answers `409`
when the file has changed. `agents-draft` with `save` answers `409` when there is an `AGENTS.md`, unless
it says `"replace": true`. Take the runner image with the api's: with an older runner files are saved
without the check, as before.

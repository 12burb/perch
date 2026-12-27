---
"@perch/api": minor
"@perch/web": minor
"@perch/runner": minor
"@perch/cli": minor
"@perch/events": minor
"@perch/ui": patch
"@perch/api-client": minor
---

A very large search result, folder or diff no longer takes a runner offline for everybody on it. The file
tree, the Git panel and a session's Changes show as much as fits and say when something is left out, and a
search shows the part of a long line around the match. A search with a pattern that cannot be read is an
error rather than "no matches".

After a runner reconnects, a late answer is never given to somebody else's call, and the dev servers that
were running are listed again.

A terminal says "Shell ended" only when it has. After a dropped connection, yours or the runner's,
Reconnect brings the same shell back with what is running in it. Two tabs can share one terminal.

`.perch/project.json` takes effect when it changes: saved in the editor, uploaded, pulled, or written by an
agent or a command. When it cannot be applied, the project's page says why. If a change lets more tools run
without asking, or turns the test loop on, and nobody made it in Perch, that part waits until somebody
presses "Read it again" or saves the file. The `postCreateCommand` of an uploaded project now runs.

In a repository cloned with a token or the deploy key, members can change a file's mode, so setup commands
with `chmod` work. A project cloned earlier keeps its old file owner until it is cloned again.

Deleting a project ends its dev server, its terminals and its agents.

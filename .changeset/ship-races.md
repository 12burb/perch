---
"@perch/api": minor
"@perch/web": minor
"@perch/runner": minor
"@perch/cli": patch
"@perch/events": minor
"@perch/ui": patch
"@perch/api-client": minor
---

An agent bot now works in a directory and on a branch of its own. What you have half done in the project
is never in its pull request, two asks at once do not get in each other's way, and one more turn in the
same session updates the pull request it opened. `pullRequest: false` leaves the work on that branch, and
the card says how to bring it in. A bot takes the project your message names, else the first one in its list;
**a bot that lists no `projects` no longer takes one**, so name them in its spec.

**A race lands what its engines wrote.** Perch commits what each engine left before comparing them, so the
card shows real numbers, the winner's work arrives, and a loser's stays on its branch. Only an engine that
has finished can be picked, the card says why one failed, and **Call off** ends a race nobody should win. A
race that was going on when Perch restarted is seen through.

**Ask the agent to address it** ends with the push: the changes are committed under your name and pushed to the
pull request, and the panel says so, or says why not. A pull request from a fork is refused. An agent you
stop pushes nothing, and is not sent back to work by the project's tests either.

A commit of ticked files holds those files and nothing else that happened to be staged. **Preflight** now
also stands in front of Open PR, agent bots and review answers, so a project set to `block` blocks them too.
Open PR on a branch that already has a pull request updates that one. A project cloned with the workspace's
deploy key can be pushed; the key needs write access where the repository is.

Pull the runner image together with the api's, and update `perch` on connected machines: an older runner
cannot commit a session's own directory, and says so.

On Windows, comparing a branch with another counts what was changed. Git for Windows writes files with
other line endings than it keeps, and every line of every file used to count, in a race's numbers and in
the size a bot's change may have.

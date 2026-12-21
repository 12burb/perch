---
"@perch/api": patch
"@perch/runner": patch
"@perch/events": patch
---

A session that works in its own worktree (a board item, a race entrant, a background run) is
checkpointed, diffed, reviewed and restored there. All four used to act on the project's own
checkout: its diff showed somebody else's changes, and Restore put the checkout's files back in
time. A fork of such a session keeps its worktree, and when the worktree has already gone back the
diff is the branch's.

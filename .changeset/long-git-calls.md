---
"@perch/api": patch
---

Commits, pushes, merge queue landings, new worktrees and checkpoints are given the time they take on
a hosted or connected runner. Each was given up on after 30 seconds, so a commit with slow hooks or a
large push was reported as failed while the runner went on and finished it.

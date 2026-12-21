---
"@perch/api": patch
"@perch/runner": patch
"@perch/events": patch
---

The merge queue takes only branch names (ADR-0164): `git.merge` validates `branch` and `into` in
its schema and again where the runner builds `git rebase` and `git merge`, so a value such as
`--exec=…` can never reach git as an option, and the queue's REST route answers a 422 for a branch
or base that is not a branch name instead of failing the entry later. A project directory on a
detached HEAD is now reported as having no branch to land on.

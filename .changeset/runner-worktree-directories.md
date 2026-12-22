---
"@perch/runner": patch
---

Deleting a project deletes its agents' worktrees too, instead of leaving copies of its code on the
runner, and two branches whose names flatten to one directory (`feat/x` and `feat-x`) no longer
share a checkout.

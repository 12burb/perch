---
"@perch/api": patch
---

A protected branch is protected however it is pushed. A push that named no branch was checked as if
it were for the default branch while the runner pushed the one checked out, and opening a pull
request pushed without checking at all.

---
"@perch/api": patch
---

A backup of the project volumes is kept when files change while it runs. `tar` says so with exit code
1, which was taken for a failure, so an instance with an agent or a build at work got a backup whose
manifest had no projects in it.

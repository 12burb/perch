---
"@perch/cli": patch
---

A `perch restore` that fails on a damaged backup leaves a fresh data directory fresh, rather than
with a half-loaded database that `perch dev` would open and a second restore would refuse to
replace.

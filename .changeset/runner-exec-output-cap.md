---
"@perch/runner": patch
---

A command that never stops printing no longer fills the runner's memory: output past the limit is
read and dropped as it arrives rather than kept until the command ends.

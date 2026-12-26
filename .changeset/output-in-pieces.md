---
"@perch/runner": patch
"@perch/cli": patch
---

A command that writes without end no longer makes the runner's memory grow or hold up everything else it
is doing, on Linux.

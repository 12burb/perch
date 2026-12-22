---
"@perch/api": patch
---

Hosted runners are named after the end of their id. Two workspaces whose runners were created within
about a minute used to get the same container name, so Docker refused the second one and that
workspace had no runner.

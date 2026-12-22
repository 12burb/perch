---
"@perch/runner": patch
---

Two OpenCode sessions opened at the same moment share one `opencode serve`, rather than leaving a
second one running after the runner stops.

---
"@perch/runner": patch
---

A devcontainer `postCreateCommand` that never finishes (a dev server, a prompt) is stopped at its
ten-minute budget with everything it started, and the setup says so, instead of leaving the project
on "setting up" for as long as the command lives. On Windows it runs in `cmd`, as other project
commands do, rather than needing `sh`.

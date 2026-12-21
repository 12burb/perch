---
"@perch/api": patch
---

A NUL byte or half an emoji in what a tool, a check or a person wrote is kept as U+FFFD. Postgres
refuses both, so an agent that read a binary file ended its round with an error, and the same output
from a project's checks lost a merge queue or race result.

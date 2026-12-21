---
"@perch/api": patch
---

A streamed `/v1/chat/completions` whose client hangs up before the end is still written to the
usage ledger. Closing the connection early left no row, so a key could spend past its budget
without it ever showing.

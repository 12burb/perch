---
"@perch/api": patch
---

A session with a very long transcript (more than about 16,000 events) can be forked. The copy went
over the number of values one statement may carry, which answered a 500 and left an empty fork.

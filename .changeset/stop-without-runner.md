---
"@perch/api": patch
---

Stop works when a session's runner has gone. A session waiting on a permission when its runner's
connection dropped could be neither answered nor stopped until the api restarted; Stop now ends the
round, and a call to a runner whose connection has closed fails at once rather than after 30 seconds.

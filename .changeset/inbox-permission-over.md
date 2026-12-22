---
"@perch/api": patch
---

A session's permission request leaves the inbox when its round is stopped or fails, and one that was
snoozed is resolved when it is answered in the session, so it no longer wakes up for something that
is over.

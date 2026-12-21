---
"@perch/api": patch
"@perch/bots": patch
---

A connection grant's `channels` is honoured. It was accepted, stored and shown back, but a bot
granted a connection for one channel could use it in every channel it was in.

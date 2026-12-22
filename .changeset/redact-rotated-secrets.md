---
"@perch/api": patch
---

A project secret that was changed while a session was open stays out of its transcript. When the
session's runner restarted, the agent got the new value and the transcript was still cleaned of the
old one only.

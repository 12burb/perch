---
"@perch/api": patch
---

An orchestrator hears the bots it tagged, and hears them out. `wait_for_replies` counted only
messages that appeared after the wait began, so a bot that started answering while the orchestrator's
model was still deciding to wait was missed and the wait ran its full minute; and a reply still being
streamed was taken as finished, so `wait_for_replies` and `fan_out` could hand back half a sentence.

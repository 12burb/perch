---
"@perch/api": patch
---

An inbound webhook delivery whose card could not be written is posted when the provider sends it
again. The delivery was remembered before its card was, so after a failure in between the retry was
answered "duplicate" and the card never appeared.

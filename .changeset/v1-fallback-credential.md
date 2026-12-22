---
"@perch/api": patch
---

A `/v1` request is no longer refused because one of its model's fallbacks runs on a credential the
key may not use, such as a colleague's personal key. That fallback is skipped, and the model asked
for, and the rest of the chain, answer as usual.

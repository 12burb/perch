---
"@perch/api": patch
---

An inbound webhook is answered as soon as its card is posted. The provider used to wait for every
bot the delivery woke to finish its whole run, and one that gives up after ten seconds, as GitHub
does, marked the delivery as failed.

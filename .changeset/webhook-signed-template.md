---
"@perch/connect": patch
---

A webhook whose body contains the text `{id}` or `{timestamp}` (a commit message, an issue that
quotes a template) is verified against the bytes the provider actually signed. The signed template
is filled in one pass, so those words in the body are no longer replaced with the delivery's id
and time, which made a genuine delivery fail its signature check.

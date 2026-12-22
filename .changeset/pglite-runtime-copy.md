---
"@perch/cli": patch
---

Laptop mode recovers from a damaged copy of its database extensions in the temporary directory,
instead of failing every start until somebody deletes it, and a new release never picks up an older
one's copy.

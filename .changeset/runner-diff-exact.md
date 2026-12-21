---
"@perch/runner": patch
---

Rejecting a hunk in the diff review works again when the patch ends in a blank line or touches a
line near a URL with a password in it, and undoing a turn that turned a directory into a file (or
the reverse) no longer fails halfway.

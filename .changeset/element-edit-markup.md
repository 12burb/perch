---
"@perch/inspector": patch
"@perch/api": patch
---

Editing an element's text or classes from the preview refuses what would stop the file compiling: a
lone `>` or `}` in the text, and the quote a class list is written in.

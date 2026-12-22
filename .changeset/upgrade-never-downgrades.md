---
"@perch/cli": patch
---

`perch upgrade` no longer replaces a pre-release with the older full release: it says the version
here is newer, and `--force` still installs the other.

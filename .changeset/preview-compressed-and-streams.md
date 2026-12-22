---
"@perch/preview": patch
"@perch/api": patch
"@perch/runner": patch
---

Previews of dev servers that compress their answers load again: the proxy passed on the gzip header
of a body that was already unpacked, and the browser refused the page. Event streams and long
downloads are no longer cut after 30 seconds, and closing a previewed page closes its streams on a
laptop runner too.

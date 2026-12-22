---
"@perch/runner": patch
---

Previews of a dev server on your own machine work when it compresses its answers (Next.js does by
default): the tunnel unpacked the body and still said it was gzip. A closed tab's event stream is
let go of on the runner instead of being read for as long as the dev server runs.

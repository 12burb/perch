---
"@perch/cli": minor
"@perch/api": patch
"@perch/web": patch
---

Perch in one container: `docker run -p 127.0.0.1:7372:7372 -v perch-data:/data ghcr.io/12burb/perch`
is the whole of laptop mode with the agent CLIs in it (docs/docker.md). A data directory is now
refused to a second Perch even when the first runs in another container, a stop during the very first
start no longer leaves half a database, and "in use" is one line instead of a stack trace. Hermes in
the images comes with the fixed versions of PyJWT, certifi and Pillow, Node in the runner image is
root's, and better-auth is 1.7.32. On a laptop with a `--public-url`, agents now reach their
connections through Perch's own port.

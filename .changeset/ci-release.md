---
"@perch/cli": minor
"@perch/desktop": patch
"@perch/bots": patch
---

**The installers and `perch upgrade` no longer risk the Perch you have.** They download beside it, check
it, run the new one once, and only then put it in its place, in one step. A full disk, a lost connection or
Ctrl-C leaves the old one working. A download that stalls or meets a busy server is tried again and gives up
in the end, instead of waiting for ever.

They also say when the binary does not run on your machine instead of saying "installed": the Linux one needs
glibc (not Alpine) and, on x64, a processor with AVX2. The container image needs neither. On an Apple silicon
Mac you get the right binary from a Rosetta terminal too.

If you have cosign installed, a release whose signature is missing or cannot be downloaded is refused now.
For v0.2.0 and older, which were not signed, set `PERCH_ALLOW_UNSIGNED=1`. On Windows the installer leaves
the `%VARIABLES%` in your PATH as they are.

A release now becomes visible only when all of it exists: `latest` on the container images no longer moves
before the binaries and signatures are there. One signed `SHA256SUMS` covers every file, the desktop apps
included; the separate `SHA256SUMS-desktop-*` files are gone. Every binary and image is run and scanned for
known vulnerabilities before it is published. New on the release page: a Python client for Perch's API, as a
wheel.

The `perch-caddy` image has Caddy 2.11.9 with the current security fixes. The `perch-dev` npm package, which is
not on npm yet, works.

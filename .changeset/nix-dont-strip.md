---
"@perch/cli": patch
---

`nix run github:12burb/perch` starts Perch rather than a bare Bun: nix stripped the downloaded
binary, which cuts Perch off the runtime it is appended to. The AUR package's recipe is told not to
strip either, and the package manifests name the license the repository is under, AGPL-3.0-only.

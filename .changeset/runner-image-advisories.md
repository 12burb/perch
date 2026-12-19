---
"@perch/runner": patch
---

The runner image moves to Node 24.24.0, whose npm (11.21.3) bundles fixed brace-expansion, undici,
ip-address and tar, so the seven accepted findings that ran out on 2026-10-17 are gone rather than
re-dated. The api image's build stage takes the same Node. The Claude Agent ACP bridge moves from
0.78.0 to 0.90.0, the first release whose pinned zod (4.6.7) clears GHSA-mrhx-c7xc-m3w5; the image
and the ACP table's npx pin move together. node-tar 7.5.22 inside that npm has 22 high advisories
fixed only in node-tar 8, which no published npm bundles yet; they are accepted in
`.trivyignore.yaml`, scoped to npm's own tree, until 2027-01-31 (`docs/security.md`).

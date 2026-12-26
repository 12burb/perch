---
"@perch/api": minor
"@perch/cli": minor
"@perch/desktop": minor
"@perch/web": minor
"@perch/preview": minor
"@perch/ui": patch
"@perch/api-client": minor
---

Previews no longer run on Perch's own address. Without a preview domain they now have a port of their
own, so that a page you preview is kept apart from your Perch: 7373 for `perch dev` and the container,
8443 for docker compose, 47161 in the desktop app. Old links and share links send you on to it.

**What to do when you upgrade.** With `docker run`, publish the second port as well:
`-p 127.0.0.1:7373:7373`. With docker compose, take the new `docker-compose.yml` and `Caddyfile`
(`perch init --force`) and open port 8443, or set `PERCH_PREVIEW_URL` yourself; until then a team
instance without a preview domain shows no previews and says why. `perch dev` and the desktop app need
nothing. If a tunnel or proxy leads to your Perch, give previews a hostname of their own in
`PERCH_PREVIEW_URL` (docs/previews.md).

Also: the Preview tab says when your browser cannot reach previews, and which port or name to look at. A
preview on a hostname of its own stays open for as long as its tab does. A share link stops working when
the person who made it leaves the workspace. Whatever is still open through a preview is closed when what
let it in ends: a sign-out, a revoked api token, a link that expires or is revoked, a member who is
removed.

In laptop mode a page on port 5173 is no longer taken for Perch's own. Only `bun run dev` trusts it, for
Perch's own web dev server.

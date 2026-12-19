---
"@perch/api": patch
"@perch/runner": patch
"@perch/web": patch
"@perch/ui": patch
"@perch/bots": patch
"@perch/connect": patch
"@perch/db": patch
"@perch/events": patch
"@perch/gateway": patch
"@perch/policy": patch
"@perch/preview": patch
---

Dependencies with critical and high advisories are moved to their first fixed versions, so the daily
security scan can go green again: better-auth and its passkey plugin 1.7.7, the MCP TypeScript SDK
1.32.0, zod 4.6.6, Vite 8.3.7 and simple-git 4.3.0, with root `overrides` holding proxy-addr,
body-parser, undici, @grpc/grpc-js, seroval, cross-spawn, shell-quote, launch-editor and
source-map-js at fixed versions until the packages that pull them in ask for them. simple-git 4
refuses any `GIT_*` variable handed to `.env()` that is not named in `allowEnvironment`, so the
runner now names the ones it passes on purpose (the prompt switch and a commit's author and
committer) and still never the ones that run a program; `VISUAL` joins the editor variables git
never inherits on a runner.

# @perch/preview

## 0.1.1

### Patch Changes

- 8606497: Previews of dev servers that compress their answers load again: the proxy passed on the gzip header
  of a body that was already unpacked, and the browser refused the page. Event streams and long
  downloads are no longer cut after 30 seconds, and closing a previewed page closes its streams on a
  laptop runner too.
- 037ce1b: Dependencies with critical and high advisories are moved to their first fixed versions, so the daily
  security scan can go green again: better-auth and its passkey plugin 1.7.7, the MCP TypeScript SDK
  1.32.0, zod 4.6.6, Vite 8.3.7 and simple-git 4.3.0, with root `overrides` holding proxy-addr,
  body-parser, undici, @grpc/grpc-js, seroval, cross-spawn, shell-quote, launch-editor and
  source-map-js at fixed versions until the packages that pull them in ask for them. simple-git 4
  refuses any `GIT_*` variable handed to `.env()` that is not named in `allowEnvironment`, so the
  runner now names the ones it passes on purpose (the prompt switch and a commit's author and
  committer) and still never the ones that run a program; `VISUAL` joins the editor variables git
  never inherits on a runner.

## 0.1.0

### Minor Changes

- a451282: The inspector. Press **Inspect** (or ⌘⇧C) in the Preview tab and click something in the page: Perch
  tells you what it is, shows the Elements tree, and — with the `@perch/inspector` dev plugin in the
  project — says which file and line it was written at. **Use as context** turns that into a chip on
  the session composer, so "make this primary" edits the file you pointed at.
  
  The console and failed-requests strip collects what the page logged and every request that came back
  not-ok, each with **Send to agent**. **Screenshot** asks the runner's own headless browser for a
  picture, which is either attached to the next turn or posted straight into a channel.
  
  The client is injected by the preview proxy only for a member's own preview pane, signed with a
  nonce per response, and never for a share link.
- fe9fbdd: Watch a project run. Every port a project's runner is serving now appears in Code mode's Previews
  sidebar and opens in a Preview tab beside the editor (⌘⇧P): an address bar, back and forward,
  reload, viewport presets with rotate, and a link out to a real tab. HMR passes straight through, so
  a Vite app hot-reloads inside the tab with no configuration when the instance has a preview domain.
  Share mints an expiring, revocable link that opens the preview for someone with no Perch account,
  and shows the dev server's own page — never an injected inspector.

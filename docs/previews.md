# Previews: watching it run

A dev server on a runner is not much use if nobody can see it. A **preview** is Perch standing in
front of one: your browser talks to Perch, Perch talks to the port, and what comes back is the dev
server's own bytes (spec §5.6; task 1.18, ADR-0084).

## Where it lives

Code mode → **Previews** in the sidebar lists every port the open project's runner is serving.
Clicking one puts the Preview in main, where the editor usually is; **⌘⇧P** toggles it.

The tab gives an iframe the chrome it does not have: an address bar for the path, back and forward
over the addresses you visited, reload, viewport presets (phone, tablet, desktop, and rotate) so you
can see the phone layout without a phone, a link out to a real tab, and **Share**.

A port the project's own config names — `preview.port` in `.perch/project.json` — is marked with a
star and opens on `preview.path`. Nothing running yet? The tab shows the project's own
`preview.command` and a **Start** button that runs it on the runner; **Stop** is in the toolbar once
it is up. If it does not come up, the tail of its output is right there. See
[templates.md](templates.md) for what Start does and the routes behind it. The terminal is still one
**⌘J** away if you would rather run it yourself.

## Two shapes of URL

| Mode | URL | When |
|---|---|---|
| **Wildcard** | `https://<port>--<workspace>.<PERCH_PREVIEW_DOMAIN>` | `PERCH_PREVIEW_DOMAIN` is set and the workspace's slug fits in a hostname |
| **Path** | `<PERCH_PREVIEW_URL>/p/<workspace>/<port>/` | otherwise |

A preview never runs on Perch's own origin (ADR-0197). A page under preview is somebody's program
running in your browser, and on Perch's origin it could do whatever you can. So path mode has a port
of its own, and an origin includes its port.

Wildcard mode gives each port an origin of its own, which is what a dev server expects: its cookies,
its storage, its service worker, and — because the browser's own address is the preview's — its
**HMR socket works with no configuration at all**. Path mode needs no DNS, which is why it is the
default; the trades are that all path previews share one origin with each other, and that a dev
server has to be told its prefix ([below](#hot-reload-in-path-mode)).

### Path mode's address

Perch listens on a second port, 7373, that serves previews and nothing else: no web app, no `/api`.
Browsers have to reach it as well as Perch itself.

| How Perch runs | Where previews are | What to do |
|---|---|---|
| `perch dev`, `perch demo` | the public URL's host, port 7373 | nothing. When 7373 is taken they go to a free port, and the log says so |
| the desktop app | `localhost:47161`, the app's port plus one | nothing |
| [one container](docker.md) | the public URL's host, port 7373 | publish it: `-p 127.0.0.1:7373:7373` |
| [docker compose](deploy.md) | the public URL's host, port 8443 | let 8443 through the firewall. Caddy serves it with the same certificate |

Two settings change that:

- `PERCH_PREVIEW_PORT` is the port Perch listens on for them (`--preview-port`). One you name has to be
  free, and so has the default one behind a `PERCH_PREVIEW_URL`: Perch does not start otherwise, and
  `perch doctor` says so beforehand.
- `PERCH_PREVIEW_URL` is the address browsers find that port at (`--preview-url`): a scheme, a host and
  a port. It must differ from `PERCH_PUBLIC_URL` in its host or its port, and Perch does not start when
  it does not. A team instance with neither this nor `PERCH_PREVIEW_DOMAIN` serves no previews, and the
  Preview tab says which setting is missing.

**Behind a tunnel, or a proxy that has only port 443**, give previews a hostname of their own:
`PERCH_PREVIEW_URL=https://perch-previews.example.com`, led to port 7373. With the compose file's
`tunnel` profile that is a second public hostname for `http://api:7373`. A name under Perch's own
domain works everywhere; a domain of their own keeps them further from Perch
([security.md](security.md#previews-what-is-kept-apart)), but some browsers refuse cookies to a frame
from another site, and the Preview tab is one. A proxy of your own
has to pass the `Host` header on with its port (nginx: `proxy_set_header Host $http_host;`), and must
never lead a path of Perch's own address to 7373: Perch refuses what arrives that way.

**When your browser cannot reach that address**, the Preview tab says so and what to look at, instead of
showing an empty frame. On Perch's own host that is the port, and the usual reason is a container started
without its second port published, or a proxy that serves https for Perch and does not know of the second
port. On another host it is the name: it has to be in DNS and, over https, have a certificate, and for a
preview domain both are wildcards.

Links from before this, on Perch's own address, still work: opening one sends you on to where the
preview is now.

### Hot reload in path mode

A page in path mode lives under `/p/<workspace>/<port>/`, and a dev server that writes addresses like
`/src/main.js` has to know that. Perch takes the prefix off again before the dev server sees the
request, so for Vite, whose own `base` expects it to be there, a few lines put it back:

```js
// vite.config.js
const base = "/p/<workspace id>/5173/"; // from the Preview tab's "Open in a new tab"
const prefixed = (request) => {
  if (!request.url.startsWith(base)) request.url = base + request.url.slice(1);
};
export default {
  base,
  server: { port: 5173, strictPort: true },
  plugins: [
    {
      name: "perch-path-preview",
      configureServer(server) {
        server.middlewares.use((request, _response, next) => {
          prefixed(request);
          next();
        });
        server.httpServer.prependListener("upgrade", prefixed);
      },
    },
  ],
};
```

`e2e/preview-origin.e2e.ts` runs exactly this. With a preview domain none of it is needed, and on your
own machine a preview domain costs nothing in Chrome, Edge and Firefox, which find every `.localhost`
name by themselves: `perch dev --public-url http://perch.localhost:3000 --preview-domain perch.localhost`.

### A preview domain

Set `PERCH_PREVIEW_DOMAIN` to a name **under Perch's own domain** — `perch.example.com` and
`*.perch.example.com`, or a `preview.example.com` beside an `app.example.com`. Then the preview is
same-site with Perch, which is what keeps you signed in inside the frame. `perch init` writes the
Caddyfile with the wildcard block and the DNS challenge when you give it a preview domain.

## Who gets in

A preview is gated (spec §5.6). A member of the workspace is let in; anyone else is not. On a host of
its own Perch's session cookie does not reach a preview, so the Preview tab hands the frame a
**ticket** — a short-lived token, good for one member, one workspace and one port, that becomes a
cookie for that preview, expires within the quarter hour, and ends with the session or api token it was
made for. The tab hands over a newer one for as long as it is open, so a preview you are watching goes on
and one whose tab you closed does not. A preview in a browser tab of its own is let in for the quarter
hour, and longer while the Preview tab is open if both are under one domain. On another port of Perch's
own host the session cookie does arrive, because cookies do not know about ports. There it lets a member
see a preview and does nothing else.

What is open through a preview ends with what let it in. Sockets and event streams close when somebody
signs out, when the api token they came with is revoked or runs out, and when a share link expires or is
revoked. When somebody is removed from the workspace theirs close, and so do those opened through a link
they made.

A dev server's own answers stay with its preview: a cookie by a name Perch uses is dropped, a cookie
is kept to the host it came from, and nothing it sends can clear the site's cookies or put a service
worker over other previews. What a page's own script can still do is in
[security.md](security.md#previews-what-is-kept-apart).

The proxy reaches only a port a workspace's own runner reported listening, and never 22, 5432, 6379
and their neighbours: a preview is a dev server, not a tunnel to the database.

## Share links

**Share** mints a link anyone can open, for one port, until it expires — an hour, a day, thirty days
at most. The link is shown once, because Perch keeps only a hash of it. **Revoke** ends it
immediately. Either way it ends for everyone holding it, and for whatever they still have open through
it. A link opens the
preview as the person who made it, so it also ends when they leave the workspace.

A shared preview is the dev server's page and nothing else: no inspector is injected, ever (§5.6).

## Local runners

A laptop connected with `perch runner connect` is behind whatever network it is behind, so the api
has no address to proxy to. Its previews travel the other way instead: back through the WebSocket
the runner already opened (spec §7.6 `http.open`). The api asks the runner to make the request,
the runner reaches its own loopback, and the answer — or a whole WebSocket, relayed frame for
frame — comes back on a stream. HMR works the same as anywhere else, which is what lets you watch
a laptop's dev server from a phone.

Nothing about this is visible in the tab: the same URLs, the same share links. The only difference
is which way the bytes go. A runner that shares a network with the api is still reached directly,
because that is faster and there is no reason not to.

"Shares a network with the api" is something the api vouches for, not something a runner says
(ADR-0173). A runner's `preview_host` is honoured only for a hosted runner — one the supervisor
made; members can only connect `local` and `remote` runners, and a registration whose kind differs
from its runner's is refused — and for laptop mode's in-process runner. A machine somebody connected
is always reached through its tunnel, whatever host it names, so it cannot point the api's proxy at
an address inside the api's own network. And the direct lane is only for a port that runner
reported listening; a port nobody has reported yet is tried through the tunnel, which cannot reach
past the runner serving it.

On a stream, the side that sent the last frame never hangs up (ADR-0091): the runner says `end` and
the api, which is reading, closes. A client socket discards whatever it has not written yet when it
is closed, so a runner that hung up on its own answer would deliver a page with its tail missing and
nothing to say so. For the same reason a stream that closes mid-answer is a failed request, not a
short page.

## The inspector

⌘⇧C, click-to-source, the Elements tree, the console and failed-requests strip, and screenshots live
in [the inspector](./inspector.md). A share link never carries any of it (§5.6).

## Not here yet

Direct tweaks from the panel, the agent's own Playwright eyes, and preflight visual smoke — Phase 3.

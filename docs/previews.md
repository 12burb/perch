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

What is listed is what the project itself is serving: a process Perch started for it, or one that runs in
its directory or in one of its worktrees, or below one that does. The project next door, whatever else
listens on your laptop and Perch itself are not there, and their ports open no preview (ADR-0209). So a
dev server on a laptop has to be started in the project's directory on the runner, from its terminal
say. A port whose process the runner may not look at is listed too: a dev server in a container of its
own is held by the container engine. On Windows that is every port.

**When a dev server comes up** while a project is open and its Preview is not (from the terminal, by an
agent), Perch says so over the editor, with **Open preview**. It finds the port itself, so what the
server prints in the terminal does not matter.

A port the project's own config names — `preview.port` in `.perch/project.json` — is marked with a
star and opens on `preview.path`. Nothing running yet? The tab shows the project's own
`preview.command` and a **Start** button that runs it on the runner; **Stop** is in the toolbar once
it is up. If it ends instead, Perch says so at once, with its exit code and the tail of its output. A project
that names a command and no `preview.port` is started all the same, and the tab asks for the port. When
Stop leaves the port serving, somebody else started what is on it, and the tab says that too. See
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

Anybody else gets the answer an address with no preview behind it gets, whether or not there is such a
workspace.

What is open through a preview ends with what let it in. Sockets and event streams close when somebody
signs out, when the api token they came with is revoked or runs out, and when a share link expires or is
revoked. When somebody is removed from the workspace theirs close, and so do those opened through a link
they made.

The proxy reaches only a port a workspace's own runner reported listening, and never 22, 5432, 6379
and their neighbours: a preview is a dev server, not a tunnel to the database.

## What the dev server sees, and what comes back

An app under preview can sign people in. The cookies it sets come back to it, and so does an
`Authorization` header its own page sends. What is Perch's does not: the session cookie, a Perch token,
the ticket and the share token are taken off everything that goes to the dev server, the page's address
and its `Referer` included, so none of them is in its log.

- **Cookies by a name Perch uses** (`better-auth…` and `perch…`) are dropped both ways. An app that uses
  better-auth too needs a `cookiePrefix` of its own to be signed in to inside a preview.
- **In path mode** a cookie is moved under the preview's prefix, so that the preview next to it is not sent
  it. Browsers keep a cookie whose name begins with `__Host-` only for a whole host, so an app that sets
  one needs a preview domain.
- **`Host` is `127.0.0.1:<port>`**, the name a dev server has on its own machine, so that Vite's
  `allowedHosts` and its like have nothing to object to. Where the browser is, is in `X-Forwarded-Proto`
  and `X-Forwarded-Host`: https behind a proxy that ends TLS, when it is one Perch trusts
  ([deploy.md](deploy.md), `PERCH_TRUSTED_PROXIES`) or when the address Perch gives out is https.
- **A redirect to the dev server's own address**, by whatever name it calls itself, leads to the same page
  of the preview.
- **A page that refuses to be framed** (`X-Frame-Options`, `frame-ancestors`), which is what Rails, Django
  and Helmet do unless they are told otherwise, may be framed by Perch and by nobody else it did not
  name. That is for members, whose Preview tab is a frame; a share link gets the page as it is.
- **Nothing it sends reaches past its preview**: a cookie is kept to the host it came from, and
  `Clear-Site-Data`, `Strict-Transport-Security` and, in path mode, `Service-Worker-Allowed` are dropped.
  What a page's own script can still do is in [security.md](security.md#previews-what-is-kept-apart).

Pages, downloads and uploads stream, and go no faster than whoever is receiving them: a large file and a
slow phone leave the file with the dev server, not in Perch's memory. A dev server has 30 seconds to
begin its answer, from the last of the request it was sent, and after that it may be as quiet as it likes.
Two things are held in memory all the same, because Bun leaves no choice: an upload that comes faster than
the dev server takes it, which is why one can be up to 128 MB, and on macOS and Windows, where Perch
cannot tell how fast a browser is, the part of an answer it has not taken yet.

## Share links

**Share** mints a link anyone can open, for one port, until it expires — an hour, a day, thirty days
at most. The link is shown once, because Perch keeps only a hash of it. **Revoke** ends it
immediately. Either way it ends for everyone holding it, and for whatever they still have open through
it. A link opens the preview as the person who made it, so it also ends when they leave the workspace. It
is for the project it was made from: when another project has the port by now, the link does not show that one.

Through the API a link is for the workspace's members unless you say `"public": true`, which is what the
Preview tab does. Somebody who opens one for members is sent to sign in to Perch first, and goes on to the
preview from there.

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

**In a hosted runner's container** a dev server that listens on the container's own loopback, as Vite and
uvicorn do unless they are told otherwise, is not there for the api, and is reached the same way. You do
not have to pass `--host`.

"Shares a network with the api" is something the api vouches for, not something a runner says
(ADR-0173). A runner's `preview_host` is honoured only for a hosted runner — one the supervisor
made; members can only connect `local` and `remote` runners, and a registration whose kind differs
from its runner's is refused — and for laptop mode's in-process runner. A machine somebody connected
is always reached through its tunnel, whatever host it names, so it cannot point the api's proxy at
an address inside the api's own network. And the direct lane is only for a port that runner
reported listening; a port nobody has reported yet is tried through the tunnel, which cannot reach
past the runner serving it.

A local runner serves the person who connected it and nobody else, so each member's Preview tab lists
their own machine and the workspace's, and two laptops can both have a dev server on 5173. The runner
checks on its side as well whose the port is before it dials it, at the address it is bound to: `::1` as
well as `127.0.0.1`.

A body crosses the stream as fast as it is taken at the other end: no more than 2 MB of it is on the way
at a time (ADR-0209). A runner from before that sends as it always did, and is hung up on when 64 MB wait.

On a stream, the side that sent the last frame never hangs up (ADR-0091): the runner says `end` and
the api, which is reading, closes. A client socket discards whatever it has not written yet when it
is closed, so a runner that hung up on its own answer would deliver a page with its tail missing and
nothing to say so. For the same reason a stream that closes mid-answer is a failed request, not a
short page.

## The inspector

⌘⇧C, click-to-source, the Elements tree, the console and failed-requests strip, and screenshots live
in [the inspector](./inspector.md). A share link never carries any of it (§5.6).

## Not here

Spec §5.6 also names a pixel density, a dark or light theme and reduced motion to look at a page in, a card
for a share link in a thread, and an element that is selected again after a reload. They are not built
(ADR-0217). Your browser's own developer tools do the first three, in the tab that **Open in a new tab**
opens.

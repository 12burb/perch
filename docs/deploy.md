# Deploying Perch (team mode)

Spec §3.1 and §8. Four containers by default: `caddy` (TLS, reverse proxy, WebSocket passthrough),
`api` (HTTP + WS, the jobs worker, the built web app), `supervisor` (the only container with the Docker
socket; creates runner containers on demand from Phase 1), and `postgres` (`pgvector/pgvector`).
Profiles: `local` adds Ollama, `tunnel` adds cloudflared.

Just you, or a few people who trust each other? [One container](docker.md) is less to look after.

## 1. Write the deployment

```sh
perch init --dir ./perch --public-url https://perch.example.com
# optional: --preview-url https://perch-previews.example.com (default: the public host on port 8443)
# optional: --preview-domain preview.example.com --dns-provider cloudflare --dns-token <token>
# optional: --telemetry (off by default; the wizard asks too)
```

`perch init` writes:

| File | Contents |
|---|---|
| `.env` (mode 600) | `PERCH_PUBLIC_URL`, `PERCH_PREVIEW_URL`, a generated `PERCH_MASTER_KEY` (32 random bytes, base64), a generated `POSTGRES_PASSWORD`, `PERCH_IMAGE_TAG` pinned to the CLI's release, `PERCH_TELEMETRY`, and commented optional settings |
| `docker-compose.yml` | the pinned compose file from `deploy/` |
| `Caddyfile` | `{$PERCH_PUBLIC_URL}` → `api:3000`, `{$PERCH_PREVIEW_URL}` → `api:7373`, plus the `*.{$PERCH_PREVIEW_DOMAIN}` wildcard block when a preview domain was given |

`--force` writes over files that are there, to take a newer compose file, say. The existing `.env`'s
`PERCH_MASTER_KEY` and `POSTGRES_PASSWORD` are kept, since the vault and the database are locked with
them, and the old file is left as `.env.old` for whatever else was set in it. In a directory that is a
deployment already, `perch init` is about that deployment: it needs no `--dir`, does not write a second
one from there, and stops with nothing written when the `.env` lacks one of the two secrets.

The compose file opens ports 80, 443 and 8443. With another one in `--public-url` or `--preview-url`,
publish it on the `caddy` service as well; `perch init` says so.

Every variable is documented in [`../.env.example`](../.env.example). `DATABASE_URL` is derived by compose
from `POSTGRES_PASSWORD`; set it explicitly to use an external Postgres (16+ with `vector` and `citext`). Its role has to own the
database, and needs to be no superuser once those two extensions are there, for a restore either.

Compose mounts `./connectors` next to these files at `/data/connectors`, read-only. Put
`<id>/manifest.yaml` files there and set `PERCH_CONNECTORS_DIR=/data/connectors` to add a service
Perch does not ship, or to correct one it does — see [connections](./connections.md). Run
`perch connectors check ./connectors` before you restart.

## 2. Start

```sh
cd perch
docker compose up -d
docker compose logs -f api      # "perch api listening" once migrations ran
```

Docker Engine 26 or later is best: each workspace's runner container mounts only its own directory of
the homes and projects volumes, as a volume subpath (API 1.45). An older Engine gets the same directory
as a bind of the volume's mountpoint, which works for the default `local` volume driver and not for a
volume whose files live elsewhere (NFS, a driver plugin). The supervisor makes those directories
through its own mounts of the two volumes, so its user (uid 1000) must be able to write the volumes'
roots; the image makes that so for new volumes, and a volume created by an older release that is
owned by root is fixed once with
`docker run --rm -v perch_runner_homes:/v -v perch_projects:/w alpine chown 1000:1000 /v /w`.
It starts as root only to add the Docker socket's own group to that user, so no docker group id has
to be looked up. `docker compose logs supervisor` says `supervisor started` once it has reached the
Engine; a deployment written by `perch init` before this has to take the new `supervisor` section of
[`docker-compose.yml`](../deploy/docker-compose.yml), or it restarts with `EACCES` and no runner
ever starts.

The supervisor fetches the runner image when it starts, 1.5 GB to download; a project created before that
is done waits for it and says so. `docker compose up -d --wait` returns once the api, the supervisor and
postgres are well. A separate `worker` container (the api image with `command: ["worker"]`) serves
nothing either: give it `healthcheck: { disable: true }`, or the image's own check, which asks the api, calls
it unhealthy.

A second Perch on the same Docker host, a staging one say, needs a compose project name of its own (`docker
compose -p perch-staging`, or `name:` in its file), its own ports and its own `.env`. The two leave
each other's runner containers alone, also when one started from a copy of the other's database.

DNS must point the public hostname at the host; Caddy obtains the certificate automatically. Ports 80,
443 and 8443 have to be open to the people who use it: 8443 is where
[previews](previews.md#path-modes-address) are, on the same hostname and certificate. With a preview
domain, `*.<domain>` needs a wildcard DNS record and the DNS-challenge token (`CADDY_DNS_PROVIDER`,
`CADDY_DNS_TOKEN`). The published `perch-caddy` image has Cloudflare's DNS module and no other, and Caddy
does not start with a provider it has no module for, which takes the whole site down and not only previews.
For another one of [`caddy-dns`](https://github.com/caddy-dns), build the image with its module and name it
in `.env` as `PERCH_CADDY_IMAGE=perch-caddy:route53`:

```sh
docker build -t perch-caddy:route53 -f Dockerfile.caddy \
  --build-arg CADDY_DNS_MODULE=github.com/caddy-dns/route53@v1.6.3 \
  'https://github.com/12burb/perch.git#main:deploy'
```

Name the module's version, as here: without one the build takes whatever is newest that day.

The Caddyfile gives the module one token. One that wants more (Route 53 does) takes it in the `tls`
block of your `Caddyfile`, as its own page describes.

## 3. Finish setup in the browser

Open the public URL. The setup wizard (once per database) asks for the admin account, the first workspace,
confirms `PERCH_PUBLIC_URL`, and shows the telemetry checkbox (off by default; [`telemetry.md`](telemetry.md)
lists every field). Sign-ups are refused until the wizard completes, so nobody else can claim the admin
seat. Afterwards the admin signs in, invites the team from workspace settings, and members join with the
invite link. An invite works for seven days, for the address it was made for, once. **Settings → Pending
invites** lists the ones nobody has used, whoever sent them, with **Cancel** beside each; joining ends
the others for that address, and an invite never gives more than its sender could give today.
[`security.md`](security.md#when-somebody-leaves) says what removing somebody ends.

## Upgrades, backups, previews

- Upgrade: change `PERCH_IMAGE_TAG` in `.env` (or leave it on `latest`), `docker compose pull && docker
  compose up -d`. The runner is not a compose service, so compose does not pull it: the supervisor does,
  when it starts, and replaces each workspace's container once nothing is going on in it (ADR-0205). Until
  then the old runner keeps working, except for a push through a connection, which it refuses because it
  cannot be held to the connection's host (ADR-0200). `docker compose logs supervisor` says `runner image
  fetched`; without a route to the registry, `docker load` or `docker pull` the image yourself. Migrations run
  on boot under an advisory lock (ADR-0039). On `SIGTERM` the api stops taking requests first (it
  answers `503` with `Retry-After`), gives the ones already running up to five seconds to finish and be
  answered, then stops its jobs worker and closes. An outbound webhook on its way to a server
  that says nothing is sent again after the start, and a provider that is slow to say how a deploy is going
  is asked again then. Bots that are
  answering get four seconds to finish, and then their messages say they were interrupted, so a provider
  that has gone quiet does not hold it up (ADR-0214). Beside that, the sign-ins of somebody who was removed
  a moment ago are handed back to their providers, which have ten seconds for it. The compose file gives it
  all thirty seconds (`stop_grace_period`). The api that starts next settles what the restart
  cut off: a project setup is failed, a coding session or bot reply that was mid-flight is marked as an
  error ("interrupted by a restart") and stopped on its runner, half an answer says so under itself, and
  the merge queue picks up where it was within a minute (ADR-0165, ADR-0177, ADR-0205). Only the
  `api` entrypoint does this: the `supervisor`, a separate `worker`, and `backup`/`restore` boot beside
  a running api and leave its work alone.
- Back again: a database does not go back. An older image on one that a newer one has migrated does not
  start: `docker compose logs api` says so, and nothing is written. Set the newer tag again, or restore the
  backup from before the upgrade into a new database.
- Coming from v0.4.0 or earlier: the first start makes two indexes, one on `messages` and one on
  `audit_log`, before the api answers: about a second for every million rows on ordinary hardware. While
  one is made its table can be read and not written, which only matters to an api or a `worker` of the
  old version that is still running beside the new one: its posts wait that long, and are not lost.
- Coming from v0.4.0 or earlier: take the new `docker-compose.yml` (`perch init --force --dir .
  --public-url https://<your host>`), whose supervisor has a health check of its own; with the old one it is
  listed as unhealthy, and works. A runner container from before the upgrade says that nothing is going
  on in it, whatever is, so it is replaced within minutes: upgrade while nobody is in a session. Until
  then it cannot end a leaver's tmux sessions, only the terminals they have open. Then look at **Settings → Pending
  invites** once: invites from before the upgrade do not say who sent them.
- Backups: set `PERCH_BACKUP_DIR=/data/backups` (the compose file already mounts the volume for the
  api and the supervisor) and a nightly one is taken at `PERCH_BACKUP_CRON`, keeping
  `PERCH_BACKUP_KEEP` of them. `docker compose exec api bun apps/api/src/index.ts backup` takes one
  now; the same entrypoint's `restore <dir>` loads one into an empty database, and the supervisor's
  `restore-projects <dir>` puts the projects' files back. The vault key is
  fingerprinted rather than included unless `PERCH_BACKUP_INCLUDE_KEY=on`, so keep
  `PERCH_MASTER_KEY` somewhere else — [`backups.md`](backups.md) has the rest.
- Previews without a wildcard domain are at `PERCH_PREVIEW_URL`, the public host on port 8443 unless you
  change it (`/p/<workspace>/<port>/`, ADR-0036, ADR-0197).
- **A deployment made before previews had an address of their own** has to be given one. New images with
  the old files start and work, but show no previews, and the Preview tab says so. Take the new
  `docker-compose.yml` and `Caddyfile` with this release's CLI, in the directory your `.env` is in:

  ```sh
  perch init --force --dir . --public-url https://<your host>
  ```

  That keeps the two secrets and leaves the old `.env` as `.env.old`; carry over what else you had set in
  it. Then open port 8443 and run `docker compose up -d`. If you keep your own files instead: set
  `PERCH_PREVIEW_URL=https://<your host>:8443` in `.env`, publish 8443 on `caddy`, and add the
  `{$PERCH_PREVIEW_URL}` site from [`deploy/Caddyfile`](../deploy/Caddyfile). Share links already sent
  out go on working.
- Local models: `docker compose --profile local up -d` starts Ollama, and `docker compose --profile
  local exec ollama ollama pull qwen3` gives it a first model. **Settings → Brains** then finds it and offers to add it. (The
  compose file sets `PERCH_OLLAMA_URL` to `http://ollama:11434/v1`; an Ollama elsewhere goes there in
  `.env`.)
- Cloudflare tunnel: set `TUNNEL_TOKEN` and `docker compose --profile tunnel up -d`. In the tunnel's
  settings at Cloudflare, `PERCH_PUBLIC_URL`'s hostname leads to the service `http://api:3000`: straight to
  Perch and not to `caddy`, which would send everybody on to https again and take the tunnel for the
  visitor. A tunnel carries hostnames and not ports, so give previews one: a second public hostname for
  `http://api:7373`, and that address as `PERCH_PREVIEW_URL`.

## Mail, proxies and host names

- **Mail.** Set `PERCH_SMTP_URL` (`smtp://user:pass@host:587`, or `smtps://` for port 465) and
  optionally `PERCH_SMTP_FROM`, and invites and password resets are mailed. Without it nothing is
  sent: an invite's link is still returned to the inviter to pass on by hand, and a password reset
  cannot be delivered, which is what the "Forgot your password?" page then says. Either way the links,
  which carry tokens, never reach the log. To let somebody back in on a Perch without mail, set up a
  mail server for it and restart; a passkey keeps working without one.
- **Proxies.** The api believes `X-Forwarded-For` only from the proxies `PERCH_TRUSTED_PROXIES`
  names (IPs, CIDR ranges or hostnames; loopback always). The compose file names its own two,
  `caddy` and the tunnel's `cloudflared`, so a runner container that reaches `api:3000` directly is
  recorded, and rate-limited, as itself. Behind another proxy (nginx, Traefik, a load balancer), set its
  address: without it every visitor is that proxy in the audit log, and they share one sign-in limit.
  The same proxies are believed about `X-Forwarded-Proto` and `X-Forwarded-Host`, which is how an app
  under preview learns that its browser is on https.
- **Host names.** A request whose `Host` is not the public URL's, the preview domain or a name under
  it, `localhost`, an IP address, or one listed in `PERCH_ALLOWED_HOSTS` is refused with 403. The
  preview listener keeps the same rule, and answers to `PERCH_PREVIEW_URL`'s name as well; Perch's own
  listener does not, and the preview listener refuses Perch's own address. That
  keeps a DNS-rebinding page away from an instance on a private network; add any other name the
  instance is really reached by to `PERCH_ALLOWED_HOSTS`.
- **Origins.** Signing in, a state-changing request and a WebSocket upgrade that the session cookie
  authenticates must come from Perch's own pages: those at the public URL, and those at the very name and
  port the request was addressed to when that is `localhost`, an IP address or a listed name (under
  `bun run dev`, also Perch's own Vite dev server's). The preview domain is never one of them. Scripts and
  SDKs use an api token as `Authorization: Bearer`, which this does not affect.
- **What a second name can do.** People sign in there with their password and have a session of its own.
  With an `https://` public URL the session cookie is only kept on https, so the second name needs TLS
  as well. Passkeys, single sign-on and the links in mail belong to the public URL.
- **Single sign-on.** Set `PERCH_OIDC_ISSUER`, `PERCH_OIDC_CLIENT_ID` and `PERCH_OIDC_CLIENT_SECRET`,
  with `<public URL>/api/auth/callback/oidc` as the redirect address at the provider. Nobody comes in
  that way before the setup wizard has run. Somebody new gets an account. Somebody whose address has an
  account already, the admin first of all, signs in to it with its password once and connects the two
  under **Settings → Security**. `PERCH_OIDC_LINK_BY_EMAIL=on` does that by itself when the provider says
  the address is verified. Turn it on only when your provider alone decides who has which address, and
  look at who is there first: anybody can sign up with a password under an address that is not theirs, and
  an account made that way would then be shared with the person the address belongs to.

## Laptop mode: the same product, no Docker

`perch dev` runs the api, the built web app, and an in-process runner on PGlite under `~/.perch`.
That is not a demo mode: everything Phase 1 built works there, which is what task 1.21 pins down.
Projects, the file tree and editor, search, the terminal, sessions on any engine with permissions
and per-turn diffs, ⌘K, brains, connections, the MCP gateway, previews with HMR, and the Git panel
with its written commit messages — all of it, from one process, with `curl | sh` and no daemon.

The differences are the ones the architecture forces, and no others:

- **One runner, this machine.** No supervisor, no containers, no per-workspace isolation: a project
  runs beside your own files with your own tools. That is the point of laptop mode, and the reason
  the cli-harness engine is allowed here and refused on a hosted runner.
- **Previews are path mode** unless you set `PERCH_PREVIEW_DOMAIN` (`perch dev --preview-domain`), on a
  second port of this machine (7373, or a free one when that is taken), and they are reached directly rather than tunnelled, because the runner is this process.
- **No wildcard certificate, no Caddy, no queue worker in another container.** Jobs run in the same
  process.

`apps/cli/test/parity.test.ts` drives all of it through a real `perch dev` on every push, on Linux,
macOS, and Windows.

## Images

| Image | Built from | Base |
|---|---|---|
| `ghcr.io/12burb/perch-api` | `deploy/Dockerfile.api` | `oven/bun:1.3.11` (build, with Node 24.24.0 for Vite) → `oven/bun:1.3.11-slim` |
| `ghcr.io/12burb/perch-runner` | `deploy/Dockerfile.runner` (repo root context) | `ubuntu:24.04` + Bun 1.3.11, Node 24.24.0, uv 0.12.13, Playwright 1.62.1 Chromium, the runner agent at `/opt/perch` |
| `ghcr.io/12burb/perch` | `deploy/Dockerfile.runner --target one` | the runner image's toolchain with laptop mode on top, for [one container](docker.md); compose does not use it (ADR-0195) |
| `ghcr.io/12burb/perch-caddy` | `deploy/Dockerfile.caddy` | `caddy:2.11.9` (+ `caddy-dns/<provider>`) |
| postgres | upstream | `pgvector/pgvector:0.8.6-pg16` |
| ollama, cloudflared | upstream | `ollama/ollama:0.34.0`, `cloudflare/cloudflared:2026.9.1` |

Multi-arch (amd64, arm64), cosign-signed, SBOM attached by the release workflow (task 0.15). Renovate keeps
the pins current. A local build: `docker build -f deploy/Dockerfile.api -t perch-api .` from the repo root.

The api image's runtime tree holds only the api workspace, the packages it links, the web build, and
their production dependencies (a fresh `bun install --production --omit=peer --filter @perch/api` in the
build stage, ADR-0062); the base image gets Debian security updates at build time. The compose smoke in
CI scans the image with Trivy and fails on fixed HIGH/CRITICAL findings, so anything that lands in the
image has to be needed at runtime.

The runner image carries the runner agent (`apps/runner`, its packages, and production dependencies at
`/opt/perch`, built like the api's runtime tree) and starts it as the entrypoint; the supervisor sets
`PERCH_API_URL` and `PERCH_RUNNER_TOKEN` (`docs/runners.md`).

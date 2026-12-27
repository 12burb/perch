# Perch in one container

One `docker run` and you have a Perch: the web app, the api, a runner to work on, and the database,
in one container with one volume. It is [laptop mode](install.md) (`perch dev`) in a box, with every
tool the hosted runner has.

It is for one person, or a few who trust each other. For a team, use
[docker compose](deploy.md): there every workspace gets a container of its own.

## Run it

```sh
docker run -d --name perch --restart unless-stopped --stop-timeout 30 \
  -p 127.0.0.1:7372:7372 -p 127.0.0.1:7373:7373 \
  -v perch-data:/data \
  --add-host=host.docker.internal:host-gateway \
  ghcr.io/12burb/perch
```

Open <http://localhost:7372> and finish the setup wizard, which makes your account. Do it now rather
than later: the wizard belongs to whoever opens it first.

> Published with every release since v0.4.0. To run what is on `main` instead, build it from a checkout
> and use `perch` as the image's name: `docker build -f deploy/Dockerfile.runner --target one -t perch .`

What the flags are for:

| Flag | Why |
|---|---|
| `-p 127.0.0.1:7372:7372` | Only this machine can reach it. See [who can get in](#who-can-get-in) before you change it. |
| `-p 127.0.0.1:7373:7373` | Where the [previews](previews.md) of your projects are. They run on an address of their own, away from Perch's; without this the Preview tab says it cannot reach them. |
| `-v perch-data:/data` | Everything Perch keeps. Without it, removing the container removes your work. |
| `--add-host=…` | Lets Perch find an [Ollama on this machine](#your-models). Docker Desktop does this by itself. |
| `--stop-timeout 30` | Time to finish what is running when the container is stopped. |

It is about 1.5 GB to download and 4 GB on disk: Codex, Claude Code, Gemini CLI and OpenCode are in
it, at the versions `deploy/agents.json` pins, with Hermes, Playwright's Chromium, git, tmux,
ripgrep, Node, Bun and uv.

## Settings

Give them with `-e`. So do the others in [`.env.example`](../.env.example), except those for what the
container has inside it: the database, the files directory, the runner, `PORT` and `HOST`.

| Setting | When you need it |
|---|---|
| `PERCH_PUBLIC_URL` | The address you open is not `http://localhost:7372`. On another port: `-p 127.0.0.1:8080:7372 -e PERCH_PUBLIC_URL=http://localhost:8080`. |
| `PERCH_PREVIEW_URL` | Previews are not on that address's host at port 7373. On another port: `-p 127.0.0.1:8081:7373 -e PERCH_PREVIEW_URL=http://localhost:8081`. It must differ from `PERCH_PUBLIC_URL`. |
| `PERCH_OLLAMA_URL` | Ollama is somewhere other than this machine's port 11434. |
| `PERCH_LOG_LEVEL` | `docker logs perch` says too much or too little (`info`). |

What follows the image's name is for `perch dev` (`… ghcr.io/12burb/perch --log-level debug`), or is
a perch command of its own (`… ghcr.io/12burb/perch --version`). In a running container it is
`docker exec perch perch doctor`.

Perch listens on 7372 in here, and on 7373 for previews, rather than 3000, which your projects' own dev
servers get to use. To open them on other ports, change the first number in `-p` as above, not Perch's
own.

## Your models

Add a key or an endpoint under **Brains** in workspace settings ([brains.md](brains.md)). There is
nothing to pay Perch for.

An Ollama on the same machine is found by itself, if it listens beyond 127.0.0.1. Docker Desktop
sees to that; on Linux, start it with `OLLAMA_HOST=0.0.0.0` behind a firewall, or on Docker's own
address (`OLLAMA_HOST=172.17.0.1`). For another server on this machine, such as LM Studio, use
`host.docker.internal` where you would write `localhost`: `http://host.docker.internal:1234/v1`.

To use a subscription you already have, sign in with its own CLI in Perch's terminal. The login is
kept in your home, `/data/homes/<you>`. A sign-in that ends on a `localhost` page cannot get back into
the container, so use the CLI's way for a machine without a browser: `codex login --device-auth`.

## Your data

All of it is in `/data`: the database, files, projects, homes, and `master.key`, which unlocks your
saved credentials: keep them together, since Perch does not start on
[another key](backups.md#the-vault-key). ssh keys go in `/data/home/.ssh`, where `ssh-keygen` puts them.

A named volume needs nothing done to it. A directory of yours (`-v /srv/perch:/data`) has to belong
to uid 1000, and Perch says so when it does not: `sudo chown -R 1000:1000 /srv/perch`. It then closes
the directory to everybody else on the machine.

One Perch at a time uses a volume, because two would overwrite each other's work. A second container
on it says which one has it and exits. With `--restart` it keeps trying, and takes over when the first
one stops, so remove the one you did not mean.

## Back up, and upgrade

Stop it first. The backup lands in the volume, so copy it out:

```sh
day=$(date +%F-%H%M)
docker stop perch &&
docker run --rm -v perch-data:/data ghcr.io/12burb/perch backup /data/backups/$day &&
docker cp perch:/data/backups/$day ./perch-backup-$day &&
docker cp perch:/data/master.key ./perch-master.key   # keep this one somewhere safe
docker start perch
```

The backup is the database and the files, not the projects' working copies
([backups.md](backups.md)): those are in `/data/projects`, and `docker cp perch:/data/projects ./projects`
takes them along. `-e PERCH_BACKUP_DIR=/data/backups` has the running Perch take the same backup every
night. A backup also restores into a [compose deployment](deploy.md), for when a team
shows up.

To upgrade, replace the container and keep the volume. The database is brought up to date when the
new one starts, and does not go back (an older image refuses to start on it), so take a backup first:

```sh
docker pull ghcr.io/12burb/perch
docker stop perch && docker rm perch
# then the same docker run as before
```

Coming from a version whose `docker run` had only port 7372: add `-p 127.0.0.1:7373:7373`, or the
Preview tab cannot reach your projects.

## Who can get in

- **From where.** With `127.0.0.1` in `-p`, this machine only. Without it, everyone who can reach the
  machine: Docker opens published ports past `ufw` and `firewalld`.
- **Who.** Anybody who can open the page can sign up. In this image that means a terminal in the
  container, and everything in `/data` with it: every member's shell is the same user, which can read
  `master.key` and the others' homes. That is the trade for one container, and why a team should use
  [compose](deploy.md).
- **From elsewhere.** Put a reverse proxy with TLS in front (`reverse_proxy 127.0.0.1:7372` in Caddy),
  one that asks who is there if the address is public. Set
  `-e PERCH_PUBLIC_URL=https://perch.example.com`, and `-e PERCH_TRUSTED_PROXIES=172.17.0.1`, which is
  how a proxy on this machine looks from inside the container (`docker network inspect bridge`).
  Without the second, everybody has the proxy's address in the audit log and shares one sign-in limit.
  Previews need an address there too: a second name or port in the proxy that leads to
  `127.0.0.1:7373`, and `-e PERCH_PREVIEW_URL=https://perch-previews.example.com`. Never lead a path of
  Perch's own address there.

Perch runs as uid 1000 in the container, never root, and works with
`--cap-drop ALL --security-opt no-new-privileges`, which is how CI runs it. Never give it the Docker
socket.

## When something is wrong

| You see | Do |
|---|---|
| `/data cannot be written by uid 1000` | `chown` the directory, as [above](#your-data). |
| `/data is in use by another Perch` | `docker ps --filter volume=perch-data` names the other one; `docker rm -f` it if you did not mean it. |
| The Preview tab says it cannot reach previews | Publish port 7373 as well (`-p 127.0.0.1:7373:7373`), or set `PERCH_PREVIEW_URL` to where you have it. |
| Setting up, a passkey or single sign-on fails after a change of address | Set `PERCH_PUBLIC_URL` to exactly what the browser shows. |
| The page says Perch takes no sign-ins at this address | Open it at `PERCH_PUBLIC_URL`, or list the name in `PERCH_ALLOWED_HOSTS`. |
| Anything else | `docker logs perch`, then `docker exec perch perch doctor`. |

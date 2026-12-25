# Perch in one container

One `docker run` and you have a Perch: the web app, the api, a runner to work on, and the database,
in one container with one volume. It is [laptop mode](install.md) (`perch dev`) in a box, with every
tool the hosted runner has.

It is for one person, or a few who trust each other. For a team, use
[docker compose](deploy.md): there every workspace gets a container of its own.

## Run it

```sh
docker run -d --name perch --restart unless-stopped --stop-timeout 30 \
  -p 127.0.0.1:7372:7372 \
  -v perch-data:/data \
  --add-host=host.docker.internal:host-gateway \
  ghcr.io/12burb/perch
```

Open <http://localhost:7372> and finish the setup wizard, which makes your account. Do it now rather
than later: the wizard belongs to whoever opens it first.

> The image is published from the first release after v0.3.1. Until then, or to run what is on
> `main`, build it from a checkout and use `perch` as the image's name:
> `docker build -f deploy/Dockerfile.runner --target one -t perch .`

What the flags are for:

| Flag | Why |
|---|---|
| `-p 127.0.0.1:7372:7372` | Only this machine can reach it. See [who can get in](#who-can-get-in) before you change it. |
| `-v perch-data:/data` | Everything Perch keeps. Without it, removing the container removes your work. |
| `--add-host=…` | Lets Perch find an [Ollama on this machine](#your-models). Docker Desktop does this by itself. |
| `--stop-timeout 30` | Time to finish what is running when the container is stopped. |

It is about 1.5 GB to download and 4 GB on disk: Codex, Claude Code, Gemini CLI and OpenCode are in
it, at the versions `deploy/agents.json` pins, with Hermes, Playwright's Chromium, git, tmux,
ripgrep, Node, Bun and uv.

## Settings

Give them with `-e`. The ones in [`.env.example`](../.env.example) work here too.

| Setting | When you need it |
|---|---|
| `PERCH_PUBLIC_URL` | The address you open is not `http://localhost:7372`. On another port: `-p 127.0.0.1:8080:7372 -e PERCH_PUBLIC_URL=http://localhost:8080`. |
| `PERCH_OLLAMA_URL` | Ollama is somewhere other than this machine's port 11434. |
| `PERCH_LOG_LEVEL` | `docker logs perch` says too much or too little (`info`). |

What follows the image's name is for `perch dev` (`… ghcr.io/12burb/perch --log-level debug`), or is
a perch command of its own (`… ghcr.io/12burb/perch --version`). In a running container it is
`docker exec perch perch doctor`.

Perch listens on 7372 in here rather than 3000, which your projects' own dev servers get to use.

## Your models

Add a key or an endpoint under **Brains** in workspace settings ([brains.md](brains.md)). There is
nothing to pay Perch for.

An Ollama on the same machine is found by itself, if it listens beyond 127.0.0.1. Docker Desktop
sees to that; on Linux, start it with `OLLAMA_HOST=0.0.0.0` behind a firewall, or on Docker's own
address (`OLLAMA_HOST=172.17.0.1`). For another server on this machine, such as LM Studio, use
`host.docker.internal` where you would write `localhost`: `http://host.docker.internal:1234/v1`.

To use a subscription you already have, sign in with its own CLI in Perch's terminal. The login is
kept in your home, `/data/homes/<you>`.

## Your data

All of it is in `/data`: the database, files, projects, homes, and `master.key`, which unlocks your
saved credentials.

A named volume needs nothing done to it. A directory of yours (`-v /srv/perch:/data`) has to belong
to uid 1000, and Perch says so when it does not: `sudo chown -R 1000:1000 /srv/perch`.

One Perch at a time uses a volume. A second container on it is told which one has it and stops,
because two at once would overwrite each other's work.

## Back up, and upgrade

Stop it first. The backup lands in the volume, so copy it out:

```sh
docker stop perch
docker run --rm -v perch-data:/data ghcr.io/12burb/perch backup /data/backups/today
docker cp perch:/data/backups/today ./perch-backup
docker cp perch:/data/master.key ./perch-master.key   # keep this one somewhere safe
docker start perch
```

The backup is the database and the files, not the projects' working copies
([backups.md](backups.md)). It also restores into a [compose deployment](deploy.md), for when a team
shows up.

To upgrade, replace the container and keep the volume. The database is brought up to date when the
new one starts, and does not go back, so take a backup first:

```sh
docker pull ghcr.io/12burb/perch
docker stop perch && docker rm perch
# then the same docker run as before
```

## Who can get in

- **From where.** With `127.0.0.1` in `-p`, this machine only. Without it, everyone who can reach the
  machine: Docker opens published ports past `ufw` and `firewalld`.
- **Who.** Anybody who can open the page can sign up. In this image that means a terminal in the
  container, and everything in `/data` with it: every member's shell is the same user, which can read
  `master.key` and the others' homes. That is the trade for one container, and why a team should use
  [compose](deploy.md).
- **From elsewhere.** Put a reverse proxy with TLS in front (`reverse_proxy 127.0.0.1:7372` in Caddy),
  one that asks who is there if the address is public, and set
  `PERCH_PUBLIC_URL=https://perch.example.com`.

Perch runs as uid 1000 in the container, never root, and works with
`--cap-drop ALL --security-opt no-new-privileges`, which is how CI runs it. Never give it the Docker
socket.

## When something is wrong

| You see | Do |
|---|---|
| `/data cannot be written by uid 1000` | `chown` the directory, as [above](#your-data). |
| `/data is in use by another Perch` | `docker ps --filter volume=perch-data` names the other one. |
| Signing in or setting up fails after a change of address | Set `PERCH_PUBLIC_URL` to exactly what the browser shows. |
| Anything else | `docker logs perch`, then `docker exec perch perch doctor`. |

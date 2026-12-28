# Upgrading from 0.4 to 0.5

0.5 changes who a session, a bot and a connection act for, where previews are, and how a runner is
spoken to. What is new is in the changelog; this page is what to do. Read your part, and the last one.

**Back up first.** The database is brought up to date at the first start, and the way back is the backup
([backups](backups.md)). Do not open the same data with 0.4 afterwards: it starts, because only 0.5 and
later look whether a database is from a newer Perch, and it knows nothing of what is new in there. The
first start takes longer on an instance with many messages: count on a few seconds for every million.

## On your own computer

- `perch upgrade`, or the package manager you installed it with. Upgrade the desktop app at the same
  time: the two share `~/.perch`.
- `perch` no longer reads a `.env` in the directory it is started in. If you kept `PERCH_*` settings in
  one, load it in your shell first.

## One container

- Publish a second port, for previews: `-p 127.0.0.1:7373:7373` ([docker](docker.md)).
- Give it time to stop: `--stop-timeout 30`.

## A team instance with docker compose

1. Upgrade while nobody is in a session: a runner from before cannot say that somebody is working in it,
   and is replaced within minutes.
2. In the directory your `.env` is in, with the new `perch`:
   `perch init --force --dir . --public-url https://<your host>`. It writes the new `docker-compose.yml`
   and `Caddyfile`, and keeps the two secrets. Carry over from `.env.old` whatever else you had set.
3. Read `.env` once. A remark in parentheses behind a value, from the old sample, has to go. If
   `PERCH_SESSION_SECRET` is the sample's own sentence, remove the line; everybody signs in once more.
4. Open port 8443 for previews, or set `PERCH_PREVIEW_URL` ([previews](previews.md)). Behind a tunnel or a
   proxy, give previews a hostname of their own. Until then previews say why there are none.
5. `docker compose pull && docker compose up -d`. The api, the runner and Caddy images go together; the
   supervisor fetches the runner's, about 1.5 GB.
6. Behind a proxy other than the Caddy that comes with it, name it in `PERCH_TRUSTED_PROXIES`. With the
   tunnel profile, lead the public hostname to `http://api:3000`.

Keep the master key with your backups. If it is ever lost for good, start once with
`PERCH_MASTER_KEY_LOST=on`.

## Machines connected with `perch runner connect`

Upgrade `perch` on them too. With an older one the Git panel, bots that ship, races and review answers
say so and wait. New projects go to the workspace's own runner unless you choose a machine under "Runs
on", and a machine only does what its owner asks of it.

## In Settings, once

- **Webhooks** from Stripe, Slack, Clerk, Vercel, Linear, Sentry or HeyGen never passed the check of
  their signature before: remove the endpoint and make it again with the provider's own secret.
- **Bots.** One that works on code needs a brain with a workspace key, a list of `projects`, and a
  workspace connection to push with. A bot outside Perch that listens on the socket may need a new token
  with the scope for what it listens to ([bot API](bot-api.md)).
- **The policy.** If it has an `allow` list for models, add `engine/default`, or sessions on an agent's own
  sign-in are refused. Look over the rules that name a channel: one renamed before this version had
  lost its rule. For members to deploy, add `deploys: { preview: members }`.
- **Budgets.** Spend that was written down as nothing now counts, and a person's budget has their bots in
  it.
- **Codebase index.** Press Index now once for each project.
- A default brain for embedding is now also asked for what bots remember; a model rule keeps them from it.
- Where a bot and a person share a handle, change one of them.
- Counts of unread messages are higher right after the upgrade, because replies count now.

## Scripts, bots and connectors of your own

- `/v1`: images, `response_format` and `n` above 1 are a 400; a stream that ends with an error and no
  `[DONE]` has failed.
- Bot API: `work.create` puts the item in Intake; `state` and `decision` in a new message are refused; a
  message may weigh 100,000 characters and a code bot's answer 40,000.
- `GET /api/admin/audit` has rows with `workspace_id: null`. A failed tool call is `refused`, `unreachable`
  or `timed_out`, besides `error`.
- Work items come in pages (`next_cursor`), without their descriptions; read those one at a time.
- A share link for somebody outside the workspace needs `"public": true`.
- Creating a project on a member's own machine needs `runner_id`. `agents-draft` with `save` needs
  `replace: true` where the project has an `AGENTS.md`.
- Restoring a team instance (`restore` in the api container) has no `--force`; `--without-projects` leaves the
  projects' files of a backup out ([backups](backups.md)).
- A connector for a git host of your own needs `git_hosts` in its manifest, and `test_path` if it was tested
  at the root of its `api_base`.
- Your own Caddy build names a version: `CADDY_DNS_MODULE=github.com/caddy-dns/<provider>@v<version>`.
- The desktop app's checksums are in `SHA256SUMS` with everything else.

## Who can see what

- Old logs may have values in them from database queries that failed. Look at who can read them.
- At the first start, the personal connections of people who have left are removed, and revoked at the
  provider where it can be done.

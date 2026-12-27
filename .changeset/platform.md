---
"@perch/api": minor
"@perch/cli": minor
"@perch/web": minor
"@perch/jobs": minor
"@perch/db": minor
"@perch/ui": patch
"@perch/api-client": patch
---

**Backups come back whole, and are taken everywhere.** `PERCH_BACKUP_DIR` and "Keep audit rows for" now work
in laptop mode, the desktop app and the one-container image too, where they were accepted and ignored.
Restoring a team backup brings the projects' files back: `docker compose run --rm supervisor
restore-projects <backup>` does that part, and `restore` refuses and tells you so when a backup holds some,
until you add `--without-projects`. `perch restore` puts a team's projects into the data directory, unless you add the same flag. A
restore works on a managed Postgres without a superuser. `restore --force`, which never worked, is gone;
docs/backups.md has the steps for an instance you already set up. A backup that a restart cut off is no
longer left on the disk for ever.

**You can sign in wherever Perch opens.** Names in `PERCH_ALLOWED_HOSTS`, addresses on your network and
`localhost` used to show the app and refuse every password. The sign-in page now says what went wrong
instead of always blaming the password.

**Single sign-on works for people who have an account.** Sign in with your password once and connect it
under Settings, Security; admins need this too, and it works with a provider that does not say whether an
address is verified. An operator who trusts the provider's addresses can set
`PERCH_OIDC_LINK_BY_EMAIL=on` instead. Nobody can come in through the provider before the setup wizard has
run.

Nothing a database query was given is written to the log when it fails; it could be a session token, a
password reset link or a message. If your logs are kept or shipped elsewhere, look at who can read the
older ones.

Bots and backups that take longer than a minute are no longer started twice when a second worker runs, and
a bot's schedule goes on after a crash. Restarting Perch no longer turns messages and commits that were
being saved into errors. Pages load from the browser's own copy between upgrades, and a tab that was open
during one reloads itself when it needs to. Quiet channels and the audit log open quickly on large
instances. The setup wizard says when a password is too long (128 characters), and can be finished after it
was interrupted.

`PERCH_S3_*`, `PERCH_DEFAULT_LOCALE` and `PERCH_ALLOW_LOOPBACK_REDIRECTS` never did anything; Perch now says
so when it starts, and the profile page no longer asks for a locale and a time zone. `perch dev` reads
`PERCH_PUBLIC_URL`, and `PERCH_ACP_AGENT`, `PERCH_ACP_AGENTS` and `PERCH_OPENCODE_URL` reach a team's
runners.

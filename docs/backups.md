# Backups

A Perch holds the only copy of things nobody can reconstruct: the conversations, the work items,
the sessions, and the credentials that make the rest of it work. Task 4.4 is about being able to
get all of that back.

## What a backup is

A directory, with a name that sorts: `perch-2026-09-16T03-00-00Z`, readable by its owner only (mode
0700; the files in it 0600). A team instance and `perch backup` write the same format
(`perch-instance-backup`, ADR-0175).

| In it | What |
|---|---|
| `database.jsonl.gz` | every row Perch keeps, as JSON lines — a header, then one line per row, table by table |
| `files/` | the files directory (`PERCH_FILES_DIR`), as it was; a file whose last message was deleted goes from it at 02:30 UTC ([`chat.md`](chat.md#files)) |
| `projects.tar.gz` | the project working copies, added by the supervisor a little later (team mode) |
| `pglite.tar.gz` | laptop mode only: the PGlite data directory byte for byte, the fastest way back for `perch restore` |
| `master.key` | the vault key — **only** when `PERCH_BACKUP_INCLUDE_KEY=on` (or `perch backup --include-key`) |
| `manifest.json` | what is in here, how many rows and files, the schema the rows were read at, and the key's fingerprint |

What is not in one: members' homes on a hosted runner (their own CLI logins and shell history), files in a
project that a member made private to themselves, and, in laptop mode and the one-container image, the
projects' files. Those stay in the data directory's `projects/`; copy that yourself, or push what is in it.
`backup` and `restore` say each time which it was.

While one is written it is called `perch-….partial`; it gets its own name when it is whole. One that a
restart cut off is never listed or restored, and the next backup a day or more later removes it.

The database dump is logical rather than a `pg_dump` or a copy of PGlite's directory, so **a laptop
backup restores into a team instance on Postgres and back again**. The schema comes from the
migrations the binary already carries; the backup carries the data. That also means the image needs
no database client binaries.

The dump's header records the schema its rows were read at (how many migrations had run). A backup
taken by one version restores into a later one: the rows are loaded at the schema they were written
at and then migrated forward, so the data migrations in between apply to them exactly as they would
have in an upgrade. A backup taken by a **newer** Perch is refused rather than loaded with the tables
and columns this build does not know silently dropped — restore it with that release or a later one.

The job queue's one-off jobs are not backed up: a week-old `supervisor.ensure` would start work
nobody asked for. Its schedules are — a bot's cron trigger lives nowhere else — and come back unlocked,
with their attempts at zero.

## Taking one

**Team mode.** Set a directory and a schedule; compose already mounts a `backups` volume for the
api and the supervisor:

```sh
PERCH_BACKUP_DIR=/data/backups   # a directory turns the nightly backup on
PERCH_BACKUP_CRON=0 3 * * *      # UTC; a night the instance was off is run when it comes back
PERCH_BACKUP_KEEP=7              # older ones are removed after each run
PERCH_BACKUP_INCLUDE_KEY=off     # on writes the vault key into every backup
```

The schedule is a cron row on Perch's own queue, so it survives restarts and needs no second
scheduler. Boot puts it in place again without moving a run that is already due, which is how a night
missed while the instance was off still runs when it comes back. A night that fails (a full disk)
retries a few times and then waits for the next night rather than stopping the schedule; the error
stays on the row. A failure to remove an older backup is logged and never costs the one just taken.
By hand, either way:

```sh
docker compose exec api bun apps/api/src/index.ts backup
curl -X POST https://perch.example.com/api/admin/backup -b cookies.txt   # the instance's admin only
```

**Laptop mode**, and the [one-container image](docker.md). `PERCH_BACKUP_DIR` turns the same nightly
backup on, taken by the Perch that is running, so it does not have to stop. By hand, stop `perch dev`
(and the desktop app) first, then:

```sh
perch backup ./perch-backup-today
perch backup ./perch-backup-today --include-key   # the vault key too; see below
```

One Perch runs on a data directory at a time: `perch dev`, `perch demo` and the desktop app hold
`~/.perch/perch.lock` while they run, and `perch backup`, `perch restore` and `perch doctor`'s database
check refuse (doctor reports) rather than opening a database another process has open — PGlite lets a
second process open the same files, and whichever closes last overwrites the other's work (ADR-0175).
A lock left by a process that is gone, or from before the machine was last started, is taken over. On macOS
and Windows a crashed Perch's number can by now be another program's: the refusal then names the file to
remove. On Linux the kernel holds the lock, so it also
stands between two [containers](docker.md#your-data) on one volume, which cannot see each other's
processes (ADR-0195). The directory is readable by your account and no other (0700). Between a container and a Perch on the Mac or PC around it there is no such lock:
whichever comes second refuses, and says which file to remove if the first is gone.

That directory holds both copies of the database: `pglite.tar.gz`, which is this data directory
byte for byte, and `database.jsonl.gz`, which restores anywhere.

## The vault key

Everything a credential holds is encrypted with `PERCH_MASTER_KEY` (in laptop mode, the generated
`~/.perch/master.key`). A backup **does not** include that key by default — in either mode: it
records a fingerprint of it instead, so a restore can say plainly whether the key it has is the key
those rows were encrypted with.

That means a backup alone cannot open anything — and that **you must keep the key somewhere else**.
A backup without its key restores every message, work item and project, and every credential in it
stays shut until the instance has that key again. `PERCH_BACKUP_INCLUDE_KEY=on` puts the key in the directory when that trade is not the
one you want; then the backup unlocks everything in it, and belongs wherever you keep secrets.

**When the key is lost or another one.** Perch does not start on a key that opens none of the credentials
in its database. It says which key they need (by its id), where that key goes, and writes no new one; `perch
doctor` says the same. Put the old key back: `master.key` in the data directory, or `PERCH_MASTER_KEY`. If
it is gone for good, start once with

```sh
PERCH_MASTER_KEY_LOST=on perch dev          # or PERCH_MASTER_KEY_LOST=on in .env, for one start
```

Everything else is kept. Connections and model keys that no longer open are marked **Not accepted** and are
entered again, a project's variables and webhook secrets too (an outbound webhook is switched off at its next
event, and is made again); the deploy key is a new one, to be added to your
repositories, and phones and browsers have to turn notifications on again. When only some of the
credentials open, because a key was lost once before, Perch starts and marks the others.

## Restoring

Into an **empty** instance, which is what a restore is for. Perch refuses to restore on top of rows
that are already there rather than merging two histories, and no flag changes that. A restore brings
back all that is in the backup, or says why not before it has written anything.

**Team mode**, on a new host or in place of what is there, with the same `PERCH_MASTER_KEY` in `.env`:

```sh
# The backup in the `backups` volume, when it is not there already, and readable by Perch's user: it is
# private to its owner, and a copy belongs to whoever made it.
docker compose cp ./perch-2026-09-16T03-00-00Z api:/data/backups/
docker compose run --rm --user 0:0 --entrypoint chown api -R 1000:1000 /data/backups
docker compose stop api supervisor
# An empty database that no api has run on. If you opened the new instance and went through its setup
# wizard first, this is what takes that away again.
docker compose up -d --wait postgres
docker compose exec postgres dropdb -U perch --if-exists perch
docker compose exec postgres createdb -U perch perch
# The projects' files, when the backup has some: only the supervisor has their volume.
docker compose run --rm supervisor restore-projects /data/backups/perch-2026-09-16T03-00-00Z
# The rest. --without-projects says that you have done the line above, or do not want them.
docker compose run --rm api restore /data/backups/perch-2026-09-16T03-00-00Z --without-projects
docker compose up -d
```

`restore-projects` puts back every project or none, keeps modes and links, and does not write over a
workspace that has files in the volume. The first `restore`, without the flag, tells you whether you need
it. To look at a backup without touching the live instance, create a database beside it and give
`restore` that one with `-e DATABASE_URL=postgres://perch:…@postgres:5432/perch_restore`.

**Laptop mode** (a laptop backup, or a team one: it has no exact copy, so the dump is used, and its
projects come back into the data directory):

```sh
perch restore ./perch-backup-today --data-dir ~/.perch-restored
perch restore ./perch-backup-today --portable   # the logical dump, even when the exact copy is there
perch restore ./perch-2026-09-16T03-00-00Z --without-projects   # a team's rows and files, not its projects
```

`restore` runs before the api boots, so the migrations run up to the schema the backup was taken at,
the rows go in, and the rest of the migrations run after them. A database an api has already
migrated past an older backup's schema is refused with that explanation: drop it, create it again,
and restore into that. The rows go in with foreign keys switched off for the load — a backup is a
set of rows that was already consistent, and some of them (a message that is its own thread root)
cannot be inserted in any order at all with the keys on. Postgres lets only a superuser switch them
off; the ordinary role a managed Postgres (RDS, Cloud SQL, Neon) gives you is enough all the same: for
it the restore drops the keys and makes them again in the same transaction, which takes a little longer
and leaves the database as it was if anything fails.

In laptop mode, `perch restore --force` replaces what a data directory already holds: the database, the
uploaded files, and `master.key` when the backup carries one. Everything is loaded and copied beside the
old data first and put in place last, so a restore that fails (a damaged backup, a full disk) leaves the
directory as it was. Without `--force` it touches neither a database nor uploaded files. Projects are never
written over, with it or without: a team backup's come back only where their workspace has no files yet. A key
that made way for another one is kept as `master.key.old-<time>`, and the command says so, because the backups
you made with it need it.

A backup that carried the key (`master.key`) puts it in place in laptop mode. Otherwise the restore
says whether the key it has matches the backup's fingerprint — and, for a laptop restore into a fresh
directory, that the original `master.key` belongs there before `perch dev` starts, which without it
[does not](#the-vault-key).

Afterwards the same people sign in with the same passwords, because their accounts came back with
everything else.

## The drill

A backup nobody has restored is a hope. CI restores one on every push, in both modes:

- **laptop** — `apps/cli/test/laptop.test.ts` takes a backup and restores it into a fresh data
  directory, twice: once from the exact copy and once from the portable dump; restores a laptop
  backup into a team instance and a team backup into a laptop data directory; and checks that
  nothing opens a data directory `perch dev` is running on. It runs on Linux, macOS and Windows.
- **team** — the compose smoke takes a backup through `/api/admin/backup`, then the workflow
  restores it into an empty Postgres database beside the live one and counts what came back.
- **the whole loop** — `apps/api/test/backup.test.ts` backs up one instance, restores it into a
  second empty one, and checks that the person signs in, the channel's message is there, the file
  is beside it, and a vault-encrypted credential still decrypts.

## What is not here yet

Backups to S3 rather than a local directory, a copy of members' homes, encryption of the backup itself,
and a restore that merges rather than replaces. Uploaded files are not kept in a bucket either: they are
in `PERCH_FILES_DIR`, on this host, so copy the backups off it. The retention is a
count, not a policy: seven directories, not "a daily for a week and a monthly for a year".

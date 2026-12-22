# @perch/jobs

## 0.1.1

### Patch Changes

- f53ea1e: Lifecycle fixes from the code audit (ADR-0165): two turns arriving together start one round, not
  two; a round that fails before it starts ends the session's "running" state instead of leaving it;
  a merge-queue landing the api never finished is failed and the queue moves on; a race is decided
  once even when its entrants finish together; the job worker's sleep leaks no abort listener; the
  event bus keeps a bounded number of replay buffers; projects a restart caught mid-setup are marked
  error at boot; a runner container just started is not idle-stopped on a stale last-seen time; a
  database backup walks each table in primary-key order; and `%` or `_` in a file search mean those
  characters.
- 5c84e9e: Backups, the job queue and the laptop data directory no longer lose data quietly (ADR-0175).
  
  - Only one Perch opens a laptop data directory at a time: `perch dev`, `perch demo` and the desktop
    app hold `~/.perch/perch.lock`, and `perch backup`, `perch restore` and `perch doctor` refuse (doctor
    reports who holds it) instead of opening a database another process is writing.
  - `perch backup` writes the same format a team instance does, so a laptop backup restores into the
    compose stack and a team backup restores with `perch restore`. The vault key is left out unless
    `--include-key` or `PERCH_BACKUP_INCLUDE_KEY=on` asks for it; the manifest records its
    fingerprint, and backup directories are readable by their owner only.
  - A backup records the schema its rows came from: a backup from a newer Perch is refused, and an
    older one is loaded at its own schema and migrated forward so data migrations apply. The team
    `restore` command now runs before the api boots, into a database nothing has migrated yet.
  - Bot schedules come back with a restore. Large tables are dumped by key instead of by offset, a
    full disk ends a backup with its error instead of hanging it, and a failure to prune an old backup
    no longer deletes the new one.
  - A nightly job that fails every retry runs again the next night, a night missed while the instance
    was off runs when it comes back, and a database blip no longer ends the worker process.
  - A workspace or project has exactly one policy document, even when two saves race; duplicates
    left by earlier races are removed (the newest is kept).
  - A reindex drops the chunks of files deleted since the last one.
  - A closing laptop database waits at most five seconds for a wedged query.
- Updated dependencies [f53ea1e]
- Updated dependencies [c9c5b2b]
- Updated dependencies [5c84e9e]
- Updated dependencies [037ce1b]
  - @perch/db@0.2.1

## 0.1.0

### Minor Changes

- c2a9d67: A bot's schedule now means the hour you meant. `timezone: Europe/London` on a bot reads
  `0 9 * * 1-5` as nine in the morning there, and follows it across a daylight-saving change; a zone
  name that does not exist is refused when the bot is saved. A firing Perch was down for runs late by
  default, up to an hour, and a bot whose message only makes sense on time can say `catch_up: false`.
  And a new schedules endpoint says, for each one, when it next fires and when it last did.

### Patch Changes

- Updated dependencies [82cb101]
- Updated dependencies [b579c03]
- Updated dependencies [f519b64]
- Updated dependencies [31b4dba]
- Updated dependencies [fe0a09f]
- Updated dependencies [c3fe0bd]
- Updated dependencies [5549cfd]
- Updated dependencies [a5fe8a8]
- Updated dependencies [7ccdff3]
- Updated dependencies [714f396]
- Updated dependencies [cf4673b]
- Updated dependencies [3ba2508]
- Updated dependencies [00f1986]
- Updated dependencies [c2a9d67]
- Updated dependencies [3fdf6c1]
- Updated dependencies [53b90b0]
- Updated dependencies [4c68089]
- Updated dependencies [50d8ab9]
- Updated dependencies [fd812c8]
  - @perch/db@0.2.0

## 0.0.2

### Patch Changes

- Updated dependencies [378589c]
- Updated dependencies [9246f90]
- Updated dependencies [ea3b91b]
- Updated dependencies [ed9f649]
- Updated dependencies [347ce60]
- Updated dependencies [9c29082]
- Updated dependencies [3318f0e]
- Updated dependencies [7ffcb04]
- Updated dependencies [2918dc6]
- Updated dependencies [a837eea]
- Updated dependencies [3417ea3]
- Updated dependencies [f39b87d]
- Updated dependencies [0985050]
- Updated dependencies [f3aefb9]
- Updated dependencies [eb5cdaa]
- Updated dependencies [52af50e]
- Updated dependencies [8d7d282]
- Updated dependencies [9b25388]
- Updated dependencies [3764521]
- Updated dependencies [cc5c90d]
- Updated dependencies [365bdc5]
- Updated dependencies [a438fc6]
  - @perch/db@0.1.0

## 0.0.1

### Patch Changes

- 027121b: Core packages: the spec §7 contracts as Zod (bus event catalog, WS protocol, runner JSON-RPC, EngineEvent, error shape); an in-process bus with per-topic replay; a Postgres job queue with SKIP LOCKED claims, backoff, cron, and crash recovery; envelope encryption with rotation. Adds the jobs table (migration 0002).
- 833ab7d: The jobs worker no longer crashes at boot in team mode: the claim query binds its timestamps through the
  column encoders instead of interpolating Dates into a raw sql template, which postgres.js could not
  serialize under drizzle's transparent timestamp serializers. The queue suite now runs on Postgres as
  well as PGlite in CI.
- Updated dependencies [027121b]
- Updated dependencies [85b6bb8]
- Updated dependencies [45c4eee]
- Updated dependencies [eaa6104]
- Updated dependencies [e05fb7a]
- Updated dependencies [62de53e]
  - @perch/db@0.0.1

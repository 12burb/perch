# @perch/desktop

## 0.1.4

### Patch Changes

- Updated dependencies [4cec6ec]
  - @perch/cli@0.4.0

## 0.1.3

### Patch Changes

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
- Updated dependencies [cc9db85]
- Updated dependencies [2f4ee8e]
- Updated dependencies [1935c72]
- Updated dependencies [0e5b7fc]
- Updated dependencies [e5f4596]
- Updated dependencies [bdeab5b]
- Updated dependencies [80a86a5]
- Updated dependencies [4e04102]
- Updated dependencies [005c474]
- Updated dependencies [7b12adc]
- Updated dependencies [5c84e9e]
- Updated dependencies [fb62a04]
- Updated dependencies [5a44b57]
- Updated dependencies [674fbe1]
- Updated dependencies [4d0e31b]
  - @perch/cli@0.3.1

## 0.1.2

### Patch Changes

- Updated dependencies [03efd44]
- Updated dependencies [f519b64]
- Updated dependencies [8362875]
- Updated dependencies [e0fa6ce]
- Updated dependencies [1d5af02]
- Updated dependencies [7ccdff3]
- Updated dependencies [818fb81]
  - @perch/cli@0.3.0

## 0.1.1

### Patch Changes

- d003f3b: The desktop test suite no longer fails on Windows because the operating system was still holding a
  temp directory it had finished with.
- Updated dependencies [2285bef]
- Updated dependencies [de84546]
- Updated dependencies [fe9fbdd]
- Updated dependencies [f3aefb9]
- Updated dependencies [0d33a89]
  - @perch/cli@0.2.0

## 0.1.0

### Minor Changes

- The first downloadable release: `perch` binaries for Linux (x64, arm64), macOS (arm64, x64), and Windows
  (x64) with the web app embedded, and the `perch-desktop` app for Linux, macOS, and Windows, all built and
  attached to the GitHub release by the release workflow.

### Patch Changes

- bb09a5c: The Perch desktop app: `perch-desktop` runs laptop mode (api, web, and the in-process runner on PGlite
  under `~/.perch`) in a native window on macOS, Windows, and Linux, on a fixed localhost port so sign-ins
  survive restarts, attaches to a Perch already running there, and opens a team instance with `--url`.
  `perch dev` now shares its boot with the app (`@perch/cli/laptop`).
- Updated dependencies [b7d9c3a]
- Updated dependencies [ae3e4ab]
- Updated dependencies [bb09a5c]
- Updated dependencies
- Updated dependencies [45c4eee]
- Updated dependencies [3ab9ae7]
  - @perch/cli@0.1.0

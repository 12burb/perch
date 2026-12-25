# @perch/cli

## 0.4.0

### Minor Changes

- 4cec6ec: Perch in one container: `docker run -p 127.0.0.1:7372:7372 -v perch-data:/data ghcr.io/12burb/perch`
  is the whole of laptop mode with the agent CLIs in it (docs/docker.md). A data directory is now
  refused to a second Perch even when the first runs in another container, a stop during the very first
  start no longer leaves half a database, and "in use" is one line instead of a stack trace. Hermes in
  the images comes with the fixed versions of PyJWT, certifi and Pillow, Node in the runner image is
  root's, and better-auth is 1.7.32. On a laptop with a `--public-url`, agents now reach their
  connections through Perch's own port.

### Patch Changes

- Code bots run, and pattern triggers match, in the downloaded binary and the desktop app: the engine
  they run in was not packed into them. `perch doctor` says whether it is there.
- Updated dependencies [4cec6ec]
  - @perch/api@0.4.0

## 0.3.1

### Patch Changes

- An option a command does not have (`perch dev --foo`) is named in one line, with where to look, and
  exits 2 instead of printing a stack trace.
- cc9db85: The Docker Compose quickstart in the README now says to set `POSTGRES_PASSWORD` as well, and the
  compose file refuses to start with a clear message when it is empty, instead of leaving postgres
  exiting on start and the api waiting on it. `perch init` already writes a generated password, so
  deployments it made are unaffected.
- 2f4ee8e: `perch --version` (and `-v`, and `perch version`) says the version the binary was built as, instead
  of "unknown command" — which is what the first thing anyone types at a freshly downloaded executable
  used to get. `perch doctor` no longer reports the web app missing from a binary that has it embedded
  and is serving it: it says how many files it is carrying.
- 1935c72: Homebrew works now, without waiting for a tap repository: `Formula/perch.rb` lives in this
  repository, so `brew tap 12burb/perch https://github.com/12burb/perch && brew install
  12burb/perch/perch` installs the signed release binary. The release workflow refreshes it — and
  `flake.nix` — on the default branch, and a test holds the two to the same version and the same
  checksums so one cannot be updated without the other.
- 0e5b7fc: `perch init --force` keeps an existing deployment's `PERCH_MASTER_KEY` and `POSTGRES_PASSWORD` and
  leaves the old file as `.env.old`. It used to write new ones over them, after which no stored
  credential could be decrypted and the api could not sign in to its own database.
- e5f4596: `nix run github:12burb/perch` works: there is a `flake.nix` at the root of the repository now,
  generated from the newest release's own checksums and refreshed by the release workflow. The install
  docs also say which of the other package-manager lanes actually work today — Homebrew, winget, the
  AUR and npm all ship a generated manifest each release, but none of them is published to its
  registry yet, and `docs/install.md` no longer reads as though they are.
- bdeab5b: `nix run github:12burb/perch` starts Perch rather than a bare Bun: nix stripped the downloaded
  binary, which cuts Perch off the runtime it is appended to. The AUR package's recipe is told not to
  strip either, and the package manifests name the license the repository is under, AGPL-3.0-only.
- 80a86a5: Laptop mode recovers from a damaged copy of its database extensions in the temporary directory,
  instead of failing every start until somebody deletes it, and a new release never picks up an older
  one's copy.
- 4e04102: `perch upgrade` refuses to run from the npm package or a checkout instead of replacing the Bun
  binary it is running on, and says how to upgrade that install; the npm bundle carries the version
  it was built as, so `npx perch-dev version` answers and `perch upgrade --check` compares against
  it; `perch init` pins images to the compiled version first. In the release: npm publish runs
  before the flake and formula refresh (which rebases and retries), the docs site's deploy is
  started explicitly (a release made with `GITHUB_TOKEN` starts no workflow by itself), and the
  flake patches the binary's ELF interpreter so `nix run` works on NixOS too.
- 005c474: A `perch restore` that fails on a damaged backup leaves a fresh data directory fresh, rather than
  with a half-loaded database that `perch dev` would open and a second restore would refuse to
  replace.
- 7b12adc: The request edge is stricter (ADR-0172).
  
  - An api token keeps its scopes and workspace binding on every route. It can no longer mint
    tokens, which takes a signed-in session. A bound token lists only its own workspace and sees only
    that workspace's inbox. Account-wide and instance-wide changes (profile, tokens, new workspaces,
    the admin pages) take a session or an unbound `admin` token.
  - A write or WebSocket upgrade authenticated by the session cookie must come from Perch's own
    origin. A same-site preview page can no longer act as the person viewing it. A JSON route that
    gets a body of another media type answers 415 in the usual error shape instead of 500.
  - Requests addressed to a host name the instance does not answer to are refused, which protects
    laptop and private-network instances from DNS rebinding. Extra names go in `PERCH_ALLOWED_HOSTS`.
  - `X-Forwarded-For` is believed only from trusted proxies (`PERCH_TRUSTED_PROXIES`; loopback
    always, `caddy` in the compose file). Audit addresses and sign-in rate limits can no longer be
    spoofed.
  - First-run setup is claimed atomically: of two concurrent wizards, one wins and the other gets 409.
  - A workspace can no longer remove the instance's shared runner.
  - Invite and password-reset mail is sent over `PERCH_SMTP_URL` (with `PERCH_SMTP_FROM`). The
    links, which carry tokens, are never logged, and neither is a token in a request path.
  - Log redaction now works at any depth and on camelCase names. `PERCH_LOG_PRETTY=on` works in the
    published image and the compiled binary instead of crashing it.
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
- fb62a04: A hosted runner no longer runs everything as one user. The runner agent runs as root and every
  process it starts runs as the member it is for — a uid of their own, stable across restarts, with a
  home only they can read — or, for version probes and the screenshot browser, as an unprivileged
  shared uid; git holding a connection token or deploy key runs as an account of its own. What the
  runner reads and writes for a member it does with that member's file permissions. Projects stay
  shared: group-writable, setgid, one checkout per workspace. No child can read the runner's connect
  token out of `/proc` any more; a local runner (`perch runner connect`) makes itself non-dumpable
  on Linux for the same reason. The nightly project backup leaves out, and logs, files a member made
  private instead of failing.
- 5a44b57: A runner no longer gives up on an api that is only down. `perch runner connect` and hosted runners
  counted every failed reconnect as a refused token, so an api restart or upgrade longer than about
  seven seconds disconnected the machine for good, with nothing said. After its first registration a
  runner now stops only when the api answers 401 or 403 to its token, says so, and exits with code 1;
  a socket dropped in the middle of registering is retried.
- 674fbe1: Team mode's supervisor can open the Docker socket on a stock Docker Engine, so hosted runners
  start. It ran as uid 1000 against a socket only root and the docker group may open, exited with
  EACCES and restarted for ever; the compose service now joins the socket's own group when it starts
  (ADR-0179). An existing deployment has to take the new `supervisor` section of
  deploy/docker-compose.yml.
- 4d0e31b: `perch upgrade` no longer replaces a pre-release with the older full release: it says the version
  here is newer, and `--force` still installs the other.
- Updated dependencies [049baf5]
- Updated dependencies [df2dafa]
- Updated dependencies [cf9ecaa]
- Updated dependencies [fd294ac]
- Updated dependencies [08720c8]
- Updated dependencies [48c689b]
- Updated dependencies [f402b41]
- Updated dependencies [b768931]
- Updated dependencies [d15e39f]
- Updated dependencies [418ce44]
- Updated dependencies [6697e88]
- Updated dependencies [2972146]
- Updated dependencies [dbaaaa6]
- Updated dependencies [5ee0528]
- Updated dependencies [ed1aa95]
- Updated dependencies [ca74722]
- Updated dependencies [f2cb58e]
- Updated dependencies [e0d4c59]
- Updated dependencies [55cf53c]
- Updated dependencies [6c53ebb]
- Updated dependencies [96ef352]
- Updated dependencies [00816e3]
- Updated dependencies [3d1a584]
- Updated dependencies [ee862f1]
- Updated dependencies [172856b]
- Updated dependencies [f53ea1e]
- Updated dependencies [c3b5050]
- Updated dependencies [050558e]
- Updated dependencies [59a79de]
- Updated dependencies [a17ac21]
- Updated dependencies [049baf5]
- Updated dependencies [ba44eb8]
- Updated dependencies [738b421]
- Updated dependencies [8606497]
- Updated dependencies [39f51d4]
- Updated dependencies [8929a4d]
- Updated dependencies [80790a7]
- Updated dependencies [0a11b5f]
- Updated dependencies [def50c0]
- Updated dependencies [7b12adc]
- Updated dependencies [5123a44]
- Updated dependencies [090b090]
- Updated dependencies [c9c5b2b]
- Updated dependencies [5c84e9e]
- Updated dependencies [9a1b3b0]
- Updated dependencies [b0c2f8d]
- Updated dependencies [cdd0741]
- Updated dependencies [bc5da50]
- Updated dependencies [04f719e]
- Updated dependencies [4a385b5]
- Updated dependencies [28a7a11]
- Updated dependencies [0302384]
- Updated dependencies [ed39428]
- Updated dependencies [aca7e1e]
- Updated dependencies [9abb4d0]
- Updated dependencies [33a2a69]
- Updated dependencies [fb62a04]
- Updated dependencies [cb3d21a]
- Updated dependencies [0674d62]
- Updated dependencies [4a564a7]
- Updated dependencies [d6c9ba0]
- Updated dependencies [340bd28]
- Updated dependencies [5885a34]
- Updated dependencies [fef1f63]
- Updated dependencies [d5307c9]
- Updated dependencies [5a44b57]
- Updated dependencies [1182339]
- Updated dependencies [5c9ea2d]
- Updated dependencies [037ce1b]
- Updated dependencies [5697f7d]
- Updated dependencies [d8eda79]
- Updated dependencies [f6ce907]
- Updated dependencies [674fbe1]
- Updated dependencies [6189531]
- Updated dependencies [76d99c0]
- Updated dependencies [1afe1a7]
- Updated dependencies [8744c83]
- Updated dependencies [2bde2d5]
- Updated dependencies [711eca3]
- Updated dependencies [6844583]
- Updated dependencies [10f1697]
- Updated dependencies [bad6387]
- Updated dependencies [b227e63]
  - @perch/api@0.3.1
  - @perch/runner@0.2.1
  - @perch/db@0.2.1
  - @perch/connect@0.2.1

## 0.3.0

### Minor Changes

- f519b64: Backups you can trust. A Perch now takes one on a schedule — `PERCH_BACKUP_DIR` turns it on,
  `PERCH_BACKUP_CRON` says when, `PERCH_BACKUP_KEEP` says how many to keep — and `/api/admin/backup`
  takes one now and lists what is there. A backup is a directory: the database as a gzipped
  JSON-lines dump, the files beside it, the project volumes added by the supervisor, and a manifest.
  
  The dump is Perch's own format rather than `pg_dump` or PGlite's data directory, so **a laptop
  backup restores into a team instance on Postgres, and back**. Restoring is "migrate, then load",
  which also means a backup restores into a later Perch:
  
  ```sh
  docker compose exec api bun apps/api/src/index.ts backup
  docker compose exec -e DATABASE_URL=…/perch_restore api bun apps/api/src/index.ts restore /data/backups/<id>
  perch backup ./today && perch restore ./today --portable
  ```
  
  The vault key is **not** in a backup unless you ask (`PERCH_BACKUP_INCLUDE_KEY=on`): its
  fingerprint is, so a restore says plainly whether the key you have is the key those rows were
  encrypted with. Restoring into an instance that already has rows is refused rather than merged.
  
  CI restores a backup on every push, in both modes — laptop on Linux, macOS and Windows, and team
  into an empty Postgres database beside the live one.
- 8362875: Connectors are files. Point `PERCH_CONNECTORS_DIR` at a directory of `<id>/manifest.yaml` and those
  providers appear in Connections at the next boot, with the paste lane, the sign-in lane, the test
  call, the MCP server and the webhook scheme all read off the file — a connector can now be added,
  or a broken built-in one corrected, without a fork and without waiting for a release.
  
  Six more ship in the box: Slack, Stripe, Linear, Notion, Sentry and Discord, alongside GitHub,
  Vercel, Supabase and Clerk. Making them work meant the manifest could say more: `token_scheme: raw`
  for a provider that wants the token without `Bearer` in front of it, `headers:` for one that needs
  its own on every call, and `webhook.timestamp_prefix` for Stripe's `t=<ts>,v1=<hex>`, where the
  signed timestamp rides inside the signature header. `webhook.id_header` and `event_header` are now
  optional, because a provider that puts neither in a header — Slack, Stripe — is normal.
  
  `perch connectors check <dir>` is the harness. It parses a manifest and then exercises what it
  claims: a delivery signed by its own scheme must verify, the same delivery with a byte changed must
  not, and somebody else's secret must not. It says when a lane does not add up, and it says out loud
  when a provider signs nothing at all, which three of them really do. Every connector in this repo
  goes through it in CI.
  
  OAuth tokens now refresh. A connection whose access token expires within the next minute is swapped
  before the call that needed it goes out, on the same app it was made with; one nobody is using is
  left alone. A refresh the provider refuses marks the connection Not accepted rather than failing a
  moment later with something less useful.
- 1d5af02: Install anywhere, and upgrade in place. `curl -fsSL .../install.sh | sh` on macOS and Linux, `irm
  .../install.ps1 | iex` on Windows: one binary, on your PATH, in a few seconds. `perch upgrade`
  replaces the binary that is running it with the newest release — `--check` to look first, `--force`
  to reinstall the version already there.
  
  Nothing is installed that the release did not vouch for. The download must match the release's own
  `SHA256SUMS`, and those checksums are now signed by the release workflow with cosign (keyless,
  Sigstore): the signature is verified when cosign is on the machine, and
  `PERCH_REQUIRE_SIGNATURE=1` (or `perch upgrade --require-signature`) refuses an install that cannot
  be checked that far. A tampered binary installs nothing at all and leaves the Perch you had.
  
  Every release also publishes the package-manager manifests, generated from that release's own
  checksums so they cannot drift from what was built: a Homebrew formula, the three winget files, an
  AUR `PKGBUILD` and a nix `flake.nix`. `docs/install.md` has the lot, including how to check a
  download by hand.
- 7ccdff3: Starter stacks, one-click projects, and a Perch that starts with something in it.
  
  `templates/` now holds four starter stacks — a Bun API, a Next.js app, a FastAPI service and a
  static site — served at `GET /api/templates` and pickable from Code mode's New project form.
  Choosing one makes a project that arrives with the stack's files and its own `.perch/project.json`
  already read, so Perch knows the run commands and the preview's port before you touch anything.
  
  The Preview tab can now start it: **Start** runs the project's own `preview.command` on its runner,
  waits for the port, and shows the tail of the dev server's output if it does not come up. **Stop**
  takes it down, along with everything it started.
  
  A fresh instance no longer opens on a set of empty states: `PERCH_DEMO_WORKSPACE` (on by default)
  seeds the first workspace with three channels, two bots and a project from a starter stack just
  after the setup wizard, and `perch demo` does the whole thing in one command on a laptop.

### Patch Changes

- 03efd44: Security scanning: the runner image's findings are tracked, not silenced.
  
  The new scan of the runner image found four HIGH advisories, all inside the agent CLIs that image
  pins — `brace-expansion`, `ip-address` and `tar`, none of them something Perch depends on, and all
  four CLIs already at their newest published version. `.trivyignore.yaml` accepts them one at a
  time, each scoped to the tree it was found in, each with a reason, and each with a date it comes
  back. `docs/security.md` carries the same list in prose, and the disclosure drill fails if an entry
  loses its reason or its date passes.
- e0fa6ce: The demo workspace no longer starts a dev server behind the setup wizard.
  
  Seeding a project is one thing; leaving a process listening on a port nobody asked about, as part of
  finishing a wizard, is another — and on Windows it outlived the instance that started it. The seed
  now creates the project and stops there, and the welcome message says which button starts it.
  `perch demo`, where somebody did ask to see a preview running, still starts one.
  
  The runner also closes its own copy of the dev server's log handle after handing it to the child: it
  had no use for it, and on Windows it was enough to make the project's directory undeletable.
- 818fb81: Security: a scan that runs when nobody has pushed, an SBOM for the binaries, and a disclosure drill
  that is a test.
  
  A daily `security.yml` runs Trivy over every lockfile in the repository and over the published
  images — the advisory published a week after a dependency was merged is the one a per-push scan
  cannot catch. CI now scans the runner image as well as the api image, in the job that already
  builds it.
  
  Each release carries `sbom-perch-<version>.spdx.json`, an SPDX bill of materials for the source the
  binaries were built from. It is listed in `SHA256SUMS`, so the existing cosign signature covers it:
  a tampered SBOM fails the same check a tampered binary does.
  
  `docs/security.md` is the disclosure drill, and `bun run drill` walks it: the private reporting
  path, the clock, the scans, the signature, the SBOMs and the tamper tests are all asserted on every
  `bun run check`, so none of them can quietly disappear.
- Updated dependencies [82cb101]
- Updated dependencies [ab5b891]
- Updated dependencies [4c5251d]
- Updated dependencies [5f1a486]
- Updated dependencies [b579c03]
- Updated dependencies [f519b64]
- Updated dependencies [0939d63]
- Updated dependencies [1235207]
- Updated dependencies [31b4dba]
- Updated dependencies [8362875]
- Updated dependencies [e0fa6ce]
- Updated dependencies [df6e9aa]
- Updated dependencies [d2ea19a]
- Updated dependencies [57eb0aa]
- Updated dependencies [6c38559]
- Updated dependencies [602fa1f]
- Updated dependencies [5b807c8]
- Updated dependencies [fe0a09f]
- Updated dependencies [c3fe0bd]
- Updated dependencies [abed13a]
- Updated dependencies [1762cca]
- Updated dependencies [5549cfd]
- Updated dependencies [10caeec]
- Updated dependencies [a5fe8a8]
- Updated dependencies [7ccdff3]
- Updated dependencies [714f396]
- Updated dependencies [4c77c5f]
- Updated dependencies [cf4673b]
- Updated dependencies [3ae0e07]
- Updated dependencies [0f0e198]
- Updated dependencies [e367481]
- Updated dependencies [3ba2508]
- Updated dependencies [00f1986]
- Updated dependencies [925ac47]
- Updated dependencies [c2a9d67]
- Updated dependencies [fe75ba9]
- Updated dependencies [3fdf6c1]
- Updated dependencies [53b90b0]
- Updated dependencies [4c68089]
- Updated dependencies [3256729]
- Updated dependencies [50d8ab9]
- Updated dependencies [fd812c8]
- Updated dependencies [6b96260]
  - @perch/api@0.3.0
  - @perch/db@0.2.0
  - @perch/runner@0.2.0
  - @perch/connect@0.2.0

## 0.2.0

### Minor Changes

- de84546: Local runners: the Environments page lists a workspace's runners with live status, "Connect a machine"
  mints a connect token shown once inside the `perch runner connect` command, owners and admins remove
  runners, and `perch runner connect <url> --token …` joins a machine as one of your environments.
- fe9fbdd: Watch a project run. Every port a project's runner is serving now appears in Code mode's Previews
  sidebar and opens in a Preview tab beside the editor (⌘⇧P): an address bar, back and forward,
  reload, viewport presets with rotate, and a link out to a real tab. HMR passes straight through, so
  a Vite app hot-reloads inside the tab with no configuration when the instance has a preview domain.
  Share mints an expiring, revocable link that opens the preview for someone with no Perch account,
  and shows the dev server's own page — never an injected inspector.

### Patch Changes

- 2285bef: Laptop mode is held to the same standard as the server. A new test drives a real `perch dev` through
  everything Phase 1 built — projects, files, git and a written commit message, a session with a
  permission and its diff, ⌘K, a brain, a connection, the MCP gateway, a preview with a share link,
  and a terminal — on Linux, macOS, and Windows, so a feature cannot quietly work only with Docker.
- f3aefb9: Projects: create one empty, upload files into one, or clone a repository (public, with an access
  token, or with the workspace's SSH deploy key) from Code mode or the API; the directory is set up on
  a runner, `.perch/project.json` is validated and applied, `devcontainer.json` is read and its
  `postCreateCommand` runs, and the row's status updates live.
- 0d33a89: Runners answer the fs (list, read, write, stat, ripgrep-backed search), git (status, diff, commit,
  push, branch, worktrees), ports, and exec methods, every call through a policy hook with built-in
  rules (destructive commands, publishes, force pushes, git internals, exec confined to the projects
  root); the Environments list shows each runner's listening ports and the api answers them live.
- Updated dependencies [378589c]
- Updated dependencies [9246f90]
- Updated dependencies [ea3b91b]
- Updated dependencies [ed9f649]
- Updated dependencies [347ce60]
- Updated dependencies [d11b588]
- Updated dependencies [d711cbc]
- Updated dependencies [1647095]
- Updated dependencies [3af96e8]
- Updated dependencies [9c29082]
- Updated dependencies [d02fde9]
- Updated dependencies [d6528a4]
- Updated dependencies [3318f0e]
- Updated dependencies [b144df4]
- Updated dependencies [df9ec50]
- Updated dependencies [7ffcb04]
- Updated dependencies [fa24434]
- Updated dependencies [2918dc6]
- Updated dependencies [e5c8bd7]
- Updated dependencies [a837eea]
- Updated dependencies [a451282]
- Updated dependencies [3417ea3]
- Updated dependencies [de84546]
- Updated dependencies [fb30b24]
- Updated dependencies [7fd4a59]
- Updated dependencies [f39b87d]
- Updated dependencies [76ae435]
- Updated dependencies [e940d4f]
- Updated dependencies [0985050]
- Updated dependencies [fe9fbdd]
- Updated dependencies [5f61320]
- Updated dependencies [c4e921c]
- Updated dependencies [f3aefb9]
- Updated dependencies [eb5cdaa]
- Updated dependencies [52af50e]
- Updated dependencies [8d7d282]
- Updated dependencies [ea81bde]
- Updated dependencies [0d33a89]
- Updated dependencies [9b25388]
- Updated dependencies [bb1f0e5]
- Updated dependencies [3764521]
- Updated dependencies [cc5c90d]
- Updated dependencies [365bdc5]
- Updated dependencies [a438fc6]
- Updated dependencies [f0ff645]
- Updated dependencies [6cc4171]
  - @perch/runner@0.1.0
  - @perch/api@0.2.0
  - @perch/db@0.1.0

## 0.1.0

### Minor Changes

- The first downloadable release: `perch` binaries for Linux (x64, arm64), macOS (arm64, x64), and Windows
  (x64) with the web app embedded, and the `perch-desktop` app for Linux, macOS, and Windows, all built and
  attached to the GitHub release by the release workflow.

### Patch Changes

- b7d9c3a: CI and releases (task 0.15): the pull-request pipeline (Biome, typecheck, unit tests on PGlite and
  Postgres, SDK drift, perf budgets, component tests with axe, Playwright from the setup wizard, the
  laptop smoke on Linux/macOS/Windows, the compose smoke with Trivy), weekly CodeQL, the changesets
  version pull request, and the tag release: multi-arch images on GHCR signed with cosign with attested
  SBOMs, perch binaries per platform with the web app embedded, and the `perch-dev` npm package.
- ae3e4ab: Deploy (task 0.13): `deploy/Dockerfile.api` (Bun runtime, Vite build under Node, non-root, `api | worker |
  supervisor`), `deploy/Dockerfile.runner` (the Ubuntu 24.04 runner base), `deploy/Dockerfile.caddy`
  (Caddy with a DNS-challenge module), the pinned `docker-compose.yml` with the `local` and `tunnel`
  profiles, the Caddyfiles, `.env.example`, `perch init` (writes `.env` with generated secrets, the compose
  file, and the Caddyfile), and the setup wizard: `POST /api/setup` creates the admin, the first workspace,
  confirms `PERCH_PUBLIC_URL`, records the telemetry choice, and sign-ups stay closed until it has run.
- bb09a5c: The Perch desktop app: `perch-desktop` runs laptop mode (api, web, and the in-process runner on PGlite
  under `~/.perch`) in a native window on macOS, Windows, and Linux, on a fixed localhost port so sign-ins
  survive restarts, attaches to a Perch already running there, and opens a team instance with `--url`.
  `perch dev` now shares its boot with the app (`@perch/cli/laptop`).
- 45c4eee: Laptop mode (task 0.14): `perch dev` runs the api, the web app, and an in-process runner on PGlite under
  `~/.perch`; `perch doctor` checks the machine and the data directory; `perch backup` and `perch restore`
  round-trip the PGlite data, files, and master key as a backup directory. `RunnerLink` in `@perch/events`
  and the api's runner registry (`GET /api/health` now reports `checks.runners` and `mode`) are the seam
  the hosted and local runners plug into next.
- 3ab9ae7: Scaffold the monorepo: Bun workspaces, Turborepo, Biome, strict TypeScript, Changesets, Renovate, PR and issue templates, the AGPL-3.0 / MIT license split, and repository invariant tests.
- Updated dependencies [5f7bace]
- Updated dependencies [803f280]
- Updated dependencies [9d8ca25]
- Updated dependencies [ed5ab78]
- Updated dependencies [b7d9c3a]
- Updated dependencies [027121b]
- Updated dependencies [85b6bb8]
- Updated dependencies [ae3e4ab]
- Updated dependencies
- Updated dependencies [b55c1a4]
- Updated dependencies [833ab7d]
- Updated dependencies [45c4eee]
- Updated dependencies [eaa6104]
- Updated dependencies [e05fb7a]
- Updated dependencies [3ab9ae7]
- Updated dependencies [62de53e]
- Updated dependencies [1d93dfb]
  - @perch/api@0.1.0
  - @perch/vault@0.0.1
  - @perch/db@0.0.1
  - @perch/runner@0.0.1

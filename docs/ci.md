# CI and releases

Spec §8. Everything runs on GitHub Actions; nothing needs a secret except the optional npm publish.

## On every pull request and push to main (`ci.yml`)

| Job | What |
|---|---|
| `check` | `bun install --frozen-lockfile`, Biome, typecheck, `bun run test` (one `bun test` process per workspace, ADR-0168) on PGlite **and** a `pgvector/pgvector` service container (`PERCH_TEST_DATABASE_URL`), then the SDK drift check (`bun run sdk:generate && git diff --exit-code`) |
| `e2e` | web build, `bun run perf` (bundle and WS envelope budgets), `bun run ct` (component tests with axe), `bun run e2e` from the setup wizard with axe on every page; reports uploaded on failure |

`bun run e2e` runs every spec at a desktop and a phone viewport, and then Phase 1's exit criterion
(`e2e/phase1.e2e.ts`) four more times — `phase1-key`, `phase1-ollama`, `phase1-opencode`,
`phase1-acp` — which is one loop (clone via GitHub → ask for a change → watch it in Preview from a
phone → review the diff → commit → pull request) on a key, on Ollama, through OpenCode, and through
ACP. `scripts/e2e-server.ts` starts what each lane talks to: a stand-in GitHub per lane, an
OpenAI-shaped provider, a real Vite dev server, and a stand-in `opencode serve`; where each one
ended up is written to `E2E_MANIFEST` (ADR-0089). Run one with
`bunx playwright test --project=phase1-opencode`.

`e2e/live-session.e2e.ts` runs once, on a Perch of its own: it starts `perch dev` on a temporary data
directory, drives a person's first day through the UI (the wizard, a channel, a bot, an agent), stops
the server with Ctrl-C, starts it again on the same directory and reads everything back, on a laptop
and on a phone. Its pictures are the run's `live-session-screenshots` artifact, green or red.

`e2e/preview-origin.e2e.ts` runs a Perch of its own too, one without a preview domain, because that is
where previews are in path mode: a real Vite page tries to reach the viewer's Perch from the Preview
tab, and gets nothing.
| `laptop-smoke` | Linux, macOS, Windows: `bun test apps/cli apps/runner` — `perch dev` on PGlite with the in-process runner, doctor, backup, restore, and the compiled binary serving the embedded web app; then `bun test apps/desktop` (a real window on laptop mode, under xvfb on Linux, `PERCH_DESKTOP_NATIVE=1`) and the desktop binary's `--check` |
| `docs-site` | `bun scripts/docs-site.ts` (every page, every link between them, the sidebar) and then the Astro Starlight build with its Pagefind search index; the built site is uploaded as an artifact (task 4.7) |
| `runner-agents` | builds the runner image's `agents` stage and checks that Codex, Claude Code, Gemini CLI and OpenCode each report the version `deploy/agents.json` pins, and that both ACP bridges are on PATH (task 4.6); then Trivy on that image, because the runner is the one that runs other people's code (task 4.9) |
| `reliability` | the published reliability bar (task 4.10): a hundred sessions at once, an upgrade with no data loss, and a runner killed mid-turn, each against the targets in `docs/reliability.md` |
| `one-container` | builds the one-container image (`deploy/Dockerfile.runner --target one`, ADR-0195) and runs it as [`docker.md`](docker.md) says, without a single capability: the setup wizard, a starter project with its preview, which is on the second port and refused on the first, and a shell in it (`scripts/container-smoke.ts`); a second container on the volume is refused; killed and stopped, it comes back with everything; then Trivy on it |
| `compose-smoke` | builds the api and caddy images, `perch init`, `docker compose up`, the supervisor reaching the Docker Engine, the setup wizard, a sign-in and the previews' own origin through Caddy (`scripts/compose-smoke.ts`), the backup and restore drill (a backup through `/api/admin/backup`, restored into an empty Postgres database beside the live one, task 4.4), then Trivy on the image and the repository (CRITICAL and HIGH, unfixed ignored) |
| `dco.yml` | `Signed-off-by` on every commit |
| `codeql.yml` | weekly CodeQL (security-and-quality) |
| `security.yml` | daily: Trivy over every lockfile in the repository and over the images this commit builds, with a fresh vulnerability database — the advisory published after a merge, which no per-push scan can catch (task 4.9, `docs/security.md`) |
| `changesets.yml` | manual: opens or refreshes a "Version Packages" pull request from the pending changesets (needs the "Allow GitHub Actions to create and approve pull requests" repository setting); the usual flow is `bun run version` on main and a Release run |

## On a tag `v<version>`, or a manual run with a version (`release.yml`)

Push a tag `v<version>`, or run the workflow by hand (Actions → Release → Run workflow) with the version
without the `v`: the tag is created at the chosen ref when it does not exist. Before either, run
`bun run version` and push the version bump.

1. `artifacts`: web build, SDK generation, `bun run build:cli` (binaries for linux x64/arm64, macOS arm64/x64, Windows x64 with the web app embedded; the `perch-dev` npm package), an SPDX SBOM of the source tree the binaries were built from (`sbom-perch-<version>.spdx.json`, task 4.9), `SHA256SUMS` over the binaries **and** that SBOM, a cosign keyless signature over those checksums (`SHA256SUMS.sig`, `SHA256SUMS.pem`), and the package-manager manifests `scripts/packaging.ts` generates from them (Homebrew formula, the three winget files, an AUR `PKGBUILD`, a nix `flake.nix`).
1b. `desktop`: one job per platform (ubuntu x64 and arm64, macOS arm64, Windows x64) builds `perch-desktop-<os>-<arch>` with `scripts/build-desktop.ts` (the macOS `.app` zip too), checks the native layer from the binary, and uploads checksums.
2. `image-builds`, then `images`: `perch-api`, `perch-runner`, `perch-caddy` and the one-container `perch` built for `linux/amd64` and `linux/arm64`, each on a machine of that kind, and named only once all of them are there; pushed to GHCR (`ghcr.io/<owner>/perch-<image>:<version>`, the last as `ghcr.io/<owner>/perch:<version>`, plus `<major>.<minor>` and `latest` for stable versions only), signed with cosign (keyless, Sigstore), with an SPDX SBOM attested and uploaded.
3. `publish`: the GitHub release (pre-release when the tag has a suffix such as `v0.2.0-rc.1`) with the binaries, the desktop apps, checksums and their signature, the packaging manifests, `openapi.json`, the docs site (`docs-site-<version>.tar.gz`), and SBOMs; `npm publish perch-dev` and `perch-bot-sdk` when the `NPM_TOKEN` secret is set and the `NPM_PUBLISH` variable is `on` (`--tag next` for pre-releases), before the flake and formula are refreshed on the default branch (that push rebases and retries, so a branch that moved meanwhile does not leave a release without its npm packages) — and the run's summary says which lanes it published to and which it did not.

4. `flake.nix` on the default branch is regenerated from that release's checksums and pushed, so
   `nix run github:12burb/perch` installs the release that just happened.

## The docs site (`docs.yml`)

CI builds the site on every push and every release attaches it as a tarball; publishing it to a URL
is `docs.yml`. It runs on every push to `main` that changes the docs, by hand (Actions → Docs site → Run
workflow), and from the release workflow once the release is out (a release made with the workflow's own
`GITHUB_TOKEN` starts no workflow by itself, so `release: published` alone would never fire).

It needs one repository setting and no secret: **Settings → Pages → Source: GitHub Actions**. Until then
its first job finds Pages off and the publishing job is skipped rather than failed, so neither a push nor
a release goes red over a site nobody has turned on. `DOCS_SITE` and `DOCS_BASE` override the URL when it is not
`https://<owner>.github.io/<repo>/`.

Verify an image: `cosign verify ghcr.io/12burb/perch-api:<version> --certificate-identity-regexp 'github.com/12burb/perch' --certificate-oidc-issuer https://token.actions.githubusercontent.com`.

Verify a binary: the installers and `perch upgrade` do it for you; by hand it is `cosign verify-blob`
over `SHA256SUMS` with the same identity ([`install.md`](install.md)).

## Budgets (`scripts/perf-budget.ts`)

| Budget | Value |
|---|---|
| initial JS + CSS (gzip) | 180 KB |
| app JS (gzip): the entry, its imports, and every route chunk the app splits off | 700 KB |
| on-demand packs JS (gzip): chunks a library loads lazily on its own (CodeMirror's ~40 grammars), one per file type opened | 480 KB |
| CSS (gzip) | 48 KB |
| one WS envelope (presence, typing, message.created, session.delta samples) | 1 KB |
| i18n fragments outside the entry chunk | 0 leaked |
| long lists that are neither virtualized nor capped | 0 |

The split comes from Vite's manifest (`apps/web/dist/.vite/manifest.json`, ADR-0072): static imports
always belong to the app; a dynamic import counts as the app's when its target is app code (a route
under `src/`) and as a pack when the target lives in `node_modules`. `bun run perf` prints the total
too, as information.

### Long lists

Ground rule 7 says every long list is virtualized. There is no number to measure for that, so the
audit keeps a register instead: `LIST_SURFACES` in `scripts/perf-budget.ts` names every list Perch
renders from server data and how it is kept short.

- **virtualized** — the file must render through `VirtualList` or its own `useVirtualizer`.
- **capped** — a named file must still contain the cap (`limit: 100`, `SIDEBAR_ROWS = 30`, …). Take
  the cap out and the audit says which one went.
- **bounded** — a reasoned exemption, in the register where a reviewer can see it: the editor's
  tabs, the drawer's tabs, a preview's ports. These grow with what one person did, not with the
  workspace.

A `.tsx` under `apps/web/src` or `packages/ui/src` that has its own scroll container and a `.map(`
and is *not* in the register fails the audit. That is the part that matters: a new screen with a
long list cannot get past CI without somebody writing down how it stays fast.

Three lists render in the page's own scroller, which the net does not see: the sidebar's projects,
the Projects table and the members table. They are capped by hand and registered like the rest
(ADR-0167).

### Strings

Every user-facing string goes through `t("key")` (AGENTS.md §5). `apps/web/test/strings.test.ts`
walks `apps/web/src` and `packages/ui/src` and fails on a literal `placeholder="…"` or
`aria-label="…"`, so a string a locale cannot replace never reaches a screen (ADR-0167).

## Pins

Actions are pinned to major tags today; Renovate (`helpers:pinGitHubActionDigests`) pins them to digests
in its first run. Images and toolchains are pinned in `docs/dependencies.md`.

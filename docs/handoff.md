# Handoff

Where the last session left the repository, what bit it, and what is next. Written for whoever
picks Perch up next, person or agent, whatever the model. Read it after `AGENTS.md` and before
`TASKS.md`; end your own session by updating it. Keep it short: the reasoning lives in the ADRs.

## Where things stand (2026-12-25)

- **v0.4.0 is the current release**, and every task in `TASKS.md` is checked. (v0.3.1 was versioned and
  never published: the Release workflow has to be run. v0.4.0 carries both.) Verify CI before trusting
  any line here:
  `curl -s https://api.github.com/repos/12burb/perch/commits/main/check-runs | jq '.check_runs[] | [.name, .conclusion]'`.
- **The code review is two-fifths landed.** The 2026-09-24 review produced 366 findings, and
  adversarial checks confirmed them. They were merged into 22 batches in three waves, where each
  wave's batches own disjoint files. Wave 1 (7 batches, 96 fixes, one finding refuted) and the
  runner isolation work landed at 96fe577: ADR-0170 (verified image downloads) through ADR-0178.
  **15 batches remain**: wave 2 (bots-runtime, model-and-mcp-gateway, policy-git-ship,
  realtime-membership, sessions-engines, preview-inspector, webhooks-and-spec-endpoints, web-chat,
  ci-release) and wave 3 (runner-ops, runner-trust-api, events-cards-background, deploy-config,
  web-work-settings, cli-laptop). Their ADR numbers are reserved in that order, ADR-0180 to
  ADR-0194.
- **A second audit landed before v0.3.1** (pull request 5): 78 fixes across the api, sessions, the
  runner, the CLI, deployment and the web app, with ADR-0179 (how the supervisor reaches the Docker
  socket). It worked from the code and not from the private plan, so some of the remaining batches'
  findings are already fixed: check each against `main` before writing it. A team deployment made
  before v0.3.1 has to take the new `supervisor` section of `deploy/docker-compose.yml`.
- **The plan for those batches is lost.** It listed unfixed security findings, so it was never
  committed, and the maintainer's copy and the session's are both gone (2026-12-24). What is left is
  the batch names above. To go on, review those areas again against `main`, where some of it is fixed
  already, and keep the new findings in `.review/`, which is gitignored: out of this public repository
  until each fix has landed.
- **Perch in one container** (D.2, ADR-0195): `deploy/Dockerfile.runner --target one`, published as
  `ghcr.io/12burb/perch` since v0.4.0. CI starts and uses it on x64 and arm64.
- **The scheduled scans are off.** GitHub disabled `security.yml` and `codeql.yml` after sixty days
  without a commit; the last scan ran on 2026-11-30. The maintainer turns them on again under Actions.
- **CI on 96fe577 had two red checks, fixed forward on 2026-09-30.** The Windows desktop smoke
  still read a `path` field that the request log no longer writes (ADR-0172 logs the route pattern
  instead). The daily image scan found brace-expansion and undici advisories in the npm that ships
  inside Node 24.21.0. Neither the newest Node 24 nor the newest npm carries the fixes yet, so
  these are dated exceptions in `.trivyignore.yaml` that return on 2026-10-17, along with the four
  earlier ones.
- **Standing directions from the maintainer**, still in force: work lands on `main` directly
  (ADR-0065) with the full local gate green before every push; a red `main` is fixed forward before
  anything else; there are no paid plans and never will be, anyone connects their own models
  (ADR-0064); a question gets an answer in chat, not a document; the first-touch deliverable is one
  downloadable binary per platform.
- **Bun stays.** The maintainer asked whether to keep Bun; the recommendation was to stay, because
  the single cross-compiled binary is the deliverable and Bun is not a thin layer here (181 test
  files on `bun:test`, 147 source files on `Bun.*`, 91 `Bun.serve` sites). No ADR was written
  because nothing changed. Leaving Bun would be a spec change (spec §1.1, plan §10.1): an ADR first,
  then a multi-week rewrite, with Node 24 the safer target and the binary story the cost.

## How to work here

1. One batch per branch in its own worktree (`git worktree add ../perch-work -b <branch> main`,
   then `bun install --frozen-lockfile` there); `main` stays clean for hotfixes.
2. `bun run gate` runs everything CI runs, in CI's order, about 35 minutes on four cores. It
   outlives most tool timeouts, so run it detached and poll:
   `(setsid nohup bash scripts/gate.sh > /tmp/gate.log 2>&1 &)` then
   `grep -n '^===\|exit=' /tmp/gate.log`. Do not run other heavy suites while its e2e step runs;
   the timing-sensitive specs flake under load and cost a 30-minute rerun.
3. Green gate → `git -C ../perch merge --ff-only <branch> && git push -u origin main`, then watch
   CI. The reliability bar and the runner-image job take about ten minutes each.
4. CI diagnosis without a browser: the check runs at
   `https://api.github.com/repos/12burb/perch/commits/<sha>/check-runs`, each one's annotations
   at `/repos/12burb/perch/check-runs/<id>/annotations`, and the job log through the GitHub API
   (`actions/jobs/<id>/logs`). That endpoint redirects to blob storage, which a cloud agent
   sandbox's proxy may refuse; the GitHub MCP tool `get_job_logs` returns the same text. A push to
   `main` cancels the run in progress for the previous commit, so a "cancelled" job is not a
   failure.
5. Commits: conventional subject, DCO sign-off (`git commit -s`), a body with what, why, the spec
   sections, the acceptance evidence (test names, or a command and its output) and the ADRs added.
   A changeset for every user-visible change; an ADR in `DECISIONS.md` for every choice the spec
   does not make.
6. Push once per integrated wave, not once per batch. Every push to `main` starts the full CI
   matrix (macOS, Windows, ARM, the images), and one gated push per wave is the same safety for a
   fraction of the runs.
7. On your own machine you need Bun 1.3.11, git and bash (on Windows, use Git Bash or WSL for the
   gate). Run `bunx playwright install chromium` once for the ct and e2e steps. Docker is needed
   only for the spikes and the image jobs, which run in CI anyway.

## What bit us, so it does not bite you

- A version bump is not a release. `chore(release)` only names it; `release.yml` has to be run with the
  version (Actions → Release, or `gh api … /dispatches`). v0.3.1 was missed that way.
- What works from source can be missing from the compiled binary: a package that reads a file from beside
  its own code finds nothing there. Import the file `with { type: "file" }` and have `perch doctor` ask
  for it, as `packages/bots/src/quickjs.ts` does.
- Do not build arm64 under QEMU: downloads time out at random (ADR-0195).
- Bun gives a process no environment at all when it cannot read the directory it starts in, and reads
  `bunfig.toml` and `.env` from there when it can. In a container, never start it in a volume.
- A pid read from a file means nothing across containers. What two containers share is the filesystem,
  so the lock has to be the kernel's (ADR-0195).
- A test container on `--network host` holds the port the tests think is free. Publish on another one.
- `git stash` is shared by every worktree of a repository. Two agents stashing in parallel
  worktrees picked up each other's work. Set work aside by committing it on your own branch.
- An agent running inside a Workflow must never be sent a message: the message resumes a second,
  independent copy of it in the same worktree. Stop the workflow instead.
- When a whole integrated series is cherry-picked again, git re-applies commits whose conflict
  resolution changed their patch. Pick the remaining commits one at a time.
- The request log line carries the route pattern (`route`, ADR-0172), not the path. The web app
  answers under `/*`, so a test that greps server logs must look for the route. Windows-only
  branches of the desktop tests run only in CI, which is why this showed there first.
- A test that commits with plain `git` must pass `-c user.name=… -c user.email=…`: CI runners have
  no identity, and the test passes on every laptop.
- On Windows a killed child holds its working directory for a moment. Await the exit before
  removing anything (the ACP and MCP hosts now do), and remove temp trees through
  `apps/runner/test/helpers/tmp.ts` (`removeTree`), which retries and never fails the run.
- On Windows `process.env` spells it `Path`; look the key up case-insensitively, as
  `apps/runner/test/env.test.ts` does.
- Every process the runner starts gets its environment from `childEnv()` (ADR-0160). A new spawn
  site that inherits `process.env` fails `env.test.ts`, on purpose.
- `bun test` at the root used to run all 180 files in one process, and PGlite ran out of memory
  once, late in the run. `bun run test` is one process per workspace now (ADR-0168); a repository
  invariant fails if a test file sits outside a workspace the runner walks.
- git 2.43 (the sandbox's) has no `--end-of-options` on `checkout`; the runner validates branch
  names instead (ADR-0164).
- `pkill -f` with a pattern that also matches your own shell's command line kills your own shell.
  Find pids with `ps -eo pid,args` and kill those.
- The perf audit's long-list net only sees a file with its own scroll container. A list rendered
  into the page's scroller has to be capped by hand and added to `LIST_SURFACES` in
  `scripts/perf-budget.ts` (ADR-0167).
- `bun install --frozen-lockfile` does not compare workspace versions in `bun.lock`. After
  `changeset version`, run `bun install` and commit the lock, or the next audit finds it stale.
- Playwright in a sandbox: `PLAYWRIGHT_CHROMIUM_EXECUTABLE` names the browser; the gate script
  finds the newest one under `/opt/pw-browsers` when the variable is unset.
- **`e2e/inspector.e2e.ts` fails in the `mobile` project on Chromium 159 and later, and the inspector
  is not what is broken.** Chromium's device emulation is. From 159 on,
  `Emulation.setDeviceMetricsOverride` with a scale factor other than 1 gives an iframe that runs in
  its own process the wrong size: its box divided by the factor. The preview is such an iframe,
  because Perch's own pages send `Origin-Agent-Cluster: ?1`.
  - What the test sees at the Pixel 7's 2.625: a 374×438 box holds a page that thinks it is 142×167.
    `cta.click()` goes to (54, 298), and pointerdown, mousedown and click all land on Perch's own
    `<iframe>` element. The previewed page gets no event at all, so there is nothing for the client
    to miss. (The pane's rounded, clipped box is part of it: in a plain box the size is as wrong, but
    the click still arrives.)
  - A real phone has its scale factor instead of emulating one. Chrome 159 started with
    `--force-device-scale-factor=2.625` in a 390×844 window, with no override, passes the unmodified
    spec. A raw touch there gives the page pointerdown, touchstart and click at (46, 90), and the
    pane its selection. This was Chrome on Linux, not a phone in the hand.
  - It is not Playwright's either. Chrome driven over a bare WebSocket does the same: 151 and 153 to
    158 are right; 159, 160, 161 and 162.0.8237.0 are wrong. Playwright 1.63.0, 1.66.1 and
    1.67.0-alpha-2026-12-24 change nothing, so the pin stays at 1.62.1, whose Chromium is 151.
  - A Playwright that brings Chromium 159 or later (1.66.1 brings 161) turns this spec red in CI.
    Before taking that bump, see whether Chromium has fixed it: `innerWidth` in the preview should be
    the iframe's width.
  - Where the sandbox's browser is that new, run the gate on the pinned one:
    `export PLAYWRIGHT_BROWSERS_PATH="$HOME/pw" PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=`, then
    `bunx playwright install chromium`, then `bun run gate`.
- The Preview tab reloaded its page every four seconds (ADR-0169): each ports poll minted a fresh
  member ticket, the ticket was on the iframe's URL, and a new URL is a navigation. It showed
  only as the preview e2e spec failing under load; its trace (one document, a new HMR socket
  every four seconds, no `#app`) was the tell. The spec now asserts no navigation across two
  poll intervals. When an e2e spec fails in the gate and passes alone, read the trace before
  calling it a flake: `unzip` the zip under `test-results/`, and the `.network` file lists every
  request with its time.

## Open items, in order

1. **The review's remaining 15 batches**: wave 2, then wave 3, following the private plan (see
   above). Integrate each wave on one branch, run the full gate, and push it to `main` once.
2. **Unit-test memory.** Watch the check job. If PGlite runs out of memory again inside the api
   workspace's own process, split that run further (by directory) or close what its tests open.
3. **Renovate's regex managers** (`deploy/agents.json`, the Dockerfile's `BUN_VERSION`,
   `PLAYWRIGHT_VERSION`, `HERMES_VERSION`, and `apps/runner/src/hermes.ts`) have not seen a
   Renovate run yet. After the next Monday run, check the dependency dashboard; if Renovate rejects
   the config, the error names the key.
4. **Windows** is green on the laptop smoke and the PTY, and remains the least exercised platform.
   A Windows-only failure is fixed forward, never skipped or excused.
5. **Product.** `TASKS.md` is complete. Once the review has landed, the plan's "Later" row
   (`docs/spec/PERCH-PLAN.md` §8) holds the candidates: Perch Link (hosted OAuth broker), a Helm
   chart, SAML/SCIM, push and an offline PWA, voice notes to bots, a bot and connector marketplace,
   an LSP-rich editor, multi-node runners, Slack and Discord bridges, the `native-code` engine.
   Choose with the maintainer, then add the task to `TASKS.md` with prerequisites and an acceptance
   criterion before building; the workflow in `AGENTS.md` §2 takes it from there.

## Session log

- **2026-09-21.** The code audit landed (ADR-0160 to ADR-0168, eleven batches). `main` went red
  three times and was fixed forward each time: a test without a git identity, a Windows teardown
  race in the ACP test, and one PGlite out-of-memory in the single-process test run. The
  maintainer's Bun question was answered (stay). The last-mile batch (ADR-0168) and this file
  were written; its gate found the Preview tab's four-second reload (ADR-0169).
- **2026-09-24/25.** A code review (area and cross-cutting lenses, adversarial verification,
  366 findings) was planned into 22 batches. Wave 1 and the runner isolation work (ADR-0170 to
  ADR-0178) were integrated, gated green, and pushed as 96fe577. The wave-2 run stopped at the
  account's usage limit before it changed anything.
- **2026-09-30.** Two red checks on 96fe577 were fixed forward: the Windows desktop smoke
  (route, not path) and npm-in-Node advisories (dated exceptions). The remaining plan was written
  out privately for the maintainer so that the work can continue from their own machine.
- **2026-12-24/25.** Perch in one container, from a question to CI: three designs, one judged spec cut
  down to the image and the lock it needs, then a review whose findings were reproduced before they
  were fixed. better-auth went to 1.7.32 and Hermes to fixed PyJWT, certifi and Pillow, because the
  whole image is scanned now and not only its CLIs.
  Published as v0.4.0 the same night, at the third try, and checked signed out: the image, the installer,
  and an upgrade from v0.3.0.
- **2026-12-25.** Why the inspector spec fails on a phone's viewport in Chromium 159: the browser's
  device emulation, not the inspector and not Playwright. No code and no pin changed; the evidence is
  under "What bit us".

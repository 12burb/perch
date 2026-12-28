# Handoff

Where the last session left the repository, what bit it, and what is next. Written for whoever
picks Perch up next, person or agent, whatever the model. Read it after `AGENTS.md` and before
`TASKS.md`; end your own session by updating it. Keep it short: the reasoning lives in the ADRs.

## Where things stand (2026-12-27)

- **v0.4.0 is the current release**, with 0.5.0-rc.1 out on trial, and every task in `TASKS.md` is checked. (v0.3.1 was versioned and
  never published: the Release workflow has to be run. v0.4.0 carries both.) Verify CI before trusting
  any line here:
  `curl -s https://api.github.com/repos/12burb/perch/commits/main/check-runs | jq '.check_runs[] | [.name, .conclusion]'`.
- **A new code review replaces the old one.** The 2026-09-24 review's first wave landed at 96fe577
  (ADR-0170 to ADR-0178), and a second audit landed before v0.3.1 (pull request 5, ADR-0179). The plan
  for the rest was private and is lost, so on 2026-12-25 everything was reviewed again at v0.4.0, in 15
  areas, and every finding was checked by a second reviewer. The new list is private too: it is in
  `.review/perch-review-plan.md`, which is gitignored, and the maintainer has a copy. **Ask the
  maintainer for it if `.review/` is empty.** It gives the order to work in, and for each finding the
  evidence, the fix and a test. Nothing from it goes into this public repository before its fix does,
  counts and descriptions of open findings included. ADR-0180 to ADR-0194 are unused: the old plan
  had reserved them.
- **Step 1 of that list has landed** (ADR-0196 to ADR-0201; not in a release yet): who may drive a
  session and what it runs as, previews on an origin of their own, bots that act for the person who
  asked, what ends when somebody leaves, where a connection's token and a root runner may go. What a
  team or a container has to do when it upgrades is in `.changeset/`: a second port for previews, the
  new compose file and `Caddyfile`, and the runner image together with the api's.
- **The rest of the list lands in rounds**, each a set of branches that were fixed by one engineer and
  corrected by another, joined by a third and searched for what the join lost by a fourth, and then put
  through CI as one commit. All four have landed, and nothing on the list is open. The first (ADR-0202 to
  ADR-0209, ADR-0229): the work board and the merge queue, races and bots that ship, the engines, hosted
  runners, the model gateway, the editor, chat messages, and previews. The second (ADR-0210 to 0212, 0216, 0217, 0219 and 0224 to 0226):
  passwords and settings, Work mode, repository bots and the codebase index, the runner's connection, the
  inspector, tool servers, jobs, backups and single sign-on, the programs people install, and the release.
  The third (ADR-0213 to 0215, 0221, 0222 and 0227): how a session ends, bots that work together, the chat
  and its threads, webhooks and files, connections, and policy with what it takes to ship. The fourth
  (ADR-0218, 0220, 0223 and 0228): what bots are told and may ask for, live updates, mentions and the
  inbox, the panels of Code mode, and the audit log. What a round left out on purpose is in its ADRs;
  ADR-0223 has the largest, commands a running session does not have yet. `.review/README.md` says how a
  round is run, and `.review/build.py` which findings are done.
- **0.5.0-rc.1 is out, since 2026-12-28**, and it was the new release workflow's first run (ADR-0226): built,
  tried, scanned, signed, drafted, named and published in that order, and `latest` stayed on 0.4.0. A data
  directory made with the released 0.4.0 opens in it with everything there. **0.5.0 is next, when the
  maintainer says so**; `bun run version` first, since the changesets are still waiting.
  `docs/upgrading.md` is what people have to do for it, and `.github/release-notes/0.5.0.md` what the
  release's page says first; GitHub's own notes list pull requests, and most of this landed without one.
- **GitHub often has no Mac free.** A `macos-latest` job that gets no machine is cancelled after 15 minutes,
  without a runner and without a step; it took the release four attempts. "Re-run failed jobs" builds nothing
  twice. A job that did get a machine and failed is another matter.
- A team deployment made before v0.3.1 has to take the new `supervisor` section of
  `deploy/docker-compose.yml`.
- **Perch in one container** (D.2, ADR-0195): `deploy/Dockerfile.runner --target one`, published as
  `ghcr.io/12burb/perch` since v0.4.0. CI starts and uses it on x64 and arm64.
- **CodeQL is off.** GitHub disabled `codeql.yml` after sixty days without a commit; the maintainer turns
  it on again under Actions. `security.yml` is back and runs every day.
- **What the scanners found and we accept** is in `.trivyignore.yaml`, each with its reason and a date it
  comes back on. The next date is 2027-01-31, and CI is red from then until somebody has looked again.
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

- A red test that "must be flaky" was right, twice. The flood test in `apps/runner/test/exec.test.ts`
  was blamed on garbage collection first; it was Bun's pipe reader, which hands nothing over until the
  pipe is empty (ADR-0201). Measure the mechanism before changing the test.
- A push to the session branch runs every check on GitHub without touching `main`: that is the gate for a
  round. A machine that builds five branches at once fails the timing tests, whatever the code does.
- CI's machines are not yours. They run tests as an ordinary user without a git identity, the Mac reaches
  its temporary directory through a link, and Git for Windows writes CRLF. `bun run test` leaves out your
  git identity for that reason.
- Whatever writes a message has to announce it, or no open page shows it (ADR-0208). Cards go through
  `apps/api/src/services/cards.ts`.
- The first paint has a few hundred bytes left of its 180 KB. New strings go in a fragment that is loaded
  with their page, and a route file that imports a fragment only for its effect puts it in the first
  download all the same.
- A merge without a conflict can be wrong: when one side moved code the other side changed, git keeps the
  move and drops the change. Compare what each side did with what is there.
- What two branches both improve is rarely a choice between them. Of the clashes in the first round, two
  were the same fix made twice and most were two halves of one: read both sides whole before resolving,
  and keep both sides' tests.
- OpenCode audits a package it installs for itself on the thread that answers, and is silent for minutes
  while it does (ADR-0204). A stall that comes and goes with the network is worth looking at with the
  process still running.
- Some of GitHub's machines run a proxy on 127.0.0.2:443, so nothing there can have 443 on every address.
  The compose smoke publishes the compose file's ports on 127.0.0.1 for that reason.
- A web test's page has to be unmounted, also by a test that fails: the socket and the globals it leaves
  behind are the next file's. `mount` in `apps/web/test/mini-dom.ts` takes the socket with it.
- `mock.module` in a Bun test lasts for every file that runs after it, and the order differs between
  machines. Put the real module back in `afterAll`, as `apps/web/test/session-pane.test.tsx` does.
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
- A copy under a directory only you may read (`/tmp/<something 0700>`) fails the tests that run as another
  user (`identity.test.ts`, `backup-volumes.test.ts`). Run the gate from a place others can read.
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
- **From Chromium 159 on, a phone's viewport with a scale factor breaks the preview's frame, and nothing
  of Perch's is at fault.** `Emulation.setDeviceMetricsOverride` with a factor other than 1 gives an
  iframe that runs in its own process the wrong size: its box divided by the factor. The preview is such
  an iframe, because Perch's own pages send `Origin-Agent-Cluster: ?1`. At the Pixel 7's 2.625 a 374 px
  box holds a page that thinks it is 142 px wide, and a click lands on the `<iframe>` element itself. A
  real phone has its factor instead of emulating one: Chrome 159 started with
  `--force-device-scale-factor=2.625` is right. 151 and 153 to 158 are right; 159, 160, 161 and
  162.0.8237.0 are wrong, whichever Playwright drives them. So `e2e/inspector.e2e.ts` runs at a factor of
  1, on a phone's size and touch, and says first that the page is as wide as its frame. Any other spec
  that clicks inside a preview on a phone needs the same line.
- The Preview tab reloaded its page every four seconds (ADR-0169): each ports poll minted a fresh
  member ticket, the ticket was on the iframe's URL, and a new URL is a navigation. It showed
  only as the preview e2e spec failing under load; its trace (one document, a new HMR socket
  every four seconds, no `#app`) was the tell. The spec now asserts no navigation across two
  poll intervals. When an e2e spec fails in the gate and passes alone, read the trace before
  calling it a flake: `unzip` the zip under `test-results/`, and the `.network` file lists every
  request with its time.

## Open items, in order

1. **Release 0.5.0**, when the maintainer says so (see above).
2. **Unit-test memory and time.** Watch the check job: it takes about 20 of its 40 minutes. If PGlite runs out of memory again inside the api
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
- **2026-12-25.** The code was reviewed again at v0.4.0, to replace the lost plan.
- **2026-12-26.** Step 1 of the new list, in five groups with a test that failed first for each fix,
  then a review of the whole by people who had not written it, its findings fixed, and a last look for
  ordinary use that the stricter rules had broken. The part on repository tokens, the database panel and
  the runner's file operations had that last look only, not a review for gaps.

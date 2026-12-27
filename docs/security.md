# Security: scanning, SBOMs, signatures, and the disclosure drill

How to report a vulnerability is `SECURITY.md`, at the root, where GitHub looks for it. This page is
the other half: what Perch does to find problems before you do, what a release says about itself,
and the drill that keeps the reporting path from rusting (task 4.9).

## What gets scanned, and when

| When | What | Where |
|---|---|---|
| Every push | The repository's lockfiles (`bun.lock`, `docs/site/bun.lock`) | `ci.yml` → Trivy `fs` |
| Every push | The api image, the caddy image, the runner image's agents layer, and the one-container image, which is that layer with Chromium, Hermes and the api | `ci.yml` → Trivy image |
| Every release | Each image it built, for each architecture, before it has a name | `release.yml` → Trivy image, by digest |
| Every push | Perch's own code, on a pull request | Biome, `tsc`, the route-authorization invariant (`docs/audit.md`) |
| Daily | The same lockfiles, and the images this commit builds | `security.yml` |
| Weekly | Perch's own code, deeply | `codeql.yml` (CodeQL, `security-and-quality`) |

The daily run exists because of the failure mode a per-push scan cannot cover: a dependency that
was fine when it was merged and has an advisory a week later. Nobody has to push for that to turn
something red. It builds the images from the current commit rather than pulling the published
`:latest`: an advisory against the *last release's* image is real, but it is not something a change
to `main` can answer, and a check that stays red between releases is a check people stop reading.
The release's own images were scanned when they were built, without a cached layer in them, and a release
whose images do not pass is not published.

Every scan is set to **`ignore-unfixed`, CRITICAL and HIGH**. An advisory with no fix available is
not something a version bump can answer, and a check that cannot be made green is a check people
learn to ignore. Unfixed advisories are still visible in the run's output.

## What a release says about itself

Each release carries:

- `perch-<platform>` binaries for macOS, Linux and Windows, and the desktop apps.
- `SHA256SUMS`, over every file of the release, and `SHA256SUMS.sig` + `SHA256SUMS.pem` — a **keyless
  Sigstore signature** made by the release workflow's own GitHub OIDC identity. The installers and
  `perch upgrade` verify the checksum always, and the signature wherever `cosign` is on the machine,
  where a missing one stops them (`PERCH_REQUIRE_SIGNATURE=1` / `--require-signature` stops them without
  cosign too). Up to v0.4.0 the desktop apps had checksum files of their own, which were not signed.
- `SHA256SUMS.bundle` — the same signature as a Sigstore bundle, which is what newer `cosign`
  produces by default and what `cosign verify-blob --bundle` wants. The detached pair above is kept
  because that is what the installers already on people's machines verify with.
- `sbom-perch-<version>.spdx.json` — an **SPDX SBOM of the source tree the binaries were built
  from**. It is listed in `SHA256SUMS`, so the one signature covers it: a tampered SBOM fails the
  same check a tampered binary does.
- `sbom-api.spdx.json`, `sbom-runner.spdx.json`, `sbom-caddy.spdx.json` and `sbom-one.spdx.json` (the
  one-container image) — an SBOM per image, also attached to the image
  itself as a cosign attestation (`cosign verify-attestation --type spdxjson`).
- The images, signed with cosign keyless at their digest.
- `perch_api_client-<version>-py3-none-any.whl`, the Python SDK, and `openapi.json`, which it and the
  TypeScript one are generated from.

Verifying a download by hand:

```sh
# The checksum (this is what the installer always does).
# On a Mac: shasum -a 256 -c SHA256SUMS --ignore-missing
sha256sum -c SHA256SUMS --ignore-missing

# The signature: it must be this repository's release workflow, and nobody else's.
cosign verify-blob \
  --certificate SHA256SUMS.pem --signature SHA256SUMS.sig \
  --certificate-identity-regexp '^https://github\.com/12burb/perch/\.github/workflows/release\.yml@' \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com \
  SHA256SUMS

# …or the same thing from the bundle, which newer cosign prefers.
cosign verify-blob --bundle SHA256SUMS.bundle \
  --certificate-identity-regexp '^https://github\.com/12burb/perch/\.github/workflows/release\.yml@' \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com \
  SHA256SUMS
```

## Findings Perch has accepted, with a date they come back

A scan that cannot be made green is a scan people learn to ignore — and so is one that is quietly
switched off. `.trivyignore.yaml` is the middle: each entry names one CVE, says why it is not
something Perch can fix today, is scoped to the tree it was found in, and **expires**. When the date
passes the scan fails again and somebody looks.

| CVE | Where | Why it is accepted | Returns |
|---|---|---|---|
| CVE-2026-140118, CVE-2026-140119, CVE-2026-140229 to CVE-2026-140231, CVE-2026-140234 to CVE-2026-140236, CVE-2026-140238 to CVE-2026-140242, CVE-2026-140244 to CVE-2026-140252 | `tar`, inside the npm that ships with Node | node-tar 7.5.22 in npm's own bundled copy (npm 11.21.3 in Node 24.24.0). The fixes are in node-tar 8.0.0 (one in 7.5.24), and no published npm bundles either yet: 11.21.3 and 12.2.3, the newest of each line, both stay on tar 7.5.x, so the fix has to come from npm. | 2027-01-31 |

All of them live in `opt/node/lib/node_modules/npm/**`, the npm that ships with the runner image's
Node, and the entries are scoped to that path: the same CVE appearing in Perch's own dependencies or
in the agent CLIs still fails the scan. npm there unpacks the packages a member installs into their
own project, and a package can already run its install scripts there as that member, so a crafted
tarball reaches no further than the package itself could. And the runner is the sandbox: it runs
agent code by design, one container per workspace, with the limits that container was given (and,
since ADR-0171, with only that workspace's files in it).

The earlier entries (brace-expansion, ip-address and tar in the agent CLIs and npm, and undici in
npm) came back on 2026-10-17 and are gone: Node 24.24.0's npm bundles fixed versions of all four.

The disclosure drill asserts that every entry here has a reason and a date that has not passed, so
an exception cannot quietly become permanent.

## The disclosure drill

A security policy nobody has walked through is a wish. The drill walks it. Everything that can be
checked without an actual vulnerability is checked by a script:

```sh
bun scripts/disclosure-drill.ts
```

It asserts, in the order a real disclosure would need them:

1. **Report** — `SECURITY.md` offers a private advisory and says not to open an issue; it commits to
   an acknowledgement window and a disclosure window; and this page records who last ran the drill.
2. **Fix** — a dependency advisory fails something without anybody pushing (`security.yml`), every
   image Perch publishes is scanned, on every push (`ci.yml`) and by the release that publishes it
   (`release.yml`), and every finding Perch has accepted says why and has a date it comes back (`.trivyignore.yaml`).
3. **Release** — the release carries an SBOM per image and one for the binaries; `cosign` signs
   `SHA256SUMS`, and that file covers everything the release attaches; and there is a test that a tampered
   download installs nothing — for `install.sh`, `install.ps1` and `perch upgrade`.
4. **Tell** — `SECURITY.md` says which versions get fixes, and `docs/install.md` tells an operator
   how to move to the fixed one.

`scripts/disclosure-drill.test.ts` runs the same steps against this repository on every
`bun run check`, so a change that quietly removes the signature, the SBOM, the scans or the tamper
tests fails the gate rather than a future disclosure.

### What the script cannot check

The human half. A real report arrives in a mailbox and somebody has to read it. The drill is run by
a person, who:

1. Files a **test advisory** on a throwaway fork ("drill, not a real report"), confirms it arrives
   privately, and acknowledges it — timing how long that took.
2. Cuts a **pre-release tag** on the fork and watches the release workflow produce the binaries, the
   signature and the SBOMs.
3. Runs the two commands above against those artifacts on a machine that was not the builder, then
   flips one byte in a binary and confirms the installer refuses it.
4. Closes the test advisory and writes the date below.

**Owner:** the maintainer on `SECURITY.md`. **Cadence:** every release, and at least quarterly.

**Last run: 2026-09-17** (the scripted steps; the fork rehearsal is due with the next tagged
release).

## Runners: what is kept apart

Team mode (`PERCH_RUNNER_MODE=docker`) runs one runner container per workspace (ADR-0067), and the
container holds that workspace's files and nobody else's (ADR-0171):

- **Workspaces.** The container mounts `<workspace>/` of the homes volume and `<workspace>/` of the
  projects volume, never the whole of either. A member of one workspace, or an agent working for
  them, has no path to another workspace's projects or homes.
- **Members.** Inside a workspace's container every member runs as a uid of their own and their
  home is theirs alone (mode 700), so one member's shell, agent or dev server cannot read another's
  CLI logins. Projects are shared on purpose: group-writable, one checkout for the whole workspace.
  What the root agent reads or writes for a member, it does with that member's filesystem
  credentials. Git holding a connection token or the deploy key runs as an account nothing else runs
  as, so the member's own agent cannot read the token out of git's environment either.
- **Credentials in git.** A clone or push holding a connection token or the deploy key runs no
  repository hook, asks no credential helper but Perch's, and Perch's answers for the remote's own
  host only; a push whose effective URL leads to another host than the project came from, or whose
  repository config sets its own proxy or CA, is refused before git runs. A connection's token goes
  only to the hosts that connection is for, whoever names the repository, and only to runners that
  are the workspace's or the connection owner's own machine (ADR-0200,
  [where its token goes](connections.md#where-its-token-goes-with-git)).
- **The runner's token.** The agent is root and nothing it starts is, so no child can read its
  environment. Each container carries a fresh connect token, and minting it revokes every older
  token of that runner, so a token read out of a container that has since been replaced cannot
  register as the runner. A local runner runs everything as its owner and makes itself
  non-dumpable on Linux, which keeps its token out of what it starts; on macOS and Windows a
  process of the owner's could still read it, which is the owner's own machine.

Shared mode (`PERCH_RUNNER_MODE=shared`) is one container for the whole instance with the whole of
both volumes mounted: every workspace's projects and every member's home are in that one container.
Members still run as uids of their own there, so homes stay private, but group 1000 is every
workspace's group: any member of any workspace can read and write every workspace's projects. It is
for a single team that trusts itself, not for workspaces that must not see each other; use docker
mode for those.

What is not kept apart, in either mode: members of one workspace can change each other's project
files and processes' output (that is what a shared checkout is), a dev server one member started
serves everyone, and a file a member made private (mode 600) inside a project is left out of the
nightly project backup, which the supervisor takes as an ordinary user.

## When somebody leaves

What a membership gave ends when it does, whether somebody is removed or leaves by themselves
(**Settings → Members**; ADR-0199). One transaction takes the membership, and with it:

- their place in every channel of the workspace. An invite back opens the workspace and its public
  channels; somebody has to add them to a private one again.
- the unused invites sent to their address, and the ones they sent.
- the computers of their own they had connected to it, with the tokens those connect with.

Everything open at that moment ends too: their terminals and every shell behind them, tmux included
([`terminal.md`](terminal.md)), what their sockets were listening to, and their computers' links. A
runner that is not connected just then ends their shells as soon as it is back.

What is only worth something to a member is asked about each time it is used, so it needs no
revoking: api tokens, a session's tokens for the MCP gateway, a virtual key that speaks as them, a bot
token they made ([`bot-api.md`](bot-api.md)), a sign-in at a provider they had started. Their inbox
shows nothing from the workspace, and nothing said there reaches their phone.

What stays, because it is the workspace's and not theirs: the projects, their messages, the bots they
made, webhook endpoints, and virtual keys for nobody in particular (`external`). A secret is still
known to whoever has seen it, so after somebody leaves on bad terms, do these by hand:

1. Rotate what they could read or were shown: the projects' variables, webhook secrets (inbound and
   outbound: remove the endpoint and make it again), `external` keys.
2. On a hosted runner, restart the workspace's container (`docker restart`; it interrupts whoever is
   working there). Perch ends their shells and what runs in them, but a program somebody deliberately
   detached from its shell is a process like any other.

A new password signs a person out. A reset ends every session they have, and a change ends all but the
one it was made in, sockets included. API tokens are not sessions and go on working until they are
deleted under **Settings → Security**, and a passkey still signs in until it is deleted there, so somebody
whose laptop is gone looks at both.

A socket lasts no longer than what opened it. Signing out, signing out everywhere, and revoking an api
token close the sockets they had opened at once; a session or token that ends some other way is found
before the socket's next request is acted on, and within a minute in any case. What is open through a
preview closes the same way, and also when the share link it was opened with runs out.

## Previews: what is kept apart

A page under preview is a program somebody in the workspace wrote, or an agent did, and it runs in the
browser of whoever looks at it. What keeps it away from that person's Perch is the browser's own rule
that one origin cannot read another, so previews never share Perch's origin (ADR-0197): they have a
hostname each (`PERCH_PREVIEW_DOMAIN`), or a second port that serves previews and nothing else.
Perch's own address only sends a browser on to them. An instance that has not been told where previews
may run serves none.

From there a page cannot read anything of Perch's, change anything as the viewer, or open a socket to
Perch. The session cookie does travel to another port of the same host, and all it does there is let a
member see the preview. It is never passed on to the dev server, and neither is a Perch token, the ticket
a member is let in with or the token of a share link ([previews.md](previews.md#what-the-dev-server-sees-and-what-comes-back)).
Somebody who is not let in is not told whether there is such a workspace.

A preview reaches what one of the workspace's projects is serving, as far as the runner can tell whose a
port is, and never a port of Perch's own (ADR-0209).

Three limits remain, and where previews are put decides how far they go:

- **Cookies belong to a host, not to a port, and a page may set them for a parent domain too.** Perch
  drops cookies by its own names from what a dev server answers, but a page's own script can still set
  one that Perch, on the same host or under the same domain, is sent. Sign-in cookies are signed, so a
  page cannot make one for somebody else, and it can neither read nor overwrite the viewer's, which
  scripts have no access to. It could put a session of its author's own in front of the viewer's, who
  would then be using the author's account without having signed in to it. Over https the names begin
  with `__Secure-`, which keeps out pages on plain http and not a preview that is on https as well.
- **A browser sends a preview every cookie it has for that host.** Perch takes its own off and passes the
  rest on, because it cannot tell the previewed app's from those of other software on the same host, or
  under the same parent domain, a company's single sign-on say. The dev server gets those as any server
  at that name would.
- **Path previews share one origin with each other.** A page in one can reach the other previews that
  its viewer may open, those of their other workspaces included.

| Previews are at | Can set a cookie Perch is sent | Can reach other previews |
|---|---|---|
| Perch's host on another port (the default) | yes | yes |
| `PERCH_PREVIEW_URL` on a name under Perch's domain | for the domain they share | yes |
| `PERCH_PREVIEW_URL` on a domain of their own (`https://perch-previews.example.net`) | no | yes |
| `PERCH_PREVIEW_DOMAIN` under Perch's domain | for the domain they share | no |

If you preview code you do not trust, use a domain of their own. If workspaces on one instance must not
see each other's work, set `PERCH_PREVIEW_DOMAIN`. For one person, or a team that trusts itself, the
default is fine.

## The invariants a report is measured against

Spec §1.6, repeated in `SECURITY.md`, and enforced in code:

- No connection token, API key, or subscription credential reaches an engine, a bot, a model
  context, a log line, or the client — vault in, gateway out (`docs/connections.md`,
  `docs/brains.md`).
- What a failed query was given is in no log line either: a session's token, a reset link's, a message
  being saved. The line has the statement with its placeholders and the database's reason (ADR-0224).
- `apps/api` never mounts the Docker socket; only the supervisor does (`docs/runners.md`).
- Runners speak only the §7.6 protocol, and a local runner refuses requests for anybody but its
  owner unless a grant is attached. Nothing a runner starts — a shell, a session, `exec`, a dev
  server, `postCreateCommand`, an MCP server, git — sees the runner's own connect token, master
  key or session secret: not in its own environment (ADR-0160) and not in the runner's, which it
  runs as another uid than (hosted) or cannot read through `/proc` (a non-dumpable local runner on
  Linux) (`docs/runners.md`, ADR-0171).
- On a hosted runner a member's home is readable by that member only (ADR-0171).
- Only a session's owner makes its engine act: turns, permission answers, restores, rejected hunks
  and its settings are `403` for everybody else, who can read it, stop it and fork it. An agent
  bot's session on a hosted runner runs as the bot, never in its owner's home or with their logins,
  personal keys or personal connections; on the owner's own machine only the owner answers its
  prompts (ADR-0196).
- Perch never forwards a caller's bearer token upstream; each connection uses its own delegated
  token.
- A previewed page never runs on Perch's own origin, and the preview listener serves nothing but
  previews ([above](#previews-what-is-kept-apart), ADR-0197).
- Every route names an action `authorize()` knows, and a test proves it (`docs/audit.md`).
- One list of names decides who may sign in, write with a session cookie and open a socket: the public
  URL, `localhost`, IP addresses and `PERCH_ALLOWED_HOSTS`, never a preview's (`docs/deploy.md`).
- Single sign-on joins an account that is there already only when its owner connects it, or when the
  provider says the address is verified and the operator trusts it to (`docs/deploy.md`).
- Nothing a person got by being a member outlives the membership, and no socket outlives the session
  or api token that opened it (ADR-0199).

A report that shows one of these broken is high severity by definition.

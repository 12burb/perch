# DECISIONS

Architecture decision records for Perch. ADR-0001 to ADR-0017 are the decisions locked by the specification
(`docs/spec/PERCH-SPEC.md`, `docs/spec/PERCH-PLAN.md` §10). Everything after that is a choice the spec did
not make, a spike outcome, or a spec deviation. Change a locked decision only through an RFC
(`GOVERNANCE.md`).

Status values: `accepted`, `superseded by ADR-nnnn`, `deprecated`. Spike outcomes carry `pass`, `partial`,
`deferred`, or `fallback`.

---

## Template

```
## ADR-nnnn: <title>

- Status: accepted | superseded by ADR-nnnn | deprecated
- Date: YYYY-MM-DD
- Task: <TASKS.md id, if any>

### Context
<why a decision was needed, in two or three sentences>

### Decision
<what was decided, precisely enough to implement>

### Consequences
<what follows: constraints, follow-ups, what becomes easier or harder>
```

---

## ADR-0001: TypeScript end to end on Bun; ACP + OpenCode as the coding engines

- Status: accepted
- Date: 2026-09-12
- Task: spec §1, §2, §3.3

### Context
Perch spans web, api, supervisor, runner, CLI, and a single binary. The ecosystem it stands on (AI SDK, MCP
SDK, ACP SDK, OpenCode SDK, Drizzle, PGlite, better-auth, CodeMirror, xterm) is TypeScript-first.

### Decision
One language (TypeScript, strict, `noUncheckedIndexedAccess`, Zod at every boundary) and one runtime (Bun) for
every app and package. Bun workspaces + Turborepo, Biome, Changesets, Renovate. Coding engines in v1 are the
ACP client and the OpenCode server adapter; no agentic loop is rewritten. Python exists only as third-party
agent runtimes inside the runner image. No Go, no Rust.

### Consequences
`bun build --compile` produces the laptop binary. Node-only tooling (Playwright's runner, drizzle-kit) may run
under Node in CI, but no shipped code targets Node. Anything that does not run on Bun (isolated-vm) is out.

## ADR-0002: Chat is native, not Matrix or Mattermost

- Status: accepted
- Date: 2026-09-12
- Task: spec §5.2

### Context
A message is the one primitive shared by channels, DMs, threads, bot runs, and coding sessions; interactive
blocks, bot chains, and session cards need control over the message model.

### Decision
Perch implements its own Slack-shaped chat on Postgres (`channels`, `messages` with jsonb blocks, threads,
reactions, read state, presence, search). No federation, no Matrix homeserver, no embedded Mattermost.

### Consequences
Full control over blocks and bot semantics; bridges to Slack and Discord arrive later through the Hermes
gateway rather than protocol federation.

## ADR-0003: In-house AI SDK gateway; aggregators are endpoints, not components

- Status: accepted
- Date: 2026-09-12
- Task: spec §3.4

### Context
Bots, `/v1` consumers, and external agents need one audited place for keys, budgets, and usage.

### Decision
`packages/gateway` is an OpenAI-compatible gateway built on the Vercel AI SDK providers with virtual keys,
budgets, fallback chains, and cost logging. OpenRouter, LiteLLM, Cloudflare AI Gateway, OpenCode Zen, and the
Nous Portal proxy are OpenAI-compatible endpoints an admin points Perch at. None of them is deployed.

### Consequences
Engines receive native provider credentials for fidelity (prompt caching, thinking, provider params); the
gateway serves chat bots and external consumers.

## ADR-0004: CodeMirror 6 is the editor

- Status: accepted
- Date: 2026-09-12
- Task: spec §2, §5.1

### Context
The IDE needs an embeddable editor with diff decorations, ~40 languages, and a small bundle; Perch is not a
VS Code fork.

### Decision
CodeMirror 6 with `@codemirror/merge` and `@codemirror/language-data`. Final.

### Consequences
Diagnostics come from OpenCode's LSP integration where available; otherwise no LSP in v1. Tab completion is
optional and off by default.

## ADR-0005: better-auth + Postgres (PGlite in laptop mode); no Supabase, Redis, or object store by default

- Status: accepted
- Date: 2026-09-12
- Task: spec §2, §3.1

### Context
One data store keeps the deployment to four containers and lets the laptop binary run the same schema.

### Decision
better-auth with the Drizzle adapter (email + password, passkeys, generic OIDC). Drizzle ORM over `postgres`
(team) or `@electric-sql/pglite` (laptop) behind one `Db` type. Postgres carries data, full-text search,
vectors (pgvector), the job queue (`SKIP LOCKED`), and session events. The bus is in-process; presence and
rate limits are in memory; files live on a local volume or an S3-compatible bucket when `PERCH_S3_*` is set.

### Consequences
`Bus` and `Queue` interfaces exist from Phase 0 so a Redis adapter (Phase 5) changes nothing above them. Any
added service needs an ADR.

## ADR-0006: Subscriptions only through Lanes B and C, personal scope; Lane A for anything shared

- Status: accepted
- Date: 2026-09-12
- Task: spec §3.6

### Context
Vendors permit subscription use only inside their own or endorsed clients; Anthropic forbids Claude
subscriptions in third-party harnesses.

### Decision
Lane A (API keys and OpenAI-compatible endpoints) is the only lane for anything visible to more than one
person. Lane B (subscription OAuth inside OpenCode `/connect` or Hermes) and Lane C (official CLIs in the
terminal) are personal, live in the user's home volume, never in the vault, and are never proxied. Anthropic is
API key only in engines and bots; `cli-harness` for Claude Code stays off until terms are confirmed.

### Consequences
Perch never implements a vendor's OAuth itself and never spoofs a client id. Lanes are swappable when vendor
terms change.

## ADR-0007: AGPL-3.0 for apps, MIT for SDK-facing packages; DCO, no CLA

- Status: accepted
- Date: 2026-09-12
- Task: spec §0, §9.2, task 0.1

### Context
The license must keep a future hosted offering viable against resale while letting anyone build bots,
connectors, and integrations without copyleft questions. It has to be locked before the first external PR.

### Decision
AGPL-3.0 for `apps/*` (and, by default, every package not listed here). MIT for `packages/bot-sdk`,
`packages/ui`, `packages/events`, `packages/api-client`, `connectors/`, `templates/`. Contributors sign off
under the DCO; there is no CLA. The Perch name and logo are reserved for official builds.

### Consequences
Relicensing needs every contributor's consent, which is the point (see `PLEDGE.md`).

## ADR-0008: MCP-first connections with four registration lanes

- Status: accepted
- Date: 2026-09-12
- Task: spec §3.5

### Context
Self-hosters must connect to GitHub, Vercel, Supabase, Clerk, and any MCP or OAuth service without the Perch
project holding secrets and without registering an app for every vendor.

### Decision
Registration lanes tried in order: pre-registered client → CIMD (`/.well-known/oauth-client-metadata.json`
as `client_id`) → DCR (RFC 7591) → token paste. MCP OAuth discovery (RFC 9728 → RFC 8414/OIDC → PKCE) uses
the official MCP SDK client auth; plain OAuth2 providers use Arctic driven by `connectors/<provider>/manifest.yaml`.
A BYO OAuth app wizard covers vendors without CIMD or DCR (GitHub today, via a GitHub App).

### Consequences
`PERCH_PUBLIC_URL` drives every callback, webhook, and the CIMD document. Loopback redirects only in
single-user mode.

## ADR-0009: Tokens never leave Perch

- Status: accepted
- Date: 2026-09-12
- Task: spec §1.6, §3.5, §7.5

### Context
Engines, bots, and external agents must use connected services without ever seeing a credential (token
exfiltration, confused deputy).

### Decision
Engines, bots, and external agents reach connected services only through the MCP gateway (`/mcp/:connectionId`)
or `tools.call`, under a grant, with audit. Upstream calls carry the connection's own delegated token; Perch
never forwards a caller's bearer token upstream. Connections are personal by default; shared bots use them only
with `obo: true` and the invoking user; workspace connections need explicit grants.

### Consequences
The vault is the only place a token is decrypted; the gateway is the only path upstream. Tests assert that no
credential appears in runner traffic, logs, or transcripts.

## ADR-0010: Telemetry is opt-in, anonymous, and fully published

- Status: accepted
- Date: 2026-09-12
- Task: spec §9.2, `docs/telemetry.md`

### Context
Trust posture for a self-hosted product.

### Decision
No telemetry by default. An opt-in daily ping sends only `instance_id`, `version`, `os`, `arch`, `mode`,
`users_bucket`, `engines_enabled`, `local_models`. The field list lives in `docs/telemetry.md`; the wizard shows
a visible checkbox.

### Consequences
Never message content, prompts, or tokens. Any new field is a PR to `docs/telemetry.md` first.

## ADR-0011: Preview is a proxied iframe with a proxy-injected inspector; agent vision is Playwright MCP in the runner

- Status: accepted
- Date: 2026-09-12
- Task: spec §5.6

### Context
The dev server runs inside the runner; humans need to see it from any device and map clicks back to source;
agents need to verify their own changes.

### Decision
Every listening runner port is proxied as `https://<port>--<workspace>.preview.<domain>` (wildcard mode) or
`/p/<workspace>/<port>/` (path mode), gated by the Perch session, with WebSocket passthrough. The inspector is
a ~15 KB script injected by the proxy only for authenticated, nonce-bound preview-pane requests; source mapping
comes from the `@perch/inspector` dev plugin. `@playwright/mcp` in the runner gives agents eyes. No
remote-browser screen streaming.

### Consequences
The proxy reaches only the workspace's own runner ports; share links get a clean page; CSP is relaxed only for
the injected script on authenticated responses.

## ADR-0012: The wedge is the agents-as-teammates loop

- Status: accepted
- Date: 2026-09-12
- Task: spec §0, §5.7

### Context
Chat, editor, bot UX, and dev environments each have an incumbent; the loop nobody ships end to end,
self-hosted, with any agent and any model, is the product.

### Decision
Task appears in chat → an agent takes it in its own worktree, server-side → the human watches a preview from
a phone → approves the diff → it becomes a PR → the channel sees the outcome with cost and trace. Be #1 there;
be good enough and interoperable everywhere else. No feature wars with Mattermost or VS Code.

### Consequences
Every screen has to trace to one of the four UI references or to the wedge, or it doesn't ship.

## ADR-0013: ACP is the engine contract

- Status: accepted
- Date: 2026-09-12
- Task: spec §3.3, task 1.9

### Context
Agents keep multiplying; Perch must not write one adapter per vendor.

### Decision
A generic Agent Client Protocol client in the runner is the engine contract: any ACP Registry agent becomes an
engine. Bespoke adapters exist only for extras beyond ACP (OpenCode) or for runtimes that do not speak it yet
(Hermes). Perch tools reach agents through ACP's MCP passthrough.

### Consequences
The `Engine` interface and `EngineEvent` union in spec §3.3 are the internal shape; adapters translate into it
and the api persists every event to `session_events`.

## ADR-0014: Standards pack, not house formats

- Status: accepted
- Date: 2026-09-12
- Task: spec §0, §5.1, §5.3

### Context
Interoperability is cheaper than adoption.

### Decision
AGENTS.md is read at session start; bot skills use the Agent Skills format; `devcontainer.json` selects the
runner image; MCP in both directions (Perch consumes MCP servers and exposes `/mcp/perch`); the REST API is
OpenAPI-first with generated TypeScript and Python SDKs.

### Consequences
No proprietary skill, agent, or container format is introduced.

## ADR-0015: Laptop mode ships before public beta

- Status: accepted
- Date: 2026-09-12
- Task: spec §2, tasks 0.14, 1.21

### Context
The single binary is the first-touch story; compose is the team story.

### Decision
`perch` is one Bun-compiled binary per platform (linux x64/arm64, macOS arm64/x64, Windows x64) running api,
web, and an in-process runner on PGlite with the vector extension, on the same Drizzle schema.
`perch migrate --to-compose` moves a laptop instance to Postgres.

### Consequences
Every feature from Phase 1 on must work in-process on PGlite; the laptop smoke test runs on three OSes in CI.

## ADR-0016: Coexist with T3 Code — be the room, not the surface

- Status: accepted
- Date: 2026-09-12
- Task: spec §3.2, §10

### Context
A better GUI for one laptop's agents is someone else's product.

### Decision
No feature war for the laptop. The local runner (`perch runner connect`) is the bridge: a laptop, homelab, or
GPU box joins the room with its own subscriptions, CLIs, and code, and the comparison page says so.

### Consequences
`cli-harness` and Lane C exist to let people bring what they already pay for, in personal scope only.

## ADR-0017: UI/UX reference set — OpenCode, Slack, Cursor, Plane

- Status: accepted
- Date: 2026-09-12
- Task: spec §4

### Context
Perch needs four surfaces that each have a best-in-class reference; the job is to make them feel like one
product.

### Decision
OpenCode for the session-first transcript, Slack for navigation and messaging, Cursor for editor and review,
Plane for work management. One shell with five regions (rail, sidebar, main, panel, drawer), one composer, one
command palette, tokens as CSS variables with dark-first themes. Nothing ships that isn't traceable to one of
the four or to the wedge.

### Consequences
No VS Code fork, no Slack "More" sprawl, no Plane initiatives/teamspaces/dashboards before Phase 5, no Cursor
settings maze.

## ADR-0018: Phase 0 is delivered on one branch as one signed commit per task (spec deviation)

- Status: accepted
- Date: 2026-09-12
- Task: all of Phase 0

### Context
Spec §1.2 and §1.11 call for one branch and one PR per task, branched from `main`. When this session started
the remote repository had no commits and no branches, so there was no `main` to branch from or to target with a
PR, and the session's execution environment permits pushes only to the branch `claude/admiring-hamilton-lj14ir`.

### Decision
Phase 0 is built on `claude/admiring-hamilton-lj14ir` as a linear history with one conventional, DCO-signed
commit per task (and one per spike). Each commit carries what a PR description would: what and why, spec
sections, acceptance evidence, spec deviations, ADRs. `TASKS.md` marks a finished task `[x]` with its commit
subject instead of a PR link, and the separate `[~]` marking commit is folded into the task commit because the
branch never changes. Spike code lives under `spikes/` so each spike stays runnable. The Phase 0 report
(`docs/phase-0-report.md`) lists every commit, ADR, spike outcome, and deviation.

### Consequences
The human either makes this branch `main` or merges it through one PR once a base branch exists. From Phase 1
on, the per-task branch and PR workflow of spec §1.11 applies unchanged.

## ADR-0019: TypeScript 7 (the native compiler) is the typechecker

- Status: accepted
- Date: 2026-09-12
- Task: 0.3

### Context
Spec §2 asks for strict TypeScript with `noUncheckedIndexedAccess` but pins no version. The registry's
`latest` is 7.0.2, the Go-native compiler; `@types/bun` 1.4.2 targets it (`ts6.0` tag).

### Decision
Pin `typescript` 7.0.2 and use it only for `tsc --noEmit` (Bun, Vite, and drizzle-kit transpile with their own
toolchains). `tsconfig.base.json` uses the TS 6/7 defaults explicitly: `module: ESNext`,
`moduleResolution: bundler`, `verbatimModuleSyntax`, `types: []` (each workspace opts into `bun` or DOM
types), no deprecated options.

### Consequences
Typechecking 22 workspaces takes about two seconds. If a library's declarations break under 7.x, the fallback
is to pin the last 5.9.x release for that workspace and record it here.

## ADR-0020: Playwright pinned to 1.62.1 so e2e and component tests share one runtime

- Status: accepted
- Date: 2026-09-12
- Task: 0.3

### Context
`@playwright/test` latest is 1.63.0 but `@playwright/experimental-ct-react` latest is 1.62.1, and Playwright
requires the component-testing package and the test runner to match exactly.

### Decision
Pin both to 1.62.1 until the component-testing package catches up; Renovate bumps them together. Playwright
is developer tooling and runs under Node in CI (`actions/setup-node`); no shipped Perch code targets Node.

### Consequences
Chromium must match the pinned version (`playwright install chromium` in CI); locally an
`PLAYWRIGHT_CHROMIUM_EXECUTABLE` override points at a preinstalled build.

## ADR-0021: The ACP SDK is `@agentclientprotocol/sdk`

- Status: accepted
- Date: 2026-09-12
- Task: 0.3

### Context
The Agent Client Protocol's TypeScript SDK was first published as `@zed-industries/agent-client-protocol`
(last 0.4.5) and now lives at `@agentclientprotocol/sdk` (1.4.0).

### Decision
Pin `@agentclientprotocol/sdk` 1.4.0 in `packages/engines` and `apps/runner`. Spike 0.4.2 validates it on Bun.

### Consequences
Registry agents are spawned and driven through this package only; the older name is not used.

## ADR-0022: The TypeScript SDK is generated with openapi-typescript and runs on openapi-fetch

- Status: accepted (the Python SDK is built since ADR-0226)
- Date: 2026-09-12
- Task: 0.3, 0.7

### Context
Spec §7.1 makes `/api/openapi.json` the source of truth that produces the TypeScript and Python SDKs but
names no generator.

### Decision
`packages/api-client` generates `src/schema.d.ts` from the OpenAPI document with `openapi-typescript` 7.13.0
and exposes a typed client built on `openapi-fetch` 0.17.0 (a 6 KB fetch wrapper, no codegen of runtime
code). The Python SDK is generated at release time with `openapi-python-client` in the release workflow
(Python is a release-time tool, not repository code).

### Consequences
Regenerating the SDK is `bun run --filter @perch/api-client generate`; CI fails when the committed schema
drifts from the served document.

## ADR-0023: The unified `radix-ui` package instead of per-primitive `@radix-ui/react-*` packages

- Status: accepted
- Date: 2026-09-12
- Task: 0.3, 0.11

### Context
shadcn/ui now targets the single `radix-ui` package; the per-primitive packages remain but double the
version surface.

### Decision
Pin `radix-ui` 1.6.7 in `packages/ui`; shadcn base components import primitives from it.

### Consequences
One version to bump; tree-shaking keeps the bundle equivalent.

## ADR-0024: drizzle-kit stays on the 0.31 stable line

- Status: accepted
- Date: 2026-09-12
- Task: 0.3, 0.5

### Context
`drizzle-orm` latest is 0.45.2; `drizzle-kit` latest is 0.31.10 while 1.0 is still a release candidate.

### Decision
Pin `drizzle-kit` 0.31.10 (dev, `packages/db`) and `drizzle-orm` 0.45.2. Migrations are generated with the
stable kit and embedded into the packages so the compiled laptop binary needs no migrations folder on disk.

### Consequences
Renovate opens the 1.0 major as its own PR when it ships; the migration files it produces are reviewed then.

## ADR-0025: UUID v7 comes from `Bun.randomUUIDv7()`

- Status: accepted
- Date: 2026-09-12
- Task: 0.3, 0.5

### Context
Spec §6 requires uuid v7 primary keys. Bun ships a native generator; the `uuid` package would be one more
dependency for one function.

### Decision
`packages/db` exports `newId()` wrapping `Bun.randomUUIDv7()` and uses it as the `$defaultFn` of every `id`
column. Ids are generated in the application, never by the database, so both drivers behave the same.

### Consequences
`packages/db` requires the Bun runtime (it already does for PGlite tests); `apps/web` never generates ids.

## ADR-0026: `oauth2-mock-server` is the OIDC test double

- Status: accepted
- Date: 2026-09-12
- Task: 0.3, 0.8

### Context
Task 0.8 must prove the generic OIDC flow end to end without a real identity provider in CI.

### Decision
Root dev dependency `oauth2-mock-server` 9.2.0 runs an in-process OpenID provider during the auth Playwright
spec. It never ships.

### Consequences
The OIDC spec is hermetic; Clerk-as-login is verified against the same flow with real settings in Phase 2.

## ADR-0027: `t("key")` is an in-house typed lookup, not i18next

- Status: accepted
- Date: 2026-09-12
- Task: 0.3, 0.11

### Context
Spec §9.1 requires every user-facing string to go through `t("key")` from day one with only `en`. A full i18n
framework would add runtime, pluralization DSLs, and bundle weight before there is a second locale.

### Decision
`packages/ui/src/i18n` exports `t(key, params?)` typed against the keys of `en.json`, with `{name}`
interpolation and a per-locale catalog map. `PERCH_DEFAULT_LOCALE` selects the catalog.

### Consequences
Adding a locale is adding a JSON file; a missing key is a type error. Pluralization beyond simple `{count}`
forms is an ADR when it is needed.

## ADR-0028: The CLI publishes to npm as `perch-dev` with the binary `perch`

- Status: accepted
- Date: 2026-09-12
- Task: 0.3, 0.14

### Context
Spec §8 says `npx perch`, but the npm name `perch` is already taken by an unrelated package (1.0.0).

### Decision
`apps/cli` is published as `perch-dev` (available, matches the `get.perch.dev` installer domain) with
`bin: { perch: … }`. The installer (`curl -fsSL get.perch.dev | sh`), Homebrew, winget, AUR, and nix remain
the primary paths; `npx perch-dev@latest init` is the npm path.

### Consequences
Docs say `npx perch-dev`. If the maintainer obtains the `perch` name, this ADR is superseded.

## ADR-0029: Spike 0.4.1 — PTY on Bun: node-pty fails, bun-pty is the PTY

- Status: accepted (spike outcome: fallback)
- Date: 2026-09-13
- Task: 0.4.1

### Context
Spec §9.3: node-pty must open a shell, resize, and survive 1,000 writes; the listed fallback is bun-pty per
platform.

### Decision
On Bun 1.3.11 / linux x64, `node-pty` 1.1.0 spawns and echoes but `resize()` throws `ioctl(2) failed,
EBADF` and sustained writes fail with `EBADF`, because Bun's `net.Socket({ fd })` does not keep node-pty's
master fd usable. `bun-pty` 0.4.10 passes the whole scenario (open, resize, 1,000 writes in ~0.5 s, clean
exit, kill). bun-pty is the PTY in `apps/runner` on every Unix platform; node-pty is removed from the runner
and remains only as an opt-in probe in `spikes/pty`. The CI matrix (`spikes.yml`: ubuntu, ubuntu-arm, macOS,
Windows) records the other platforms; a platform where bun-pty fails and node-pty passes gets a per-platform
switch and an update to this ADR.

### Consequences
The terminal (task 1.7) targets bun-pty's API (`spawn`, `onData`, `onExit`, `write`, `resize`, `kill`).
Windows is verified by the matrix, not here.

### Update (2026-09-14): the matrix outcome
The first `spikes.yml` run (PR #1) confirms the decision on every platform: bun-pty passes the whole
scenario on ubuntu x64, ubuntu arm64, macOS (arm64), and Windows (ConPTY, 13 s for the 1,000 writes);
node-pty fails on all four under Bun (Linux x64 and arm64: `EBADF` on write; macOS: `posix_spawnp
failed`; Windows: `ERR_SOCKET_CLOSED` on the first write). The node-pty probe is therefore an
informational step in `spikes.yml` (`continue-on-error`), never the gate: the gate is bun-pty, which is
what Perch ships. A platform where the probe starts passing and bun-pty fails would reopen this ADR.

## ADR-0030: Spike 0.4.2 — ACP handshake: the SDK works on Bun; real agents gated on credentials

- Status: accepted (spike outcome: pass, real agents deferred to credentials)
- Date: 2026-09-13
- Task: 0.4.2

### Context
Spec §9.3: the ACP SDK client initializes Gemini CLI and Codex, streams a session, and answers a permission.

### Decision
`@agentclientprotocol/sdk` 1.4.0 is verified on Bun on both halves: a stub agent (`spikes/acp/agent.ts`,
built with the SDK's agent app over stdio ndjson) and the client (`initialize` → `buildSession` → `prompt` →
`nextUpdate` → `requestPermission` answered → `end_turn`), with `allow` and `deny` both reaching the agent.
Gemini CLI and Codex need vendor keys that are not in this environment; the same client runs against any
registry agent through `PERCH_SPIKE_ACP_AGENT`, and task 1.9's acceptance runs it in CI with secrets.

### Consequences
The ACP adapter (task 1.9) is built on the fluent `client()` API of SDK 1.4; the deprecated
`ClientSideConnection` is not used. No SDK pin change was needed (the listed fallback).

## ADR-0031: Spike 0.4.3 — OpenCode SDK: serve, sessions, events, diff work; a streamed reply needs a key

- Status: accepted (spike outcome: pass, credentialed prompt deferred to a key)
- Date: 2026-09-13
- Task: 0.4.3

### Context
Spec §9.3: `opencode serve` + SDK must create a session, send a prompt, stream events, apply a diff, list
sessions; the fallback is driving OpenCode through ACP only.

### Decision
`@opencode-ai/sdk` 1.18.30 launches the pinned `opencode` 1.18.30 binary on Bun; session create, list, diff,
delete, the SSE event stream, and a credential-less prompt (returns, does not hang) all work. The streamed
reply and post-turn diff run with `OPENAI_API_KEY` or `PERCH_SPIKE_OPENCODE_MODEL`. The OpenCode adapter
(task 1.10) proceeds; the ACP-only fallback is not taken. The binary is pinned in the runner image; the
`opencode-ai` npm package is used only by the spike, whose `prepare-binary` script runs its postinstall
(Bun does not run untrusted install scripts).

### Consequences
The adapter uses the `/session`, `/session/{id}/message`, `/session/{id}/diff`, and `/event` surface of
this SDK version; a version bump reruns the spike first.

## ADR-0032: Spike 0.4.4 — PGlite carries the schema in memory; pgvector is a separate package

- Status: accepted (spike outcome: pass)
- Date: 2026-09-13
- Task: 0.4.4

### Context
Spec §9.3: vector, tsvector, and SKIP LOCKED must pass the packages/db suite in memory; the fallback is
embedded Postgres for laptop mode.

### Decision
`@electric-sql/pglite` 0.5.8 passes: `vector(1024)` with an HNSW index and `<=>` search, a generated
`tsvector` column with GIN and `plainto_tsquery`, `citext`, `FOR UPDATE SKIP LOCKED` in a transaction, and
advisory locks. In this PGlite line pgvector ships as `@electric-sql/pglite-pgvector` 0.0.9 (export `vector`)
rather than inside the core package; citext comes from `@electric-sql/pglite/contrib/citext`. No embedded
Postgres.

### Consequences
`packages/db` depends on `@electric-sql/pglite-pgvector`; the PGlite harness loads both extensions.
PGlite is single-connection, so concurrent queue claims are tested on the Postgres service container in CI.

## ADR-0033: Spike 0.4.5 — QuickJS sandbox on the sync build with promise-based host tools

- Status: accepted (spike outcome: pass)
- Date: 2026-09-13
- Task: 0.4.5

### Context
Spec §9.3: a code bot runs with a 200 ms CPU budget, no host access, and a tool round trip; the fallback is
runner containers only.

### Decision
`quickjs-emscripten` 0.32.0's sync release build (`getQuickJS()`) passes: the interrupt handler stops an
infinite loop within the budget, no host globals exist inside the sandbox, a 4 MB memory limit throws, and
host tools are exposed as functions returning a QuickJS promise (`ctx.newPromise()`) settled from the host
with `runtime.executePendingJobs()`, which gives `await tool(name, args)` inside bot code. The asyncify build
is not used: on Bun 1.3.11 its runtime disposal fails with `QuickJSRuntime not found when trying to free
HostRef`.

### Consequences
`packages/bots` builds the code-bot sandbox on this pattern (task 3.x); runner containers remain the path
for heavy jobs, not the fallback for all code bots.

## ADR-0034: Spike 0.4.6 — better-auth on Bun with the Drizzle adapter; generic OAuth rides the social routes

- Status: accepted (spike outcome: pass at the HTTP level; browser passkeys in task 0.8)
- Date: 2026-09-13
- Task: 0.4.6

### Context
Spec §9.3: email + password, passkeys, and generic OIDC must pass; the fallback is pinning or patching.

### Decision
better-auth 1.7.4 + `@better-auth/passkey` 1.7.4 with the Drizzle adapter on PGlite run on Bun through
`auth.handler(Request)`: sign up, sign in, session, wrong password → 401; passkey registration options and
listing; generic OIDC with discovery, authorization code + PKCE, callback, and a session carrying the
provider's claims (against an in-process `oauth2-mock-server`). Two facts shape task 0.8: better-auth 1.7
registers generic OAuth providers as social providers, so the routes are `POST /sign-in/social` and
`GET /callback/:providerId` (no `/sign-in/oauth2`); and the `auth_*` tables use better-auth's field names
verbatim. No pin or patch was needed.

### Consequences
The WebAuthn ceremony itself (browser + virtual authenticator) is the Playwright spec of task 0.8. The
`auth_*` Drizzle tables from `spikes/better-auth/schema.ts` move into `packages/db` in task 0.5.

## ADR-0035: Spike 0.4.7 — dockerode from Bun passes in CI; execs never hijack the connection

- Status: accepted (spike outcome: pass in CI, with one restriction)
- Date: 2026-09-13; CI result added 2026-09-14
- Task: 0.4.7

### Context
Spec §9.3: the supervisor creates, limits, execs into, and removes a runner container; the fallback is a
supervisor on Node LTS in its own image. The Phase 0 build environment has no Docker daemon, so the spike
skips there and runs wherever a daemon exists: the `check` job of `ci.yml` and `spikes.yml`, both on the
ubuntu runner.

### Decision
The first CI run showed `dockerode` 5.0.1 working from Bun for the daemon version, the image pull with
progress, create with `NanoCpus`/`Memory`/`PidsLimit`, start, and inspect. The one failure was
`exec.start({ hijack: true })`: a hijacked exec asks the daemon to upgrade the connection
(`101 Switching Protocols`, raw TCP afterwards), and Bun's `node:http` client returns that 101 as an
ordinary response, which docker-modem reports as an error. The spike therefore execs without a hijack
(`hijack: false`, no stdin) and demultiplexes the plain streamed response, which is the shape the
supervisor needs: one-shot commands with captured output. Interactive stdin over the Docker socket
(hijacked exec or attach) appears nowhere in the design; PTYs and engine sessions run through the runner
protocol (§7.6) over the runner's own WebSocket. Task 1.2 builds the supervisor on `dockerode` in
`apps/api`; the Node LTS fallback is not taken.

### Consequences
Nothing in the supervisor may rely on a hijacked Docker connection. Should one ever be needed, the
fallback is a raw request over the Unix socket with `Bun.connect`, recorded in a new ADR. `spikes.yml`
re-verifies the spike per platform on dispatch.

## ADR-0036: Spike 0.4.8 — Caddy wildcard is deferred; path-mode previews are the default

- Status: accepted (spike outcome: deferred; fallback is the default); amended by ADR-0197 (path mode has an origin of its own)
- Date: 2026-09-13
- Task: 0.4.8

### Context
Spec §9.3: a DNS-challenge wildcard certificate must issue in CI; the fallback is path-mode previews.

### Decision
Issuing needs a real domain and a DNS provider token that neither the build environment nor the CI secrets
have. The spike ships the Caddyfile shape, `Dockerfile.caddy` (Caddy with cloudflare, route53, digitalocean,
hetzner DNS modules), a compose stack, and `check.ts`; `spikes.yml` runs it on `workflow_dispatch` when
`CADDY_DNS_TOKEN` and the preview domain variables are set. Until then previews run in path mode
(`/p/<workspace>/<port>/`), which spec §8 already prescribes whenever `PERCH_PREVIEW_DOMAIN` is unset.

### Consequences
Task 1.18 ships path mode first and wildcard mode behind `PERCH_PREVIEW_DOMAIN`; the shipped
`deploy/Dockerfile.caddy` is the spike's image.

## ADR-0037: Spike 0.4.9 — the preview tunnel works: Vite HMR end to end over an outbound runner socket

- Status: accepted (spike outcome: pass)
- Date: 2026-09-13
- Task: 0.4.9

### Context
Spec §9.3: HMR for a Vite app on a local runner must work end to end through the api; the fallback is a
"local only" badge.

### Decision
A Bun.serve prototype of §7.6 `http.open` (api mints a stream token, the runner opens
`/api/runner/stream/<token>`, HTTP as head + body frames, WebSocket upgrades relayed frame by frame with the
subprotocol preserved) carries a real Vite 8 dev server's `index.html`, transformed modules, the `vite-hmr`
handshake, and a live update after a file edit. No fallback. The dev server runs under Node in the spike
because it stands in for the user's project process; Vite does not load under Bun's isolated store, which
does not affect Perch code.

### Consequences
Task 1.19 implements `http.open` on the runner protocol with this frame model; task 1.18's path-mode proxy
and the tunnel share the same relay code.

## ADR-0038: Spike 0.4.10 — cloudflared is deferred; Tailscale Serve/Funnel is the documented alternative

- Status: accepted (spike outcome: deferred)
- Date: 2026-09-13
- Task: 0.4.10

### Context
Spec §9.3: a callback and a webhook must reach the api through the tunnel; the fallback is documenting
Tailscale.

### Decision
A Cloudflare tunnel token is not available here or in CI secrets. The spike ships the `tunnel` compose
profile and `check.ts` (callback-shaped GET and webhook-shaped POST through `PERCH_PUBLIC_URL`), gated in
`spikes.yml` on `TUNNEL_TOKEN`. `spikes/cloudflared/README.md` documents Tailscale Serve (tailnet HTTPS) and
Funnel (public HTTPS) as the alternative; both keep `PERCH_PUBLIC_URL` stable, which is all the CIMD document
and connector callbacks need.

### Consequences
The setup wizard (task 0.13) lists all four callback options; the tunnel profile stays in the compose file.

## ADR-0039: Migrations are embedded as text imports and applied under a session-level advisory lock

- Status: accepted
- Date: 2026-09-13
- Task: 0.5

### Context
Spec §9.1 says migrations are generated with drizzle-kit, committed, and run on boot under an advisory lock.
The compiled laptop binary has no migrations folder on disk, and drizzle's stock migrators read files
from disk; nested transactions are not available on PGlite, so a wrapping transaction with
`pg_advisory_xact_lock` cannot host drizzle's migrator.

### Decision
`scripts/embed-migrations.ts` regenerates `src/migrations/index.ts` from `drizzle/meta/_journal.json`,
importing each SQL file with `with { type: "text" }` so Bun embeds it. `migrateOnOneConnection(db)` builds
drizzle's `MigrationMeta[]` from those sources and calls the dialect's own `migrate` on a database bound to
exactly one connection, holding `pg_advisory_lock(7331003)` on that connection for the duration; every
`DbHandle` exposes `migrate()` (PGlite is one connection; Postgres opens a dedicated `max: 1` client).
`__drizzle_migrations` in the `drizzle` schema remains the record of what was applied.

### Consequences
`bun run db:generate` is `drizzle-kit generate` followed by the embed step, and CI fails when the embedded
index drifts from the journal (the invariant test lands with 0.15). Concurrent api instances boot safely.

## ADR-0040: messages.text_search is generated from the jsonb blocks with jsonpath

- Status: accepted
- Date: 2026-09-13
- Task: 0.5

### Context
Spec §6 declares `messages.text_search tsvector generated` but not from which column; the message body
lives only in the `blocks` jsonb array.

### Decision
`text_search` is `to_tsvector('english', jsonb_path_query_array(blocks, '$[*].text') || ' ' ||
jsonb_path_query_array(blocks, '$[*].code'))`: every block's `text` field and every code block's `code`
field are indexed, with no duplicated plain-text column. The GIN index sits on the generated column.

### Consequences
Interactive block labels (`text` on buttons, forms, approve/deny) are searchable too, which is what a
human expects from Slack-style search; the `english` configuration is a Phase 2 setting once locales
matter (task 2.4).

## ADR-0041: jobs rows carry an optional `key` so cron schedules are upserts

- Status: accepted
- Date: 2026-09-13
- Task: 0.6

### Context
Spec §6 lists the jobs columns (queue, payload, run_at, attempts, max_attempts, locked_by, locked_at,
last_error, cron) but gives cron rows no stable identity; re-registering a schedule on every boot would
duplicate rows.

### Decision
`jobs.key text` (nullable, unique where not null) identifies a schedule; `queue.schedule({ key, cron, … })`
upserts on it and `unschedule(key)` removes it. One-off jobs leave it null. The rest of the table follows
the spec exactly; the claim query and the partial `(queue, run_at) where locked_at is null` index are as
specified.

### Consequences
A small schema extension recorded here and in `packages/db/src/schema/jobs.ts`; migration `0002_jobs`.

## ADR-0042: The SDK generator runs on TypeScript 5.9 pinned inside packages/api-client

- Status: accepted
- Date: 2026-09-13
- Task: 0.7

### Context
`openapi-typescript` 7.13 builds its output with the TypeScript compiler API (`ts.factory`). The
TypeScript 7.0 package (ADR-0019) ships the native compiler and no longer exposes that API, so generation
crashed with `Cannot read properties of undefined (reading 'createKeywordTypeNode')`.

### Decision
`packages/api-client` declares `typescript` 5.9.3 as its own dev dependency. Bun's isolated linker resolves
`openapi-typescript`'s peer to that copy inside the workspace while every other workspace keeps 7.0.2 for
`tsc --noEmit`. No other package touches TypeScript 5.

### Consequences
`bun run sdk:generate` works from a clean install; Renovate keeps the 5.9 line pinned for this workspace
until `openapi-typescript` supports the 7.x package, at which point this ADR is superseded.

## ADR-0043: Perch-Version is enforced: an unknown version is a validation error

- Status: accepted
- Date: 2026-09-13
- Task: 0.7

### Context
Spec §7.1 versions the REST contract by the `Perch-Version` header but does not say what happens when a
client sends a version the server does not know.

### Decision
The api always answers with `Perch-Version: <current>`. A request without the header gets the current
contract. A request with a version outside `SUPPORTED_API_VERSIONS` gets a 422 `validation` error listing
the supported versions, so a client pinned to a future or retired contract fails loudly instead of
silently getting a different shape. The generated SDK sends the version it was generated from.

### Consequences
Introducing a breaking contract change means adding a version to the supported list and keeping the old
behaviour behind it until it is retired with a changeset.

## ADR-0044: An unauthenticated request is `forbidden` (403) with `details.reason = "unauthenticated"`

- Status: accepted
- Date: 2026-09-13
- Task: 0.8

### Context
Spec §7.8 fixes the error codes and their statuses (`forbidden` → 403) and has no `unauthorized` / 401
code. Routes still need to tell a client that has no session or token apart from one that has the wrong
role.

### Decision
`requireUser` throws `PerchError.forbidden("authentication required", { reason: "unauthenticated" })`.
The status and code stay inside the §7.8 table; the `reason` detail lets the web client redirect to
`/sign-in` while an authenticated-but-not-allowed call carries no such reason. Authentication itself is
one middleware on `/api/*`: a `pat_` bearer token resolves through `api_tokens` (sha256 hash lookup),
otherwise better-auth's session cookie resolves through `auth.api.getSession`. `/api/auth/*` is handed to
better-auth before that middleware runs.

### Consequences
No 401 or `WWW-Authenticate` challenge is ever emitted; SDKs treat `forbidden` + `reason:
unauthenticated` as "sign in". Task 0.9 layers `authorize()` (roles) on top of this identity step.

## ADR-0045: api tokens are `pat_` + 32 random bytes, stored as a sha256 hash, shown once

- Status: accepted
- Date: 2026-09-13
- Task: 0.8

### Context
Spec §6 stores `api_tokens.token_hash` and §7.1 accepts api tokens as bearer credentials, but neither
fixes the token format nor the hashing.

### Decision
A token is `pat_` followed by 32 bytes from `crypto.getRandomValues` in base64url. Only
`sha256(token)` is stored; the plaintext is returned once in the `POST /api/me/tokens` response
(`ApiTokenCreated.token`) and never listed again. Lookup is by hash; expired tokens resolve to nothing;
`last_used_at` is written at most once a minute per token to keep reads cheap. Scopes are the §6
`API_TOKEN_SCOPES` list; enforcement of scopes per route arrives with `authorize()` in 0.9. Tokens are
created only from a session (not from another token); listing and revoking work from either.

### Consequences
Rotating a token means creating a new one and revoking the old; there is no reveal endpoint. The `pat_`
prefix makes secret scanners and the bearer middleware able to recognise Perch tokens without a lookup.

## ADR-0046: Invites are 7-day hashed links returned to the inviter and logged until SMTP exists

- Status: accepted; amended by ADR-0199 (an invite records who sent it, and ends with them, with joining, or when it is cancelled)
- Date: 2026-09-13
- Task: 0.8

### Context
Spec §6 has `invites(token_hash, email, role, expires_at, accepted_at)` and §8 makes `PERCH_SMTP_URL`
optional with a console transport. The acceptance criterion is "invite accepted" end to end.

### Decision
- `POST /api/workspaces/{ws}/invites` (owner or admin; only an owner can invite an owner) creates a
  token `inv_` + 24 random bytes (base64url), stores its sha256 hash, sets a 7-day expiry, and returns
  `accept_url = <PERCH_PUBLIC_URL>/invite/<token>` to the inviter. The link is also logged at `info`
  (console transport) until email delivery lands with `PERCH_SMTP_URL`.
- `GET /api/invites/{token}` is public and returns the workspace name and slug, the role, a masked
  email, and a `pending | accepted | expired` status, so the web page can render before sign-in.
- `POST /api/invites/{token}/accept` requires a session whose email matches the invite (case-insensitive);
  it creates the membership once, marks the invite accepted, and publishes `member.added`.
  A second accept is `conflict`; a different user is `forbidden`; a non-member asking about a
  workspace gets `not_found` rather than a hint that it exists.

### Consequences
Possessing the link is not enough to join: the invited email must sign in, so a leaked log line does
not hand out a membership. Invites carry no workspace-scoped roles beyond owner/admin/member (§6).

## ADR-0047: Profile rows come from better-auth hooks; handles and slugs get numeric suffixes

- Status: accepted
- Date: 2026-09-13
- Task: 0.8

### Context
Spec §6 keeps the Perch `users` profile (handle, locale, tz, avatar) separate from better-auth's
`auth_user`, and requires unique handles and workspace slugs, but does not say how they are chosen.

### Decision
`databaseHooks.user.create.after` calls `ensureProfile`, which inserts the `users` row exactly once per
auth user (idempotent on `auth_user_id`) for every sign-up path: email + password, OIDC, and future
providers. The handle is the email's local part lowered and reduced to `[a-z0-9-]`, then `-2`, `-3`, …
until free. Workspace slugs derived from a name (`POST /api/workspaces` without `slug`) get the same
suffixing; an explicit `slug` must be free or the call is `conflict`. `PATCH /api/me` validates handles
against `^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$` and answers `conflict` when taken.

### Consequences
Sign-up never fails on a handle collision. Renaming a handle is explicit and validated; nothing else
depends on the handle being derived from the email.

## ADR-0048: Passkeys bind to the public origin; better-auth logs ride pino; the Vite origin is trusted in laptop mode

- Status: accepted; amended by ADR-0197 (the Vite origin is trusted only by an api that `bun run dev` started)
- Date: 2026-09-13
- Task: 0.8

### Context
`@better-auth/passkey` needs an `rpID` and `origin`; better-auth has its own logger; the Vite dev server
runs on a different origin (5173) than the api (3000) and better-auth rejects untrusted origins.

### Decision
`rpID` is the hostname of `PERCH_PUBLIC_URL` and `origin` is `PERCH_PUBLIC_URL` itself, so a passkey
registered on an instance keeps working across deploys of the same URL and never across instances.
better-auth's `logger.log` is routed into the pino logger (same redaction, same format) and disabled when
`PERCH_LOG_LEVEL=silent`. In laptop mode `http://localhost:5173` and `http://127.0.0.1:5173` are added
to `trustedOrigins`; team mode trusts only the public URL. The generic OIDC provider (`PERCH_OIDC_*`) is
configured through better-auth's `genericOAuth` plugin with PKCE and discovery, and the web client
starts it with `signIn.social({ provider: "oidc" })` (ADR-0034).

### Consequences
Changing `PERCH_PUBLIC_URL` invalidates existing passkeys (they are bound to the old rpID); the setup
wizard (0.13) warns about this. Password-reset links use the console transport until SMTP lands.

## ADR-0049: `GET /api/instance` publishes the sign-in methods an instance offers

- Status: accepted
- Date: 2026-09-13
- Task: 0.8

### Context
The sign-in page must know whether to show the single-sign-on button before anyone is signed in. Spec §7.1
lists no such endpoint; `/api/version` is about the build, not configuration.

### Decision
A public `GET /api/instance` returns `public_url`, `mode`, and `auth: { email_password, passkeys, oidc }`.
It is additive to §7.1 and is the endpoint the setup wizard (0.13) extends with `setup_complete`.

### Consequences
Instance facts that the client needs pre-auth go here, never into `/api/version`. Nothing secret is ever
returned from it (no issuer, no client id).

## ADR-0050: `routeTree.gen.ts` is committed; Playwright specs are `e2e/*.e2e.ts` against port 3999

- Status: accepted
- Date: 2026-09-13
- Task: 0.8
- Supersedes: the "git-ignored" note for `@tanstack/router-plugin` in ADR-0019/`docs/dependencies.md`

### Context
The TanStack Router plugin generates `apps/web/src/routeTree.gen.ts` during `vite build`/`vite dev`.
`bun run typecheck` runs `tsc --noEmit` per workspace without a build step, so an ignored file makes
typecheck depend on a prior build. Playwright discovers `*.spec.ts`, and so does `bun test`, which then
crashes on Playwright's `test()`.

### Decision
- The generated route tree is committed (Biome ignores it; the plugin rewrites it on every build).
- Playwright lives at the repo root: `playwright.config.ts` with `testDir: e2e`, `testMatch: *.e2e.ts`,
  two projects (desktop 1440×900 and a 390×844 mobile profile), and a `webServer` of
  `scripts/e2e-server.ts`, which builds `apps/web` (skip with `E2E_SKIP_BUILD=1`) and runs the api in
  laptop mode on port 3999 with `pglite://memory`, a throwaway data dir, and `PERCH_PUBLIC_URL` set so
  passkeys bind to `localhost`.
- `PLAYWRIGHT_CHROMIUM_EXECUTABLE` overrides the browser binary for environments where Playwright cannot
  download its Chromium (the pinned 1.62.1 expects revision 1234; the build container ships 1194, which
  runs the suite cleanly). CI installs the matching browser instead.
- Passkeys in tests use Chromium's virtual authenticator through CDP (`WebAuthn.addVirtualAuthenticator`
  with a resident, user-verified CTAP2 internal authenticator).

### Consequences
`bun run e2e` works from a clean checkout after `bun install` plus a browser. Every browser flow is
exercised at both spec viewports (§1.7) by default.

## ADR-0051: RBAC v0 is a role matrix plus token scopes in `@perch/policy`, hidden behind not_found for non-members

- Status: accepted
- Date: 2026-09-13
- Task: 0.9

### Context
Spec §6 fixes the three membership roles (owner, admin, member) and §9.1 requires
`authorize(ctx, action, resource)` from `packages/policy` in every handler, but the spec does not enumerate
which role may do what, nor how api-token scopes interact with roles. The policy.yaml evaluator (§5.7) is a
Phase 2 task (2.11) and needs the same entry point.

### Decision
`@perch/policy` exports a pure `authorize(ctx, action, resource)` over a role matrix (`ROLE_MATRIX`) and
per-action token scopes (`SCOPE_FOR_ACTION`):

| action | owner | admin | member | token scope |
|---|---|---|---|---|
| workspace.read, members.read | yes | yes | yes | read |
| workspace.update, members.invite, members.update_role, audit.read | yes | yes | no | admin |
| members.remove | yes | yes | self only | admin |
| workspace.delete | yes | no | no | admin |

Rules on top of the matrix: only an owner touches owners (removing, demoting, or promoting to owner);
nobody changes their own role; anyone may remove themselves; the last owner can neither leave nor be
demoted (a `conflict` with `reason: last_owner`, enforced in the service). `admin` implies `write`
implies `read`; sessions carry no scopes and are limited by role alone. The api's `authorize()` wrapper
loads the membership, sets `workspace_id` on the request log, turns `not_member` into `not_found`
(a workspace's existence is never revealed to outsiders) and every other denial into `forbidden` with
`details.reason` (`role`, `scope`, `self`) and `details.action`.

### Consequences
Every new workspace-scoped route adds its action to the matrix and calls `authorize()` first; repositories
still scope every query by workspace id (§9.1). Instance-level administration (`/api/admin/*`) is a
separate, later concept and is not modelled as a workspace role.

## ADR-0052: The audit log is an in-process bus subscriber with a workspace-scoped read endpoint

- Status: accepted; amended by ADR-0228 (what belongs to no workspace is in the log too)
- Date: 2026-09-13
- Task: 0.9

### Context
Spec §7.7: "WS fan-out, inbox, webhooks, and audit subscribe to the bus; features never write the audit log
directly", and `audit.logged` is itself a catalog event. Spec §7.1 lists only `/api/admin/audit`, an
instance-level endpoint, while task 0.9's criterion is that audit rows appear for workspace actions.

### Decision
`apps/api/src/audit/subscriber.ts` subscribes to `*` on the bus and writes one `audit_log` row per
workspace-scoped event (payloads carrying `workspaceId`), then publishes `audit.logged` for it. Excluded
as ephemeral: `typing`, `presence.changed`, `read_state.updated`, `session.delta`, `session.usage`,
`usage.recorded`, and `audit.logged` itself (no loops). The target is derived from the event name:
`member.*` → the user, `workspace.*` → the workspace, otherwise `<head>.*` → `<head>Id` when the payload
has one. `details` is the payload minus `workspaceId` plus the request id; `ip` and the request id come
from the envelope's `meta` (ADR-0053); the actor is the envelope's actor or `system`. The bus awaits
subscribers, so a handler's response is sent only after its audit row exists.
`GET /api/workspaces/{ws}/audit?before&limit&action` (owners and admins) reads the rows newest first;
`/api/admin/audit` (instance-wide) arrives with the admin settings work. `audit_log` is migration
`0003_audit` with exactly the §6 columns (a single `ts`, no updated_at).

### Consequences
Multi-node deployments (Redis bus, ADR-0005) must run the subscriber on exactly one node or make the insert
idempotent on the event id; that is part of the Phase 5 bus adapter. Adding an event to the catalog audits
it automatically unless it is added to the exclusion set.

## ADR-0053: Bus envelopes carry `meta` (request id, client ip) beside the actor

- Status: accepted
- Date: 2026-09-13
- Task: 0.9

### Context
The §6 `audit_log` has an `ip` column, but bus events (§7.7) carry only a payload and an actor; the audit
subscriber has no request context of its own.

### Decision
`BusEvent` gains an optional `meta: { requestId?, ip? }` (`eventMetaSchema` in `@perch/events`;
`PublishOptions.meta` in `@perch/bus`). Handlers build it once with `actorOf(c)` (actor + meta) and pass it
through services to `bus.publish`; `ip` prefers `X-Forwarded-For`/`X-Real-IP` (set by Caddy) and falls
back to the socket address. Nothing else from the request (headers, body, tokens) ever enters the
envelope.

### Consequences
Every service that publishes takes a `by: ActorContext`; tests can assert audit rows carry the caller and
ip. WS fan-out (0.10) strips `meta` before sending events to clients.

## ADR-0054: /api/ws authorizes per topic, sends a presence snapshot on subscribe, and hides the actor

- Status: accepted; amended by ADR-0199 (a subscription ends with the membership, the channel or the credential behind it) and ADR-0220 (who hears what on `ws:<id>`, and what a seq says)
- Date: 2026-09-13
- Task: 0.10

### Context
Spec §7.2 fixes the client ops (subscribe, unsubscribe, ping, typing, presence, resume) and the server
envelope `{ type, topic, seq, ts, payload }`, but not who may subscribe to which topic, how a tab learns
who is already online, or what happens when a resume falls off the replay buffer.

### Decision
- Upgrades require a signed-in user (cookie or bearer); otherwise the §7.8 `forbidden` body.
- Topics are authorized on subscribe: `ws:<id>` needs a membership, `channel:<id>` needs the channel's
  workspace membership and, for non-public channels, a channel membership, `inbox:<user>` must be the
  caller's own, `session:<id>` is refused until sessions land (task 1.x). Denials are `error` control
  envelopes on that topic with `not_found` (hidden existence), `forbidden`, or `validation`.
- Control envelopes share the §7.2 shape with `topic: ""` and `seq: 0` unless they are about a topic;
  `subscribed` carries the topic's current seq so a client knows where it stands. Subscribing to
  `ws:<id>` also sends `presence_snapshot` (`{ workspaceId, users: [{ userId, status }] }`), a control
  type added to the catalog's `WS_CONTROL_TYPES`.
- Presence is per user per workspace, counted per connection: a second tab does not re-announce,
  "online" from any tab beats "away", and only the last tab closing publishes `offline`.
  `presence.changed` and `typing` are real bus events (spec §7.7) but are not audited (ADR-0052).
- `resume { topic, after_seq }` replays from the bus buffer in order, then confirms with `subscribed`
  (`resumed: true, replayed: n`, seq = latest); a seq older than the buffer answers `resync { oldest,
  latest }` and the client refetches through REST. Typing is rate limited to one event per 1.5 s per
  channel per connection.
- Fan-out sends the payload only: the envelope's actor and request meta stay on the server.

### Consequences
The web client (`apps/web/src/lib/ws.ts`) keeps the last seq per topic and re-subscribes + resumes on
reconnect, and `usePresence(workspaceId)` is a React external store over the snapshot and changes. One
in-process presence registry means the Redis bus adapter (Phase 5) must also share presence.

## ADR-0055: The UI system: token names, the unified radix-ui package, cmdk, and `*.ct.tsx` component tests

- Status: accepted
- Date: 2026-09-13
- Task: 0.11

### Context
Spec §4 fixes the visual language (dark-first + light, neutral surface scale + one accent, semantic color
only where listed, 13/14 px sans, mono for code, 6 px radius, hairlines, 120–180 ms motion, reduced motion,
compact/comfortable density) and the component list, but not the CSS variable names, how Tailwind sees
them, which primitives library backs the shadcn base, or how component tests are laid out.

### Decision
- Tokens are `--perch-*` custom properties in `@perch/ui/tokens.css`: surfaces `base | surface | raised |
  overlay`, text `fg | fg-muted | fg-subtle`, `border | border-strong`, one `accent` (+ `accent-fg`,
  `accent-soft`), and the semantic set `danger`, `warning` (permission amber), `success`, `bot`,
  `diff-add`, `diff-remove`, and the seven work item states. Light is the `:root` default, dark comes from
  `prefers-color-scheme` or `data-theme="dark"`, `data-density="compact"` tightens rows and spacing, and
  reduced motion zeroes the motion tokens. The same file carries the Tailwind v4 `@theme inline` mapping,
  so apps use `bg-surface`, `text-fg-muted`, `border-border`, `w-rail`, `min-h-touch`, and so on.
  Apps add `@source "../../../packages/ui/src"` because Tailwind v4 skips linked packages.
- The shadcn base is hand-written on the unified `radix-ui` package (ADR-0023): Button (cva variants),
  IconButton (label required), Input, Textarea, Label, Field (ids for hint/error wiring), Separator,
  Badge/BotBadge, Avatar, Kbd (⌘ on Mac, Ctrl elsewhere), Tooltip, Dialog (center/right/bottom), Sheet.
- Shell components: Shell (rail | sidebar | main | panel + drawer; below 768 px main only with
  MobileTabBar, sidebar and panel as sheets), Rail (tablist with arrow keys, workspace switcher, avatar),
  Sidebar/SidebarSection/SidebarItem, Panel, Drawer (tablist), Peek (right sheet, bottom on phones,
  "Open full"), CommandPalette (cmdk in a Radix dialog, ⌘K hook that yields to a focused editor
  selection), Composer skeleton (Enter sends, Shift+Enter newline, Esc cancels, drafts in localStorage per
  key, toolbar wraps Markdown), EmptyState. Keyboard: ⌘B sidebar, ⌘. panel, ⌘J drawer.
- `useTheme()` persists theme + density in localStorage and applies the attributes; `initTheme()` can run
  before React to avoid a flash.
- Component tests are `src/**/*.ct.tsx` (so `bun test` never loads them), run by
  `bun run ct` → `playwright test -c playwright-ct.config.ts` in packages/ui at 1440 px and a 390 px
  mobile profile, with the harness applying theme/density from `hooksConfig`; every test runs axe and
  expects zero violations. Demo components live in `*.demo.tsx` because CT mounts importable components
  only.

### Consequences
Later components (MessageList, Thread, DiffView, Board, …) extend this package and its CT suite; the
tokens are the only place colors are defined. Fonts are declared (Inter/Geist, JetBrains Mono) but not
bundled yet; the system stack stands in until the fonts ship with the web app.

## ADR-0056: The web shell's URLs, shell state per mode, and committed screenshots

- Status: accepted
- Date: 2026-09-13
- Task: 0.12

### Context
Spec §4 fixes the shell, the six rail tabs, the mobile tab bar (Home, Work, Inbox, Code, More), empty
states, and "widths/state remembered per mode", and says every object has a stable URL, but not the URL
scheme, where user settings live, or what a brand-new user sees before the demo workspace (0.13) exists.
The task asks for 390 px and 1440 px screenshots "in the PR", and this delivery has no PR (ADR-0018).

### Decision
- URLs: `/$workspace/$mode` with the workspace slug and `mode ∈ home | code | work | bots | inbox |
  search`; `/$workspace/settings` for workspace settings; `/settings/profile` and `/settings/security`
  for the account (workspace independent, rendered in the shell with the last workspace); `/welcome`
  to create a (first or another) workspace; `/` redirects to the remembered workspace's Home, the first
  membership, or `/welcome`. Sign-in, sign-up, and invite pages stand alone outside the shell.
- Route data: `_app` checks the session in `beforeLoad` (redirect to `/sign-in?redirect=…`) and
  preloads `me` and the memberships through the query client; `$workspace` resolves the slug once
  (`notFound` otherwise) and passes the workspace down as route context.
- Shell state (sidebar, panel, drawer) is stored in `localStorage` under `perch.shell.<mode>`; mobile
  sheets are transient. The last workspace is stored under `perch.workspace`.
- Mobile "More" is a bottom sheet with Bots, Search, the workspace switcher, Profile, Security,
  Workspace settings, and Sign out. The rail's account button opens the same entries as a dialog.
- Home shows the members with live presence (0.10) until channels arrive; every other mode renders its
  sidebar sections and a one-line empty state that names the phase that fills it.
- The e2e shell spec (`e2e/shell.e2e.ts`) runs axe with the page-level rules on every page and, with
  `E2E_SCREENSHOTS=1`, writes the 1440 px and 390 px screenshots to `docs/screenshots/0.12/`, which are
  committed in place of PR attachments.

### Consequences
Later phases add routes under `/$workspace/<mode>/…` (channels, projects, items) without moving anything;
the demo workspace (0.13) replaces `/welcome` as the first-run landing. Screenshots are regenerated with
the same command when the shell changes.

## ADR-0057: The setup wizard is one POST, gates sign-ups, and confirms PERCH_PUBLIC_URL instead of overriding it

- Status: accepted
- Date: 2026-09-13
- Task: 0.13

### Context
Spec §8 and task 0.13 ask for a setup wizard (admin, workspace, PERCH_PUBLIC_URL, telemetry checkbox) after
`docker compose up`. The spec does not say who may sign up before the admin exists, nor whether the wizard
can change `PERCH_PUBLIC_URL`, which the api reads from the environment and which passkeys (rpID), OAuth
callbacks, and every deep link depend on.

### Decision
- `GET /api/instance` reports `setup_complete` and `telemetry`; the web app redirects every entry point
  (`/`, the shell, sign-in, sign-up) to `/setup` until setup is complete, and `/setup` redirects away
  afterwards.
- `POST /api/setup` (public, once) creates the admin through better-auth's server API (returning the
  session cookie), the admin's Perch profile, the first workspace (owner), the random `instance.id`
  (telemetry.md), `instance.admin_user_id`, `telemetry.enabled`, `instance.public_url`, and
  `setup.completed` in `instance_settings`. A second call is `conflict`.
- Before setup, `POST /api/auth/sign-up/*` answers `forbidden` with `reason: setup_required`, so nobody
  can create an account ahead of the admin.
- The wizard shows the configured `PERCH_PUBLIC_URL` and requires the submitted value to match it (a
  mismatch is a `validation` error carrying the configured value and the hint to change `.env`); it never
  overrides the environment.
- Telemetry is effective when either `PERCH_TELEMETRY` or the wizard's setting is on; the ping itself
  arrives with the telemetry endpoint (docs/telemetry.md).
- Tests and the e2e server complete setup programmatically (`completeSetup`) so every other flow starts
  from a set-up instance; `e2e/00-setup.e2e.ts` drives the wizard through the UI when the server is started
  with `E2E_SETUP=wizard`.

### Consequences
The demo workspace (`PERCH_DEMO_WORKSPACE`, spec §4 first run) can be seeded by the same step later without
changing the endpoint. Instance administration (`/api/admin/*`) keys off `instance.admin_user_id`.

## ADR-0058: Deploy layout: GHCR image names, the runner base scope, the Caddy DNS module, compose-derived DATABASE_URL

- Status: accepted
- Date: 2026-09-13
- Task: 0.13

### Context
Spec §8 names the compose services, the two application images, and the Caddyfile shape, but leaves the
registry names, how the api image gets Node for the Vite build, what "Dockerfile.runner base" contains in
Phase 0, how Caddy gets its DNS-challenge module, and where the Postgres password comes from.

### Decision
- Images: `ghcr.io/12burb/perch-api`, `ghcr.io/12burb/perch-runner`, `ghcr.io/12burb/perch-caddy`, all
  tagged by release (`PERCH_IMAGE_TAG`, which `perch init` pins to the CLI's version; `latest` before the
  first release). Upstream pins resolved from Docker Hub on 2026-09-13: `oven/bun:1.3.11`,
  `node:24.21.0-bookworm-slim` (Node LTS, used only to copy the `node` binary into the Bun build stage
  because Vite runs under Node, ADR-0037), `ubuntu:24.04`, `caddy:2.11.4`, `pgvector/pgvector:0.8.6-pg16`,
  `ollama/ollama:0.34.0`, `cloudflare/cloudflared:2026.9.1`; uv 0.12.13 from PyPI.
- `Dockerfile.api` is two stages: full install + web build, then a slim runtime that copies
  `node_modules` and the TypeScript sources (Bun runs them directly), runs as the image's `bun` user,
  exposes 3000, and takes `api | worker | supervisor` as its command.
- `Dockerfile.runner` (Phase 0) is the base only: Ubuntu 24.04, Bun, Node (tarball verified against
  SHASUMS256), Python + uv, git, ripgrep, tmux, Playwright Chromium, the `perch` user, `/data/homes` and
  `/data/projects`. The runner agent, the pinned OpenCode binary, and the official CLIs are Phase 1
  (tasks 1.1–1.3) and layer on this image.
- `Dockerfile.caddy` builds Caddy with one `caddy-dns` module chosen at build time
  (`CADDY_DNS_MODULE`, default `github.com/caddy-dns/cloudflare`); `perch init` writes the wildcard
  Caddyfile only when a preview domain is given (ADR-0036).
- Compose derives `DATABASE_URL` from `POSTGRES_PASSWORD` (generated by `perch init`) unless `.env`
  sets it; the supervisor is the only service mounting the Docker socket (spec §1.6), asserted by a test.
- The Phase 0 build environment has no Docker daemon, so the images and the "fresh Ubuntu VM" criterion
  are exercised by the compose smoke job in CI (task 0.15), not here.

### Consequences
Renovate tracks the image tags and the version build args. Anyone can `docker build` the three images from
the repo root. A different DNS provider means rebuilding the Caddy image with another module.

## ADR-0059: Laptop mode: RunnerLink, the in-process runner stub, directory backups, and what doctor checks

- Status: accepted
- Date: 2026-09-13
- Task: 0.14

### Context
Spec §2 makes `perch` a single binary running api + web + an in-process runner on PGlite; task 0.14 asks
for `perch dev` with an in-process runner stub, `perch doctor`, and `perch backup|restore`, smoke-tested on
Linux, macOS, and Windows. The §7.6 protocol is a WebSocket; the in-process runner has no socket. The
spec does not define the backup format or the doctor's checks.

### Decision
- `@perch/events` gains `RunnerLink`: a transport-agnostic runner (id, register info, `call(method,
  params)` for api→runner requests, `onNotification` for runner→api methods, `close`). The api keeps a
  `RunnerRegistry` (`deps.runners`; heartbeats, load, sessions, per-workspace lookup) and
  `GET /api/health` reports `checks.runners` and `mode`. Hosted and local runners (tasks 1.2, 1.3) wrap
  their WebSocket in the same interface.
- `@perch/runner` exports `createInProcessRunner()`: registers as a `local` runner named after the host,
  heartbeats, validates every request against §7.6, answers `ports.list` with no ports, and refuses every
  other method with JSON-RPC -32601 and an `arrives` hint until Phase 1 lands the PTY, engines, fs, git,
  and preview pieces. `perch dev` attaches it to the booted api.
- `perch dev` binds 127.0.0.1 by default, uses `~/.perch` (`data/` for PGlite, `files/`, `master.key`),
  derives `PERCH_PUBLIC_URL` from host and port, runs the jobs worker in-process, and stops on
  SIGINT/SIGTERM. `--port 0` picks a free port for smoke tests (with a warning, since the public URL
  then differs).
- Backups are directories: `pglite.tar.gz` from PGlite's `dumpDataDir()` (consistent because PGlite is
  single-process; `perch dev` must be stopped), `files/`, `master.key`, and `manifest.json`
  (`format: perch-backup, version: 1`). `perch restore` loads the tarball through PGlite's
  `loadDataDir` into a fresh directory, verifies it opens, then swaps it in; it refuses a non-empty data
  dir without `--force`. No tar or zip dependency; Postgres deployments use `pg_dump` (docs/deploy.md).
- `perch doctor` checks: Bun ≥ 1.3.11, data dir writable, PGlite opens and migrations are current
  (applying pending ones), master key presence, port availability, the web build, `git` and `docker`
  on PATH; required failures exit 1; `--json` for scripts.
- The laptop smoke test (`apps/cli/test/laptop.test.ts`) spawns `perch dev --port 0`, checks health,
  the instance facts, the setup page, then doctor, backup, and restore; the OS matrix runs it in CI (0.15).

### Consequences
`perch migrate --to-compose` (spec §2) can build on the same backup manifest. The binary build must embed
the web dist and the migrations (text imports already cover the SQL); that is the release workflow's job.

## ADR-0060: The pipeline: what runs where, the budgets, embedded web assets in the binary, and release semantics

- Status: accepted
- Date: 2026-09-13
- Task: 0.15

### Context
Spec §8 lists the CI steps and the release outputs but not how the jobs split, what "perf audit"
measures before task 2.20, how a single `perch` binary serves the web app, what the npm package is
called, or how pre-releases differ.

### Decision
- `ci.yml` splits into `check` (lint, typecheck, unit tests on PGlite and a Postgres service, SDK
  drift), `e2e` (web build, perf budgets, component tests, Playwright from the wizard with axe),
  `laptop-smoke` (Linux, macOS, Windows), and `compose-smoke` (real images, `perch init`, compose, the
  wizard through Caddy, then Trivy). CodeQL is weekly; DCO per pull request; changesets keep a version
  pull request on main.
- Perf budgets (`bun run perf`): initial JS + CSS ≤ 180 KB gzip, total JS ≤ 320 KB gzip, CSS ≤ 48 KB
  gzip, and one WS envelope ≤ 1 KB for representative presence, typing, message, and session-delta
  events. Task 2.20 extends this script.
- The compiled binary embeds the web app: `scripts/embed-web.ts` generates `web-assets.gen.ts` with
  one `with { type: "file" }` import per dist file, the api serves the map with the SPA fallback
  (`AppOptions.webAssets`), and the committed placeholder keeps the map empty so source runs serve
  `apps/web/dist`. The npm package `perch-dev` (bin `perch`) is a Bun-bundled script with `web/` beside
  it; it needs an installed Bun.
- Images are `ghcr.io/<owner>/perch-{api,runner,caddy}`, `linux/amd64` + `linux/arm64`, cosign keyless
  signatures and an attested SPDX SBOM per image. A tag with a pre-release suffix publishes the images
  tagged with that version only (no `latest`, no `major.minor`), marks the GitHub release as a
  pre-release, and publishes npm under `next`.
- Actions are pinned to major tags resolved on 2026-09-13; Renovate pins digests from its first run.
- Docs deploy is deferred to the docs site (Phase 4); `openapi.json` ships as a release asset.

### Consequences
A tagged pre-release exercises the whole release path without touching `latest`. The compose smoke is
the "fresh Ubuntu VM" check for task 0.13.

## ADR-0061: Timestamp parameters go through the column encoders, never as a bare Date in a sql template

- Status: accepted
- Date: 2026-09-14
- Task: 0.6 (found by the task 0.13 compose smoke)

### Context
The first compose smoke booted the api on postgres.js and the jobs worker crashed on its first claim:
`TypeError: The "string" argument must be of type string ... Received an instance of Date` inside
postgres.js's `Bind`. Drizzle's postgres-js driver replaces the postgres.js serializers for the timestamp
types (oids 1082, 1083, 1114, 1184) with identity functions, because drizzle maps Dates to ISO strings
itself in every column encoder. A `Date` interpolated straight into a `` sql`…` `` template has no column
encoder, so it reaches postgres.js as a Date and the transparent serializer hands it to
`Buffer.byteLength`. PGlite's driver serializes Dates on its own, which is why every unit test passed.

### Decision
Timestamp (and every other typed) parameter is bound through a column encoder: the drizzle operators
(`eq`, `lt`, `lte`, `gt`, `gte`, `between`, `inArray`, …) and `.set({ column: value })` do this; inside a
raw template use `sql.param(value, column)`. A bare `Date` in a `` sql`…` `` template is a bug. The jobs
claim query is built from operators, and the `@perch/jobs` suite runs on Postgres as well as PGlite
whenever `PERCH_TEST_DATABASE_URL` is set (the CI `check` job), so the postgres.js binding path is
covered where it differs.

### Consequences
Suites for code that issues queries run on both drivers when they can (the `queueSuite`/`schemaSuite`
pattern); the compose smoke stays the last line of defence for the team-mode wire path.

## ADR-0062: The api image ships a production-only runtime tree on an updated base image

- Status: accepted
- Date: 2026-09-14
- Task: 0.13 (found by the task 0.15 compose smoke)

### Context
The first image that reached Trivy carried the whole monorepo install: Vite's esbuild and the native
TypeScript compiler (Go binaries with dozens of fixed HIGH/CRITICAL CVEs), the spikes' dependencies
including a 180 MB OpenCode binary, and the web and runner dependency trees. The base image was also
behind on Debian security updates (54 fixed findings). The compose smoke gates on Trivy with
`ignore-unfixed` and `CRITICAL,HIGH`, so the image has to be clean rather than the scan relaxed.

### Decision
- The build stage keeps the full install (the web build needs it) and then assembles `/prod`: every
  workspace manifest (the frozen lockfile requires them), `apps/api`, `packages`, `apps/web/dist`, and
  `bun install --frozen-lockfile --ignore-scripts --production --omit=peer --filter @perch/api`. Bun's
  isolated store never prunes in place, which is why the runtime tree is installed fresh instead of
  pruned. `--omit=peer` keeps better-auth's optional `drizzle-kit` peer, and esbuild with it, out; every
  peer the api needs is one of its direct dependencies. `--filter @perch/api` limits the install to the
  api and the workspaces it links (bus, db, events, jobs, policy, vault).
- The runtime stage copies `/prod` as `/app` and runs `apt-get upgrade` before dropping to the `bun` user.
- Spike packages declare their libraries as devDependencies: they are test-only and never belong in a
  production install.

Locally the tree is 151 MB (138 MB of dependencies, 174 store entries, no native binaries) and boots the
api through migrations, the setup wizard, sign-in, and the web app.

### Consequences
A runtime import of anything outside the api's dependency graph fails in the image, which is the
intended signal: a workspace the api starts to import goes into `apps/api/package.json`, and the
filtered install follows it. The Trivy image scan stays a hard gate; base-image findings the Debian
archive has not fixed are excluded by `ignore-unfixed`.

## ADR-0063: The desktop app is laptop mode in the platform webview, driven from Bun

- Status: accepted
- Date: 2026-09-14
- Task: beyond §11 (D.1); asked for after Phase 0

### Context
The spec ships Perch as a web app (a PWA) and a `perch` binary; "desktop" in §11 means the desktop
viewport. The request was desktop software people can open on their machine. The ground rules
constrain the answer: TypeScript end to end and Bun as the runtime, so Electron (a Node main process
and a bundled Chromium) and Tauri (Rust in the repo) are out.

### Decision
- **`apps/desktop`, one binary `perch-desktop`.** It calls `startLaptop()` (extracted from `perch dev`
  into `apps/cli/src/laptop.ts`) in the same process and shows the app in the platform webview through
  `@webviewjs/webview` 0.4.5: an N-API binding to tao and wry (Tauri's windowing and webview crates)
  with prebuilt binaries per platform, Bun support, and a non-blocking event pump, so the in-process
  server keeps serving while the window is open. Rust stays upstream, like bun-pty. `webview-bun`
  (bun:ffi) was the alternative: it blocks the event loop, needs GTK 4 and WebKitGTK 6 on Linux, and
  had no release in over a year.
- **A fixed port, `localhost`.** The window opens `http://localhost:47160` (`--port`). A stable origin
  keeps the session cookie and passkeys across restarts; `localhost` because an IP address is not a
  valid passkey relying party. If a Perch already answers there, the app attaches instead of booting a
  second server; `--url` opens a team instance with no local server.
- **Data beside laptop mode.** `~/.perch` (shared with `perch dev`); the window's cookies, storage, and
  cache in `~/.perch/desktop/webview` through a persistent WebContext (on Windows that is the WebView2
  user data folder, which must never sit beside the executable). Closing the window stops the server.
- **Built per platform.** The addon is installed per platform, so the release workflow builds the app
  on one runner each for Linux x64 and arm64, macOS arm64, and Windows x64: on Windows with the icon,
  product metadata, and no console window (`--windows-*` flags of `bun build --compile`); on macOS as
  an unsigned `Perch.app` bundle zipped with `ditto`. Intel macOS waits for a runner or a signing
  decision. The icon is drawn in `apps/desktop/assets/icon.svg` and rendered by `scripts/make-icons.ts`.
- **Verified where a window can open.** Unit tests cover the flow with fakes; `--check` loads the real
  addon and names the engine version; `--smoke` (a throwaway laptop mode, one window, closed after the
  first page load, every step traced) runs from the test suite in a child process with a hard kill, and
  from the compiled binary behind a watchdog, under xvfb on Linux and natively on macOS and Windows in
  the laptop-smoke job, with `PERCH_DESKTOP_NATIVE=1` so nothing skips in CI. A platform that stalls
  inside its webview blocks that process's event loop, which is why the smoke never runs in-process.

### Consequences
The desktop app is a thin shell: every feature stays in the web app and the api, and the shell has no
IPC surface of its own. Linux needs `libwebkit2gtk-4.1` and `libxdo` installed.

**Windows runs the native loop, with the server in a second process.** The addon's timer-driven
`pumpEvents()` is unreliable on Windows: it calls tao's `run_return`, which leaves its loop only when a
message arrives after the exit flag is set, and the internal paint that carries `MainEventsCleared`
can be starved by other traffic, so a pump can block JavaScript indefinitely (CI showed a blank window
and a frozen thread; a keep-alive `WM_TIMER` did not help). So on Windows `window.ts` calls
`runSync()`, tao's own loop, on the main thread, and `laptop-child.ts` runs laptop mode in a child
process of the same binary (`perch-desktop --serve`, which prints one JSON line when it listens and
stops when its stdin closes, so the server never outlives the window; the parent forwards the child's
output, and when the parent has no standard streams of its own, a console-less binary started by a
click, everything goes to `<data-dir>/desktop/perch-desktop.log`). A Bun worker thread was the
first design and worked from source, but the compiled binary on Windows resolves an embedded worker
entrypoint to a disk path under `B:\~BUN\root` and fails with ENOENT (Linux resolves the same
`file:///$bunfs/...` URL fine); a process of the same executable has no such path. Page events cannot
reach JavaScript while the loop runs, so `--smoke` closes the window from a third process
(`--close-window <hwnd>`, `PostMessageW(WM_CLOSE)` through `bun:ffi`) after 8 s and the test verifies
the page load from the server's request log. macOS and Linux keep the pump and the in-process server
(`PERCH_DESKTOP_SERVER=child` selects the two-process layout anywhere, so the tests cover it on every
platform); the pump path also re-navigates once after 1.5 s when a webview dropped the navigation
requested at creation. The pump behaviour is an upstream (webviewjs/webview) follow-up. Signing and
notarization (macOS), an installer (Windows), tray and auto-start, and an Intel macOS build are follow-ups.

## ADR-0064: No paid plans; every model is the user's own

- Status: accepted
- Date: 2026-09-14
- Task: maintainer direction (2026-09-14), outside the task queue

### Context
The spec describes a self-hosted product with a `workspaces.plan` column (default `self-hosted`, §6) and
three credential lanes for API keys, local models, and vendor subscriptions (§3.6). The maintainer set the
direction explicitly: Perch will not include any paid plans; it is open source, and anyone can connect
their own models to the platform.

### Decision
Perch has no paid plans, tiers, seats, metering, license keys, or hosted upsell, and no feature is gated
on a plan. Models are always the user's own: Lane A, API keys and OpenAI-compatible endpoints (Ollama, LM
Studio, vLLM, llama.cpp, OpenRouter, and any other), vaulted at user or workspace scope; Lane B, vendor
subscriptions inside an endorsed engine, personal and never proxied; Lane C, official CLIs under the
user's own login. `workspaces.plan` stays as a deployment descriptor, `self-hosted` being its only value,
naming how an instance runs and never what it pays for: shipped migrations are never edited (§9.1) and
the column costs nothing. "A paid key" in the Phase 1 exit criterion means a paid provider API key the
user owns, not a Perch plan.

### Consequences
No billing tables, no plan checks in `packages/policy`, no license keys, nothing to unlock. The cost shown
on the Environments page (§3.2) is the user's own provider spend, for their information. A hosted
component, if one ever exists (Perch Link, an optional OAuth broker in the spec's "Later" list), would be
an open-source convenience and never a plan; this ADR is revisited before any such change. The README
states the policy where new users read first.

## ADR-0065: The maintainer's agent sessions push to main directly

- Status: accepted
- Date: 2026-09-14
- Task: maintainer direction (2026-09-14), outside the task queue

### Context
AGENTS.md §2 prescribed a branch and a PR per task. The repository had no base branch until PR #1 created
`main`, and the maintainer, the only committer, directed that changes go straight to `main` from now on.

### Decision
The maintainer's agent sessions commit on `main` and push once the local gate is green (`bun run check`
and the relevant Playwright spec). One task per commit series; the commit body carries the PR template's
content; `TASKS.md` marks `[x]` with the commit rather than a PR link. CI on `main` (`ci.yml`, and
`spikes.yml` when spikes or the lockfile change) is the gate after the fact: a red `main` is fixed forward
before any other work starts. Outside contributors keep the branch-and-PR flow of `CONTRIBUTING.md` with
the DCO check on every pull request.

### Consequences
Task evidence lives in commit messages and `TASKS.md`. A release is cut by running `bun run version`,
committing, and running `release.yml` (a `v*` tag, or a manual run with the version, which creates the
tag), which produces binaries, desktop apps, images, and a GitHub release. `changesets.yml` is a manual
workflow that opens a "Version Packages" pull request for anyone who prefers that flow; it needs the
repository setting that lets Actions open pull requests, which the direct flow does not.

## ADR-0066: The runner control channel: register as a request, per-connection capability secrets

- Status: accepted; amended by ADR-0199 (a connect token ends when the machine's owner leaves the workspace) and
  ADR-0205 (a token is renewed while it is used, and is for one machine; the api's clock)
- Date: 2026-09-14
- Task: 1.1

### Context
Spec §7.6 fixes the wire: JSON-RPC 2.0 over one WebSocket the runner opens with a connect token,
runner → api notifications, api → runner requests each carrying `workspace_id`, `user_id`, and a
per-request capability token the runner verifies. It leaves open how a runner learns its identity, what
signs the capability tokens, what a connect token is, and how liveness is decided.

### Decision
`runner.register` is a JSON-RPC request (the first message, within 5 s), answered with
`{runner_id, cap_secret, heartbeat_ms}`; every other runner → api message is a notification. The
`cap_secret` is 32 random bytes per connection; capability tokens are HMAC-SHA256 over
`{ws, user, method, exp}` (`packages/events/runner-cap.ts`, Web Crypto only so the same code runs in
the api, the runner, and the browser), minted by the api's `RunnerLink` for each request and good for
60 s; the runner verifies signature, expiry, and claims before dispatching (`-32001` on failure) and, for
local and remote kinds, refuses other users without a grant (`-32003`). A connect token is `prt_` plus
32 random bytes, stored as a sha256 hash in `runner_tokens` with a 30-day default expiry and a
revocation timestamp; the token's runner row fixes the kind, so a registration claiming another kind is
refused. Heartbeats run every 15 s; three missed ones close the socket; a closed socket detaches the
link, marks the row offline, and publishes `runner.offline`. `runner.registered` is published on every
registration (it carries the kind) and `runner.online` only on the offline → online transition. The
runner reconnects with jittered exponential backoff (1 s to 30 s) and gives up after three refused
upgrades so a supervisor sees the exit. The hosted entrypoint (`apps/runner/src/main.ts`) reads
`PERCH_API_URL` and `PERCH_RUNNER_TOKEN`; the runner image builds the agent's production tree the way
the api image does (ADR-0062) and runs it as the entrypoint, so its Docker context is the repository
root. The in-process runner shares the handler table and the capabilities shape and skips the
capability check (one process, no socket).

### Consequences
The registry, the in-process runner, and the socket link all satisfy `RunnerLink`, whose `call` takes
the request without `cap`. Everything a later task adds to a runner is a handler in
`apps/runner/src/handlers.ts` plus its §7.6 schema; the channel needs no change. The runner image is
built only by the release workflow (its Chromium download is too heavy for the compose smoke); a broken
agent build shows up there, not in CI.

## ADR-0067: The supervisor: jobs as the api → supervisor channel, one container per scope, idle by heartbeat

- Status: accepted; amended by ADR-0205 (what idle means, whose a container is, the image)
- Date: 2026-09-14
- Task: 1.2

### Context
Spec §3.1 gives the supervisor the Docker socket and one runner container per workspace with limits and
idle stop; §8 names the knobs (mode, image, limits, idle minutes). It leaves open how the api asks for a
container from another process, how "idle" is known outside the api, what a shared runner is in the
schema, and where the volumes come from.

### Decision
The api and the supervisor share the database, so the jobs queue (`packages/jobs`) is the channel:
`requestRunner(queue, workspaceId)` enqueues `supervisor.ensure`; the supervisor's worker ensures a
running container for that scope (idempotent, one in-flight ensure per scope). A hosted runner's row
carries `container_id`; a shared runner (`PERCH_RUNNER_MODE=shared`) is a row with a null
`workspace_id`, the meaning the registry already gave workspace-less runners (every workspace may use
it), so `runners.workspace_id` became nullable (migration 0004) and the `runner.*` bus events carry a
nullable workspaceId. Idleness is recorded by the api's channel on every heartbeat: `idle_since` is set
when a heartbeat carries no sessions and cleared when it carries some; the supervisor stops and removes
containers idle past `PERCH_RUNNER_IDLE_MINUTES`, and containers whose runner has been offline that long.
Containers carry `dev.perch.role`, `dev.perch.workspace`, and `dev.perch.runner` labels, a
`RestartPolicy` of unless-stopped, the parsed limits as `NanoCpus`, `Memory`, and `PidsLimit`, the homes
and projects volumes, and the compose network; the volume and network names come from the environment
or, by default, from the supervisor's own container (inspected by hostname), so compose project names
need no configuration. Per-user homes are directories under the shared homes volume
(`/data/homes/<user>`), one volume per instance rather than per user. Runner containers reach the api at
`PERCH_RUNNER_API_URL` (`http://api:3000` in compose). Reconciliation at start removes containers no row
owns and clears rows whose containers are gone. The Docker Engine sits behind a small interface
(`supervisor/docker.ts`): the lifecycle is unit-tested with a fake, and `supervisor.docker.test.ts`
drives the real daemon with a stock image wherever one exists (the CI check job).

### Consequences
Nothing else in the api touches Docker. Anything that needs a runner (sessions, terminals, clones)
calls `requestRunner` and waits for `runner.online`. Idle stop trusts heartbeats: a runner that lies
about sessions stays up. The Docker path is exercised by the CI check job, not by the compose smoke.

## ADR-0068: Local runners: a token from the Environments page, the owner from the api

- Status: accepted
- Date: 2026-09-14
- Task: 1.3

### Context
Spec §3.2: `perch runner connect <workspace>` on a machine you own opens the outbound socket and
registers as one of your environments, serving only you. It does not say how the machine learns which
Perch and which workspace it belongs to, how it proves who it is, or where the Environments page lives.

### Decision
A member registers a machine on the workspace's Environments page ("Connect a machine"): the api
creates a runner row (kind local or remote, `owner_user_id` = the member) and mints its connect token,
returned once inside the full command (`perch runner connect <public url> --token prt_… --name …`).
The workspace is therefore implied by the token, not typed on the command line; the command's first
argument is the api URL. The api's `runner.register` answer carries `owner_user_id`, so the runner
enforces owner-only access from the row rather than from a flag the person could get wrong. Any member
may connect a machine (`runners.connect`); a runner's owner or a workspace admin removes it
(`runners.remove` for others' runners), which deletes the row, cascades its tokens, and closes a live
socket. The Environments page lives with the settings pages (`/<workspace>/environments`, in the settings
sidebar and the command palette) and refetches on every `runner.*` event of the workspace topic, so a
machine shows Online without a reload. The e2e spec drives the real runner agent under Bun with the token
the page minted, at 390 px and 1440 px, and checks the page with axe.

### Consequences
Hosted runners never appear on the connect path (the supervisor mints their tokens). Grants for other
users on a local runner are a later task; until then a local runner refuses them. The `perch` binary
gains a long-running `runner connect` command whose exit code 1 means the api refused the token.

## ADR-0069: Projects: a directory per project on a runner, set up through two additive runner methods

- Status: accepted; amended by ADR-0205 (which runner a project goes to and stays on, and the wait for one)
- Date: 2026-09-14
- Task: 1.4

### Context
Spec §5.1 lists how a project comes to be (empty, upload, clone over HTTPS with a token or SSH with
a per-workspace deploy key; a project volume in the runner; `.perch/project.json` read and validated;
`devcontainer.json` honored) and §7.1 names the routes (`/api/workspaces/{ws}/projects` + `clone`).
The §7.6 runner protocol has no method that creates a project directory: `git.*` operates on an
existing checkout, `worktree.create` on an existing repository, and `fs.write` takes text. Nothing
says where the directory lives, who runs the clone, how credentials reach git without touching a log
or a command line, or how `key`, status, and the two files map onto the `projects` row.

### Decision
- **Two additive api → runner methods** (a §1.5 deviation, recorded here and in the protocol test's
  additive list): `project.setup` (`source` = empty | upload | clone with optional `auth`) returns the
  checkout facts plus the parsed `.perch/project.json` and `devcontainer.json` (JSONC via `Bun.JSONC`)
  and the `postCreateCommand` outcome; `project.remove` deletes the directory. `fs.write` gains
  `encoding: "utf8" | "base64"` so uploads carry binary files. Everything else (validation, defaults,
  status) stays on the api side, so runners stay dumb and interchangeable.
- **Location**: `<root>/<workspace id>/<project id>`; root `/data/projects` in the runner image (the
  compose `projects` volume the supervisor mirrors into runner containers), `<data dir>/projects` in
  laptop mode and for `perch runner connect`, overridable with `PERCH_PROJECTS_DIR`.
- **Credentials never on argv, never stored**: a token reaches git through a credential helper that
  reads two environment variables; a deploy key is a 0600 temp file handed to `GIT_SSH_COMMAND`
  (`BatchMode=yes`, `IdentitiesOnly=yes`) and deleted after the clone. The runner spawns `git`
  directly with an explicit environment stripped of `GIT_ASKPASS`, `SSH_ASKPASS`, `GIT_SSH*`, and
  `GIT_CONFIG_*` (simple-git refuses credential helpers by policy, and inheriting the host's askpass
  would let the host inject a program); error messages have `scheme://user@` scrubbed. The api refuses
  `repo_url`s carrying userinfo on http(s), `file://`, and local paths. Tokens are redacted from logs
  by key (`token`, `privateKey`, `private_key`).
- **The deploy key** is one Ed25519 key per workspace (`deploy_keys` table, migration 0005), minted
  on first read from `node:crypto` and encoded in OpenSSH's own formats in-process (no `ssh-keygen`
  dependency in the api image), private half vault-encrypted with the workspace id as AAD, decrypted
  only for a clone. Members read it; owners and admins rotate it (`deploy_key.read` / `deploy_key.rotate`).
- **Row lifecycle**: `projects` gains `source`, `status` (`pending` → `setting_up` → `ready` | `error`),
  `status_message`, `runner_id`, `head`, `config_error`, `devcontainer`, `created_by`. The row is
  inserted at once (`project.created`); setup runs asynchronously and publishes `project.updated` at
  each step. A valid `.perch/project.json` becomes `config` and sets `default_engine`; an invalid one
  leaves `config = {}` with the reason in `config_error`. A failing `postCreateCommand` is reported in
  `status_message`; the project is still `ready`.
- **Runner choice**: a connected runner the member may use, the workspace's own hosted runner first,
  then the shared or in-process one, then the member's own machines (local runners serve their owner
  only); with none connected the api enqueues `supervisor.ensure` and waits up to two minutes.
- **Policy actions**: `projects.read/create/update` for every role, `projects.delete` for owners and
  admins.
- **Uploads** are multipart parts named `file` whose filename is the path inside the project; no
  archive extraction (a later task can add zip). The client sends `webkitRelativePath` so folders keep
  their structure.
- **Playwright's server is laptop mode**: `scripts/e2e-server.ts` now runs `perch dev`, so specs run
  against the in-process runner exactly as a laptop user does (the acceptance clone of a public
  GitHub repository runs there).

### Consequences
Every deployment kind sets projects up the same way through one runner method; the hosted image's
`devcontainer.json` image/features remain to be honored by the supervisor when per-project images
land. The `project.setup` result is the seed for the editor, terminal, and sessions (1.5–1.8), which
address a project by id and resolve its directory on its runner. The runner-protocol RFC, when it is
written, carries the two methods and the `encoding` field.

## ADR-0070: Runner fs, git, ports, and exec: one policy hook, ripgrep search, direct git for pushes

- Status: accepted; amended by ADR-0216 (large answers are cut, or an error)
- Date: 2026-09-14
- Task: 1.5

### Context
Spec §7.6 names the methods (`fs.list/read/write/stat/search {query, glob}`, `git.status/diff/
commit/push/branch`, `worktree.create/remove`, `ports.list`, `exec {command, cwd, timeout}
(policy-checked)`) and their notifications (`ports.changed`, `fs.changed`) but not their results,
where worktrees live, how a push gets credentials, what "policy-checked" means before the policy
engine of task 2.11 exists, or how ports are discovered. The acceptance criterion is fs.search under
200 ms on a 50k-file repository.

### Decision
- **One policy hook.** `RunnerPolicy` is a function every fs, git, and exec call consults with a
  typed request (`fs.write {path}`, `exec {command, cwd, root}`, `git.push {branch}`, …). The
  built-in `runnerPolicy(rules)` is the floor (denied command patterns, `.git/**` read-only through
  fs.write, exec confined to the projects root, optional protected branches); `perch runner connect`
  lifts the exec confinement on your own machine (`execAnywhere`). A refusal is `PolicyDenied`
  (JSON-RPC `-32451`, already reserved), which the api maps to 451 `policy_violation`. Task 2.11's
  policy.yaml evaluator plugs into the same hook rather than into each method.
- **Result shapes** are Zod schemas in `packages/events` (`fsListResultSchema`, …,
  `execResultSchema`) so the api validates what a runner answers.
- **Additive params** (spec deviations, all optional): `fs.search {regex, ignoreCase}` (literal and
  smart-case by default, what an editor's search box means), `git.commit {author}` (the api passes
  the member; a hosted runner has no identity of its own), `git.push {auth}` (the deploy key or a
  token, the same shapes as a clone's; a local runner without `auth` uses the machine's own git
  credentials).
- **fs.search is ripgrep** (`rg --json`, `--fixed-strings` unless `regex`, `--smart-case` unless
  `ignoreCase`, `--glob`, a match limit with early kill) when the machine has it, and an in-process
  walk (skipping `.git`, `node_modules`, worktrees, binaries) otherwise; both sort matches by path
  then line. The acceptance benchmark (apps/runner/test/fs.test.ts) builds a 50,000-file tree and
  asserts < 200 ms on ripgrep on Linux, the runner image's platform (~110–140 ms measured in the
  sandbox and in CI's check job). GitHub's macOS VMs walk the same tree in ~650 ms with ripgrep
  (virtualized APFS metadata, not anything in Perch) and Windows runs the built-in engine, so on
  those platforms the test checks correctness and reports the timing instead of asserting the
  budget. CI installs ripgrep on the Linux check job and the Linux/macOS smoke jobs.
- **git through simple-git for reads, commits, branches, and worktrees, spawned directly for
  pushes** (credentials as for clones: helper or key file, never argv). The environment handed to
  git strips the host's askpass/editor/pager/proxy/ssh/config overrides (the list simple-git refuses
  and a few more). Worktrees live beside the project at `<project>.worktrees/<branch>`; `git.diff`
  falls back to the index on an unborn branch; `git.commit` with no `paths` stages everything.
- **exec** runs `sh -c` (`cmd /c` on Windows) with a budget; on Linux under `setsid` so the timeout
  kills the whole process tree, and the output pipes are abandoned on timeout so a lingering
  grandchild cannot hold the call open. Outputs are capped at 1 MiB each.
- **Ports** come from `/proc/net/tcp{,6}` (pids for the runner's own processes via `/proc/*/fd`),
  `lsof -iTCP -sTCP:LISTEN` on macOS, `netstat -ano` on Windows; a 2 s poller emits `ports.changed`
  with the whole list on the first look and on change. The api keeps the list per runner, shows it
  in the Environments payload, answers `GET …/runners/{runner}/ports` live, and publishes
  `preview.port_detected` for each new port on a workspace-scoped runner (task 1.18 consumes it).
- **Notifications from handlers** (`fs.changed` on writes) travel through a small notifier the
  client and the in-process runner fan out; a `fs.watch`-based watcher for edits made outside Perch
  waits for the editor task, where it is needed.

### Consequences
The editor (1.6), terminal path links, the git panel (1.20), and sessions build on these methods
without touching the runner again for the basics. `exec` is the escape hatch for engines and
preflight (§5.6) with a policy floor that cannot be talked away by a prompt. On Windows the search
engine is the built-in walk unless ripgrep is installed; the runner image always has it.

## ADR-0071: The editor: file routes per project, EditorGroup in the ui package, a lezer-based markdown preview

- Status: accepted
- Date: 2026-09-14
- Task: 1.6

### Context
Spec §5.1 asks for a CodeMirror 6 editor (~40 languages, search/replace, multi-cursor, markdown and
image preview) and §4 for an editor group with tabs and breadcrumbs plus a file tree in the Code
sidebar. §7.1's route list has no file routes for a project, §7.6 has the runner methods, and the
spec names no markdown renderer. Every long list must be virtualized, every flow must work at 390 px,
and a README from a cloned repository is untrusted content.

### Decision
- **Routes**: `GET/PUT /api/workspaces/{ws}/projects/{project}/fs/{list,read,stat,write,search}`
  (a §7.1 deviation, additive), each forwarding the matching §7.6 method to the project's runner
  with the member as `user_id`, so a local runner's owner-only rule and the runner's policy hook
  apply unchanged; refusals map through `runnerError` (451 for policy). The api validates paths
  before forwarding. `fs/write` publishes `project.updated {changes: ["files"]}`, which the tree
  listens for.
- **EditorGroup lives in packages/ui** (tabs, breadcrumbs, the tabpanel, keyboard navigation) with
  no CodeMirror dependency; the CodeMirror wrapper, the store, the file tree, and the pane live in
  apps/web, which already pins the CodeMirror packages. A tablist may own nothing but tabs, so the
  per-tab × is a pointer-only affordance outside the accessibility tree; keyboards close with
  Delete / ⌘W on the tab or the labelled Close in the breadcrumb bar.
- **Markdown preview renders from the @lezer/markdown syntax tree into React elements**
  (CommonMark + GFM tables, strikethrough, task lists; raw HTML shown as text; only http(s),
  mailto, anchor, and relative links kept). No HTML string ever reaches the DOM, so no sanitizer
  is needed and no renderer dependency is added; `@lezer/markdown` and `@lezer/common` are pinned
  in apps/web (already installed transitively) and recorded in docs/dependencies.md.
- **Images** preview from the read route's base64 (a data URL); svg, which reads as text, is
  data-URL-encoded the same way. Other binaries explain themselves instead of opening.
- **Open files are a zustand store per project** (buffer, original, dirty = differs, preview
  flag, a line to reveal); tabs are per session. A tab with unsaved changes asks before closing.
- **The file tree is an ARIA tree** (roving tabindex, arrows/Home/End/Enter, lazy directory loads
  through React Query, rows virtualized with TanStack Virtual). On a phone the sidebar sheet closes
  when a file opens. The project-wide search box runs `fs.search` and opens matches at their line.
- **Project routes**: `/{workspace}/code/{project key}` opens a project; the Code sidebar's Projects
  section becomes that project's tree with "All projects" to go back.

### Consequences
Sessions, the terminal's path links, and the git panel address files through the same routes and
store. `fs.changed` from outside edits (agents, terminals) is not yet pushed into open buffers; the
tree refetches on `project.updated`, and a later task wires runner watchers into the editor. Large
files are read-only past 2 MiB.

## ADR-0072: Bundle budgets: the app's own chunks apart from libraries' on-demand packs

- Status: accepted
- Date: 2026-09-14
- Task: 1.6 (follow-up; supersedes the total-JS figure of ADR-0060)

### Context
ADR-0060 set a single "total JS" budget of 320 KB (gzip) over every chunk in `dist/assets` when the
app was an empty shell. The editor (task 1.6) brings CodeMirror's core (loaded with the editor
route) and, through `@codemirror/language-data`, about forty language grammars that the library
imports lazily, one per file type a person opens. Summed, they are ~400 KB a user never downloads
at once, and the old budget failed main.

### Decision
`scripts/perf-budget.ts` reads Vite's manifest (`build.manifest: true`) and splits JavaScript into
two budgets: **app JS** (the entry, everything it imports statically, and every route chunk the app
itself splits off; dynamic imports whose target is app code under `src/`) at 420 KB, and **on-demand
packs** (dynamic imports whose target lives in `node_modules`, i.e. a library's own lazy chunks) at
480 KB. The total is printed as information. Without a manifest (the tests' fixtures) every chunk
counts as the app's. The initial budget (180 KB) and the CSS and WS-envelope budgets stay.

### Consequences
The app budget is what a session actually pays for a route; the packs budget still bounds what the
editor can pull in over time. Either budget is raised only by an ADR that names what grew. The
manifest ships inside `dist` (and the binary's embedded assets); it is a few KB.

## ADR-0073: The terminal: stream sockets, reattachable shells, tmux, and a clean environment

- Status: accepted; amended by ADR-0199 (a terminal ends with the credential, and its shell with the membership) and ADR-0216 (when a shell has ended, and several tabs on one)
- Date: 2026-09-14
- Task: 1.7

### Context
Spec §7.6 puts terminal data on "extra sockets at `/api/runner/stream/{stream_token}`" and gives
`pty.open {cols, rows, cwd, user} → stream token`; §5.1 asks for per-user, tmux-persistent shells
with clickable paths, and the acceptance criterion is that a reload keeps the shell. The spec does
not say how the api pairs a runner's data socket with the browser that asked, how a browser finds
its shell again, or what a shell's environment is.

### Decision
1. **Stream sockets, one hub.** `RunnerLink.openStream(token)` is the api-side contract: the socket
   runner opens `/api/runner/stream/{token}` (its connect token as the bearer, verified like the
   control channel) and a `StreamHub` pairs it with the awaiting caller; the in-process runner pairs
   two in-memory ends. Tokens are single-use and unclaimed ones expire after 15 s
   (`STREAM_OPEN_TIMEOUT_MS`). Frames buffer until the first subscriber on both sides, so scrollback
   sent before a handler attached is not lost. The spec's `pty.data` notification stays unused:
   output has its own socket, and a notification on the control channel would head-of-line-block
   RPCs behind a busy build.
2. **`pty_id` and a grace period.** `pty.open` accepts an optional `pty_id` (additive) and answers
   `{stream_token, pty_id, reattached}`. A shell whose stream closed lives on for `graceMs`
   (10 min) with `scrollbackBytes` (64 KiB) of output replayed to the next stream. The browser keeps
   the `pty_id` per project in session storage, so a reload, a closed drawer, or a dropped socket
   reattaches; "New shell" forgets it. Terminal query sequences (DA, DSR, XTVERSION, DECRQM, kitty
   keyboard, XTGETTCAP, OSC colour queries) are stripped from the scrollback before replay: a
   reattaching xterm would otherwise answer each one into the shell as keystrokes.
3. **tmux.** Where tmux exists the shell is `tmux -u new-session -A -s perch-<sha1(user\ncwd)[:12]>
   -x cols -y rows -c cwd ; set-option status off`: the same person in the same directory gets the
   same session even after the runner process restarts (the tmux server outlives it), and the
   status line is off because the drawer already shows the project and its default colours fail
   contrast in the app's theme. Windows and machines without tmux get `$SHELL -l` / `%COMSPEC%`
   with the grace period only.
4. **Per-user shells and a clean environment.** The shell's environment is the runner's with every
   `PERCH_*` variable blanked (the connect token, the master key, session secrets: AGENTS.md §1.6),
   blanked rather than dropped because the PTY layer (portable-pty under bun-pty) starts from the
   runner's real process environment and merges the given one on top, plus
   `TERM`, `COLORTERM`, `PERCH=1`, `PERCH_USER`, and `HOME=<homes>/<user>` on a hosted runner
   (`/data/homes`, `PERCH_HOMES_DIR`; created 0700 on first use). A person's own variables on a
   local runner stay: it is their machine and their login (lane C).
5. **The browser side.** xterm.js 6 with the fit and web-links addons, loaded on demand
   (`lazy(() => import(...))`) from the project route, so the app JS budget of ADR-0072 rises from
   420 KB to 520 KB for the terminal's chunk while the initial route budget stays. File paths are a
   link provider over the buffer's lines (`path.ext`, `path:line`, `path:line:col`) that opens the
   editor; the drawer is a labelled region with a status line, and closing the drawer does not close
   the shell.

### Consequences
A terminal costs one control RPC and one extra socket per shell; the api relays frames without
parsing them beyond the JSON envelope. Reattach works across api restarts as long as the runner
keeps the shell (the id is the runner's), and across runner restarts on tmux machines. Per-user
homes are a directory per user on the homes volume, as the supervisor mounts it; OS-level user
separation inside the runner image is a later task. The `pty.data` notification remains reserved.

## ADR-0074: Sessions: engines behind one interface, a transcript with a per-session seq

- Status: accepted; item 7 amended by ADR-0196
- Date: 2026-09-14
- Task: 1.8

### Context
Spec §3.3 gives the Engine interface and the EngineEvent union, §6 the coding_sessions,
session_events, and session_checkpoints tables, §7.1 the session routes, and §7.2 the
`session:<id>` topic; "the api persists every EngineEvent to session_events with monotonic seq and
republishes on session:<id>". It does not say where an engine object lives (adapters run in the
runner, the api drives them), how the api finds the engine for a session, how the person's own
turns are kept, what a session's statuses are, or how seqs are allocated.

### Decision
1. **`packages/engines`** holds the interface as specified, with two additive fields on
   `createSession`: `sessionId` (the api's row id, which engines key their state by, as the runner
   protocol's `session.create` already does) and `mode`. `Engine.id` is a string: the spec's ids
   plus test engines (`fake`).
2. **Registry and hosting.** `EngineRegistry` maps an id to a static engine or to a factory built
   per runner link (memoised per link, so one object holds a session's state). `runnerEngine` is
   the api-side half of every adapter hosted in the runner image or on a local runner: its calls
   map one to one onto §7.6 `session.create/send/permission/cancel`, and `session.event`
   notifications become the round's AsyncIterable. Adapters register with their tasks (1.9–1.11);
   `FakeEngine` (scripted rounds, a pausing permission, cancel → done) serves tests and demos.
3. **The transcript.** `session_events` has the primary key (session_id, seq); `appendEvent` bumps
   `coding_sessions.last_seq` and inserts in one transaction, so seqs are monotonic per session for
   any number of appenders. The person's turn is stored too, as `{type: "turn", text,
   attachments?, mode, userId}`: the spec's union is the engine's side, and a replay without the
   questions is not a transcript (`sessionEventSchema` = EngineEvent ∪ turn; a deviation kept
   additive).
4. **Fan-out.** Every stored event is republished on the bus with the topic `session:<id>`; the
   milestones (created, turn, permission_requested, done, error, and the new `session.status`)
   also carry `ws:<workspace>`. Two bus events are added beyond the spec's list: `session.turn`
   (a 200-character preview; the text is in the replay) and `session.status`.
5. **Lifecycle.** Statuses idle → running → needs_you → running → idle | error, and ended. One
   round per session (409 otherwise). A permission parks the round without a silence timeout;
   otherwise a round that emits nothing for ten minutes is cancelled. `cancel` asks the engine to
   stop and lets its `done` end the round. Engines forget sessions across api restarts, so the
   service re-creates the engine session lazily on the next turn (and after an `unknown_session`).
6. **Schema beyond the spec's columns**: `model_provider`, `model_id` (the ModelRef a session was
   opened with; `model_profile_id` stays for brains), `title`, `turns`, `last_seq`,
   `status_message`. The default model is `{provider: "engine", modelId: "default"}` — whatever
   the engine is configured with — until model profiles (task 1.15) choose.
7. **Policy**: `sessions.read`, `sessions.create`, `sessions.update` for every member (write
   scope for tokens); `session:<id>` WS topics need a membership in the session's workspace.

### Consequences
The api never talks to an agent runtime directly: a runner-hosted engine is one `runnerEngine`
per runner link, and the same session service drives the fake in tests. Replay and live updates
share one seq, so a client resumes from `last_seq` with no gaps. Checkpoints, diffs per turn, and
sharing (the remaining `/api/sessions/{s}` routes) come with their tasks on the same tables.

## ADR-0075: The ACP adapter: one client on every runner, agents chosen by the model's provider

- Status: accepted
- Date: 2026-09-14
- Task: 1.9

### Context
ADR-0013 makes the Agent Client Protocol the engine contract and ADR-0030 verified the SDK on Bun
against a stub agent. Spec §7.6 gives `session.create {project, engine, model, mode, worktree,
env}` and `session.event` notifications, but not how a session names its agent, how ACP's updates
map onto the EngineEvent union, what happens to thoughts and plans, or where the agents' launch
commands come from. Gemini CLI and Codex, the acceptance agents, need vendor credentials this
environment does not have.

### Decision
1. **Where.** The adapter runs in the runner (apps/runner/src/acp.ts, sessions.ts): the api's
   `acp` engine is the `runnerEngine` bridge of ADR-0074, one per runner link, so hosted, local,
   and in-process runners all host agents the same way, next to the project.
2. **Which agent.** `model.provider` names the agent (`gemini`, `codex`, `claude`, `goose`,
   `opencode`, `qwen`, `cline`, or an id from `PERCH_ACP_AGENTS`); `engine`/`default` means the
   runner's `PERCH_ACP_AGENT` (default `gemini`). The built-in table mirrors the ACP registry as of
   2026-09-14 with its pinned versions (`@google/gemini-cli@0.59.0 --acp`,
   `@agentclientprotocol/codex-acp@1.11.0`, `@agentclientprotocol/claude-agent-acp@0.77.0`,
   `goose acp`, `opencode acp`, `@qwen-code/qwen-code@0.23.3 --acp --experimental-skills`,
   `cline@3.0.61 --acp`); a binary on PATH wins, npx is the fallback, and neither is a clear error
   at the first turn. Registry updates are ordinary dependency bumps of the table.
3. **Mapping.** Text chunks → `text`; `tool_call` → `tool_call` with the title as the name and
   `rawInput` as args; a completed or failed `tool_call_update` → one `tool_result` whose `diff`
   comes from `diff` content blocks rendered as unified patches (apps/runner/src/diff.ts, no
   dependency); `request_permission` → `permission` with ids `p1, p2, …` per session, answered by
   `session.permission` with the agent's closest option kind; `PromptResponse.usage` (cumulative in
   ACP) → per-round `usage` by difference, cost from `usage_update` when in USD; `end_turn` and
   `cancelled` → `done`, `refusal` → `error`. Thoughts, plans, and user-message echoes are dropped
   until the EngineEvent union has a place for them. The transcript keeps the agent's order: a
   permission request yields to the update queue before it is emitted.
4. **Modes.** Perch's `plan`/`build` are mapped onto the agent's `availableModes` (an id or name
   containing "plan"; otherwise a build-like id, else the first non-plan mode) through
   `session/set_mode`; agents without modes ignore it.
5. **The client capabilities.** `fs/read_text_file` and `fs/write_text_file` are served inside the
   session's directory (the project or its worktree) through the runner's policy hook, writes
   announcing `fs.changed`; terminals are declared unsupported for now. MCP servers ride the
   `session/new` request; Perch's own tools attach once the MCP gateway (task 1.17) exists.
6. **Environment and lifetime.** The agent inherits the terminal's environment (ADR-0073: PERCH_*
   blanked, HOME per person) plus the session's `env`; its stderr is logged; a session idle for
   thirty minutes is closed and re-created on the next turn. `session.send` answers `{started}` at
   once; a round's events are notifications, so long turns never hit the request timeout.
7. **Acceptance.** CI drives the whole flow against a registry-shaped agent built on the SDK
   (apps/runner/test/fixtures/acp-agent.ts): two turns, one permission prompt, the edit through the
   fs capability with its diff, modes, cancel, deny, a failing prompt. The same test runs against
   Gemini CLI or Codex with `PERCH_ACP_TEST_AGENT` and the vendor's credentials; CI has none, so
   that run is a documented command rather than a job.

### Consequences
A new registry agent is a table entry, not an adapter. The api never sees agent binaries or
credentials; a local runner runs its owner's agents under their own login (lane C). Per-turn usage
is only as good as what the agent reports, and cost only when the agent reports USD. The runner
protocol gains a result shape for `session.create` (additive).

## ADR-0076: The OpenCode adapter: a server per project, the session diff as the turn's diff

- Status: accepted
- Date: 2026-09-14
- Task: 1.10

### Context
Spec §3.3 keeps OpenCode as a second engine for its extras beyond ACP: `opencode serve` per
project, the SDK client, plan/build agents, subagents, native provider credentials. ADR-0031
verified the SDK and the pinned 1.18.30 binary on Bun. The spec does not say how OpenCode's event
stream maps onto EngineEvents, where a turn's diff comes from, how the server is started with the
project's environment, or how the adapter is tested without a model key.

### Decision
1. **A server per project directory**, started on first use with the project's environment
   (`shellEnv` of ADR-0073 plus the session's `env`) and `OPENCODE_CONFIG_CONTENT`
   `{autoupdate: false, share: "disabled"}`, on a free loopback port; the runner spawns the binary
   itself (the SDK's helper cannot set a cwd or environment) and waits for the same "listening"
   line the SDK waits for. Servers with no session left are stopped after the idle period. The
   pinned binary is installed in the runner image through `opencode-ai@1.18.30` (npm's postinstall
   fetches the platform build); a local runner uses `opencode` on PATH.
2. **A Perch session is an OpenCode session** on that server; a turn is `session/prompt` with the
   text, `agent: build | plan` from Perch's mode, and `model: {providerID, modelID}` when the
   session names one (`engine`/`default` leaves OpenCode's configured model). `session/abort`
   cancels; an aborted assistant message ends the round with `done`.
3. **Mapping.** Text parts → `text` (the SDK's delta, else the part's new tail); tool parts →
   `tool_call` at first sight and one `tool_result` at completed/error, with the edit and write
   tools' `filediff` (plus their unified `diff` when present) as the FileDiff; `permission.updated`
   → `permission` (title as the tool name; type, pattern, and metadata as args), answered with
   `once`/`always`/`reject`; the assistant message's `tokens` and `cost` (or the summed step-finish
   parts) → `usage`; `session.error` and the message's `error` → `error`. Reasoning parts and
   `user_message` echoes are dropped, like the ACP adapter's thoughts.
4. **The turn's diff.** OpenCode's session diff is cumulative; after a turn the adapter fetches it
   and reports, as one `diff` tool call and result, the files no tool reported this turn whose
   content moved since they were last reported. That is how subagents' and unreported edits reach
   the transcript, and how the acceptance ("a session edits a file and the diff arrives as
   EngineEvents") holds for every path an edit can take.
5. **Subagents.** Child sessions (OpenCode's `parentID`) are tracked so their permission requests
   are surfaced and answerable; their text stays inside the parent's `task` tool part as OpenCode
   presents it.
6. **Tests.** A stand-in server (apps/runner/test/fixtures/opencode-server.ts) speaks the SDK's
   endpoints and SSE stream, so CI covers the mapping, the diffs, modes, permissions, abort, and
   errors without a model key; the real binary path (`serve`, a session, a keyless prompt failing
   cleanly) runs where `opencode` is installed, as spike 0.4.3 does.

### Consequences
One OpenCode process per project on a runner, shared by that project's sessions. Provider
credentials for the server come from OpenCode's own configuration on the runner until brains (task
1.15) inject them per session through the gateway. The adapter is the only code touching OpenCode's
API (`/session`, `/session/{id}/message`, `/session/{id}/permissions/{id}`, `/session/{id}/abort`,
`/session/{id}/diff`, `/event`); an SDK bump reruns the spike first.

## ADR-0077: The cli-harness lane: a process per turn, resumed by the CLI's own session, local only

- Status: accepted
- Date: 2026-09-14
- Task: 1.11

### Context
Spec §3.3 keeps a `cli-harness` engine behind a feature flag, off by default: the official CLIs in
headless mode under the person's own login (Codex `exec --json`, Claude Code `-p --output-format
stream-json`, Gemini CLI), personal scope only; §3.6 lane C says Perch is a terminal here, not a
harness, and that Claude Code on this lane stays off until Anthropic's terms are confirmed. No
feature-flag facility existed yet, the CLIs' JSONL formats are documented but not recorded here
(no logins in this environment), and hosted runners run under a shared container account.

### Decision
1. **Flags** (spec §9.1): `apps/api/src/flags.ts` declares every flag with the release it appeared
   in; `isOn(name)` reads the `flags` instance setting (an admin's JSON object, wins when it names
   the flag) and otherwise `PERCH_FLAGS` (the operator's comma-separated list). A session on
   `cli-harness` is refused with 422 and `details.flag` while `cli_harness` is off.
2. **Local only.** The runner allows the engine only when it was connected by its owner (`perch
   runner connect`, kind local or remote) or is the in-process laptop runner; a hosted runner
   refuses it. The CLI runs with the person's own HOME, so their own login and subscription apply
   and nothing is proxied.
3. **A process per turn.** Each turn spawns the CLI in the project directory with its documented
   headless flags; the CLI's own thread or session id, taken from the stream, resumes the next
   turn (`codex exec … resume <id>`, `claude -p --resume <id>`). Perch's `plan` maps onto Codex's
   read-only sandbox and Claude Code's `plan` permission mode; `build` onto `workspace-write` and
   `acceptEdits`. Cancel ends the process (SIGTERM, then SIGKILL).
4. **Mapping.** Codex: `agent_message` → text, `command_execution` → shell tool call and result
   with the exit code, `file_change` → an `apply_patch` call and the changed paths,
   `mcp_tool_call` and `web_search` → tool call and result, `turn.completed` → usage and done,
   `turn.failed`/`error` → error; reasoning is dropped. Claude Code: assistant text → text,
   `tool_use` → tool call (an `Edit` or `Write` yields the FileDiff from its own input, emitted with
   the call), user `tool_result` → tool result, `result` → usage with `total_cost_usd` and done or
   error. Unknown event types are ignored, so newer CLI versions degrade to fewer events rather
   than failures. No permission prompts: the CLIs apply their own approval policies.
5. **Gemini CLI** is not on this lane for now: it is already an engine through ACP (ADR-0075),
   and its stream-json format is not recorded here.
6. **Tests.** Stand-ins print the documented streams (apps/runner/test/fixtures/fake-codex.ts,
   fake-claude.ts) and record their argv, so CI checks the flags the harness passes and the
   mapping; the real-CLI acceptance runs on a machine with the logins.

### Consequences
The lane costs nothing when off. Its formats follow the CLIs' documentation at the time of
writing; a format change shows up as missing events, corrected by a parser edit. Claude Code stays
selectable only where the flag is on, and the spec's terms caveat is documented rather than
enforced in code beyond the flag.

## ADR-0078: The session pane: the panel, a reducer over the replay, and a fork that copies the transcript

- Status: accepted
- Date: 2026-09-14
- Task: 1.12

### Context
Spec §4 puts the agent session in the panel of Code mode and lists SessionTranscript, ToolCard, and
PermissionPrompt among the ui components; §5.1 names the pane's parts; §7.2 streams
`session.delta` events on `session:<id>`. The bus payloads of ADR-0074 carry ids and previews, not
the full events, and the spec's route list has neither rename nor fork.

### Decision
1. **Where.** A session is selected by `?session=<id>` on the project route and rendered in the
   panel through the shell's `setPanel` (the editor stays in main; a phone pushes the pane over
   it). The sidebar's Sessions section lists the open project's sessions and starts new ones with
   an engine (default `acp`) and an optional agent/provider.
2. **Transcript.** `packages/ui` gets `SessionTranscript` (a virtualized `role="log"` live region
   of turns, replies, tool cards, permission prompts, errors), `ToolCard` (one line until opened;
   arguments, output, and per-file diffs with +/- counts), and `PermissionPrompt` (the three
   answers of §5.1). The app folds session events into those items with a pure reducer
   (apps/web/src/code/transcript.ts): consecutive text deltas into one reply, a tool call and its
   result into one card, a permission and its answer (from `session.permission_answered`) into one
   prompt; usage events sum into the footer.
3. **Live updates.** The pane replays `GET /events` from seq 0, subscribes to `session:<id>`, and
   applies `session.delta` payloads inline when their seq is the next one; any other event (or a
   gap) fetches what is new after the last seq. Status changes invalidate the session query.
4. **Rename and fork** are additive routes: `PATCH /api/sessions/{s} {title}` and
   `POST /api/sessions/{s}/fork`. A fork is a new session on the same project, engine, model, and
   mode with the transcript so far copied (same seqs, `last_seq` carried over) and
   `forked_from_id` set (migration 0007); the engine's own memory starts fresh on the fork until
   adapters fork natively (ACP `session/fork`, OpenCode's fork), which the transcript copy already
   presents correctly.
5. **Tests.** The Playwright spec drives plan → build → permission → done on the runner tests'
   fake ACP agent, which `scripts/e2e-server.ts` registers as the laptop runner's default agent
   through `PERCH_ACP_AGENTS`; so the flow needs no model key in CI.
6. **Budget.** The transcript pieces ship from their own entry point, `@perch/ui/session`, not the
   `@perch/ui` barrel: a module the barrel reaches and any lazy route uses lands in the initial
   chunk (Rolldown assigns it to the entry that can reach it), and the transcript brings the
   virtualizer along. Likewise the route validates `?session=` with a four-line function rather
   than a Zod schema, because `validateSearch` stays in the eagerly loaded route config and Zod
   is 20 KB gzipped; the API keeps validating with Zod. Both keep the initial payload under the
   180 KB of ADR-0072.

### Consequences
The pane is one component over the replay endpoint and one topic, so a reload or a second tab
converges on the same transcript. Per-turn diffs and checkpoints (later tasks) have the tool cards'
diffs and the fork's transcript copy to build on.

## ADR-0079: Checkpoints as parentless commits, diffs as ranges, and a reject that reverse-applies

- Status: accepted
- Date: 2026-09-14
- Task: 1.13

### Context
Spec §4 asks for per-turn and cumulative diffs, hunk-level accept/reject, file-level Accept all /
Reject all, Restore checkpoint per turn, and Apply on code blocks; §6 has `session_checkpoints
(session_id, turn, git_ref)`; §7.1 lists `diff?turn`, `diff/apply`, and `checkpoints/{turn}/restore`
on a session; §7.6 has `session.checkpoint` and `session.restore` on a runner. Nothing said what a
checkpoint *is*, and an agent's working tree is mostly untracked files on a branch the person also
uses.

### Decision
1. **A checkpoint is a snapshot, not a commit on a branch.** Before every turn the runner writes
   the working tree to a scratch index (`git add -A` with `GIT_INDEX_FILE` pointing at a temp
   file), writes that tree, and commits it parentless under
   `refs/perch/checkpoints/<session>/<turn>`. HEAD, the branch, the person's index and their
   staged work are never touched, and untracked files are captured while ignored files are not.
   Every command in this lane runs with line-ending conversion off (`core.autocrlf=false`,
   `core.eol=lf`): a checkpoint is the bytes that were there and a restore puts those bytes back,
   where the Git for Windows defaults would have rewritten every LF file as CRLF on the way out.
   Taking one is best effort: a project that is not a git repository still takes turns.
2. **A diff is a range.** `git.diff` keeps its old meaning with no `ref` (the working tree against
   HEAD, tracked files only) and gains two: with `ref`, that ref against the tree as it is now
   (snapshotted the same way, so new files appear); with `ref` and `to`, one ref against another.
   A turn's diff is its checkpoint to the next turn's (or to now, for the last turn); the
   session's diff is the first checkpoint to now. `git.diff` also answers `patches`: the same diff
   split into one `FileDiff` per file, hunks intact, by the pure helpers in
   `@perch/events/diff` (`splitPatches`, `parseHunks`, `selectHunks`).
3. **Accept is a decision, reject is an edit.** The agent's changes are already in the working
   tree, so accepting a hunk records a review decision in the pane and writes nothing. Rejecting
   selects that hunk out of its file's patch and sends it to the runner's additive `git.apply`
   with `--reverse`, so only those lines go back. Rejects in one request travel as one patch:
   all land or none. Each decision carries the `@@` header the client saw; a mismatch is a 409
   ("the diff changed; reload it") rather than a patch applied to the wrong lines.
4. **Restore rewrites only what differs.** `session.restore` diffs the checkpoint against the tree
   now, checks the changed paths out of the checkpoint through a scratch index, deletes the ones
   that did not exist then, and leaves everything else (ignored files, the index, HEAD) alone.
   Every path it would write goes through the policy's `fs.write` rules first, as `git.apply` does,
   so `.git` stays out of reach. The restore is recorded in the transcript as an additive `restore`
   session event, so a replay shows where the project was put back.
5. **Apply on code blocks** parses the fences out of a reply in the ui
   (`splitCodeBlocks`); a fence may name its file (```` ```ts path=src/a.ts ````, `ts:src/a.ts`,
   `title="src/a.ts"`), and Apply writes the block to that file through the existing
   `fs.write` route, falling back to the open editor tab when the fence names none.
6. **A fork inherits its checkpoints.** A fork copies the transcript (ADR-0078), so it copies the
   turn counter and the `session_checkpoints` rows with it: the turns a reader sees are the turns
   Restore refers to, and the fork's next turn is N+1, not 1 again. The commits are in the same
   project, so the rows are valid as they stand — but they were written under the *source*
   session's ref, so `session.restore` takes the checkpoint's commit from the api (additively,
   beside `turn`) and only falls back to resolving this session's own ref.
7. **Budget.** `DiffView` ships from its own entry point, `@perch/ui/diff`, and the diff helpers
   from `@perch/events/diff` — importing them from the `@perch/events` barrel pulled Zod and every
   schema into the web bundle (+29 KB gzipped on the Code route), the same trap ADR-0078 hit.

### Consequences
Review is honest about where the bytes are: the tree is the truth, the diff is computed from it
every time, and the pane never holds a patch the runner has not agreed with. Worktrees per task
(§5.7) and Race mode get a snapshot primitive that does not fight the person's branch. What is not
here: an accepted hunk is not remembered across a reload (it is a decision about a diff that no
longer exists once the next turn runs), and a rejected hunk that the agent re-makes next turn shows
up again.

## ADR-0080: ⌘K inline edit: a hidden session per person and project, and a proposal the editor owns

- Status: accepted
- Date: 2026-09-14
- Task: 1.14

### Context
Spec §4 puts ⌘K on a selection in the editor ("inline edit on a selection with the diff in place")
and says ⌘K is the command palette everywhere else. §7.1 has no route for it, and §6 has no place
to put the conversation it needs. An agent that edits the file directly would be the wrong shape:
the person has an unsaved buffer open, and the point of ⌘K is to see the change before it lands.

### Decision
1. **A route that writes nothing.** `POST /api/workspaces/{ws}/projects/{p}/inline-edit`
   `{path, selection, instruction, language?}` → `{replacement, session_id}` (additive to §7.1).
   The api asks the agent for the replacement and hands it back; nothing touches the project. The
   editor puts it in the buffer and ⌘S writes it, as with any other edit.
2. **The lane is a session, and it is hidden.** The turns are a real conversation, so they belong
   in `coding_sessions` — but not in the list of sessions a person browses. `kind` (migration 0008,
   `agent` by default) marks the editor's lane; the list filters it out, one is reused per person
   and project, and its bus events stay on `session:<id>` instead of the workspace topic, because
   its turns carry whatever the person had selected.
3. **The engine comes from the runner.** ⌘K has no engine picker, so the lane opens on the
   project's default engine when the project's runner reports it, and otherwise on one the runner
   does report. A laptop without OpenCode installed still gets ⌘K.
4. **A permission mid-round is refused.** Nobody is watching an inline round, and the edit belongs
   in the buffer, so the api answers `deny` and lets the agent finish. An empty reply is not an
   error: the editor says the agent had nothing to put there.
5. **The diff is in the document.** The proposal replaces the selection in the buffer, the new text
   is marked, and the replaced text sits struck through above it as a block widget until Accept
   (which keeps the buffer) or Reject (which puts the original back). A tab switch drops an
   unanswered proposal, because its range means nothing in another document.
6. **⌘K ownership is per event, not per state.** CodeMirror draws its own selection, so the native
   DOM selection is collapsed and the shell cannot tell whether the editor has one. The editor sees
   the keydown first and claims that exact event; the palette's window listener stands down for it.
7. **One code-block parser.** Reading the replacement out of a reply is the same work as rendering
   a reply's blocks, so the parser moved to `@perch/events/code-blocks` (pure, no schemas) and both
   the ui and the api use it.

### Consequences
⌘K costs one round on a session the person already owns, and the transcript of that session is an
honest record of what was asked. The file only changes when the person saves, so a bad proposal
costs nothing. What is not here: streaming the proposal as it arrives, edits that span files, and a
model picker for the lane — all of which want the brains of task 1.15 first.

## ADR-0081: Brains: a live catalog from each provider, a vault-backed credential, and env into the engine

- Status: accepted
- Date: 2026-09-15
- Task: 1.15

### Context
§11 task 1.15 asks for a model catalog "seeded from models.dev". models.dev is not reachable from
the build environment here (the egress proxy refuses the CONNECT), so seeding from it would mean
guessing the shape of a file I cannot read, committing that guess, and shipping a table that is
stale the day a provider adds a model. §3.4 also says Perch runs engines on *native* provider
credentials rather than proxying them, so a brain has to end up as environment on the engine's
process, not as a gateway route.

### Decision
1. **The catalog is the provider's own listing.** Every provider Perch lists models for answers the
   OpenAI-compatible `GET {base}/models`, so `packages/gateway/catalog.ts` asks the credential's own
   endpoint and shows what comes back. One code path covers OpenAI, an aggregator, and a laptop
   running Ollama, and the list can never go stale. Providers whose list is not that shape
   (Anthropic, Google) are marked `lists: false` and the model id is typed instead of picked.
   A deviation from §11's "seeded from models.dev", recorded here.
2. **Listing is the test button.** A provider that answers with its catalog is a provider that took
   the credential, so "Test" is the same call. 401 or 403 marks the credential `invalid`; anything
   else leaves the row alone, because a network that is down is not a key that is wrong.
3. **`custom` is a provider.** An OpenAI-compatible base URL the person types covers LM Studio,
   vLLM, llama.cpp, a proxy, and whatever ships next, so a new provider does not need a release.
   Every credential may override its provider's base URL, which is what makes that work.
4. **Scope is user or workspace.** Your own key is yours to add (`brains.write`); one the whole
   workspace runs on is an admin's (`brains.admin`), and so is removing one. A user-scoped
   credential is invisible to everyone else, in the list and in `engineEnv`, which keeps AGENTS.md
   §1.6's "personal credentials are user-scoped and never proxied".
5. **A brain is a name over (provider, model, credential).** `model_profiles` carries the name
   people pick from, and one profile per workspace may be the default for `chat` or for `code`
   (a partial unique index enforces it). A profile with no credential runs on whatever the engine
   is already logged in as — §3.6 lanes B and C — which is how a Claude Code or Codex subscription
   keeps working without a key.
6. **The secret goes to the engine as environment, and nowhere else.** `BrainsService.engineEnv`
   is the single place a plaintext key leaves the vault: it becomes `OPENAI_API_KEY` (or the
   provider's own variable) plus a base URL on `session.create {env}`. No route, transcript, event,
   or log line carries a key; the API answers with a hint like `sk…4f2a`, which is enough to tell
   two keys apart and useless to anyone who reads it.
7. **Ollama is detected, not configured.** On the providers call Perch asks `PERCH_OLLAMA_URL` and
   then `http://127.0.0.1:11434/v1` with a 1.5 s timeout; if one answers, the settings page offers
   to add it in a click. A laptop with Ollama running is one button away from a working brain.
8. **The program the engine runs gets its own field.** Until now `model.provider` doubled as the
   ACP agent id and the cli-harness CLI id, because nothing else named them ("gemini", "codex").
   A brain's provider names a *model* provider ("openai", "ollama"), so the two meanings had to
   part: `session.create` gains `agent` (additive to §7.6), `POST .../sessions` gains `agent`
   (additive to §7.1), and `coding_sessions.agent` remembers it across a reopen and a fork. A
   session that names no agent runs the runner's default agent; cli-harness, where the CLI *is*
   the choice, asks for the name unless the runner has exactly one. A wrong agent is an error
   again rather than a silent fall back to the default, which is what `model.provider` would now
   cause. ⌘K inherits the workspace's default brain for free, which ADR-0080 left for this task.

### Consequences
A workspace can run on a cloud key, on a laptop's Ollama, and on an engine's own subscription at
once, and switching is a dropdown in the new-session form. The cost of the live catalog is a
round-trip per credential (cached by TanStack Query) and a model picker that is empty until the
credential is tested — acceptable, because the alternative was a wrong list. What is not here:
per-brain parameters and tool policy (the columns exist, nothing reads them yet), cost caps, and
the `chat` default, which waits for chat sessions in Phase 2.

## ADR-0082: Connections v1: manifests, a minted token per call, and no JWT dependency

- Status: accepted
- Date: 2026-09-15
- Task: 1.16

### Context
§3.5 names four registration lanes and says the paste lane is always available. It also says
GitHub's remote MCP has no DCR, so GitHub means a GitHub App or a fine-grained PAT. What it does
not say is where the knowledge of a provider lives, what Perch stores for an app, or what happens
to a token between the vault and the provider — and those are the decisions that make or break the
§1.6 invariant.

### Decision
1. **A provider is a manifest, not code.** `connectors/<id>/manifest.yaml` carries the lanes, the
   API base, the token prefixes, the call that proves a connection works, and the OAuth endpoints.
   Adding a service is a YAML file. The manifests are imported as text so a compiled `perch` binary
   carries them, the way `packages/db` carries its migrations.
2. **The paste lane is appended to any manifest that forgot it**, because §3.5 says it is always
   available and a manifest should not be able to take it away by omission.
3. **An app stores only its private key.** A GitHub App connection keeps the app id and the PEM;
   every installation token is minted for one call and never persisted. So the blast radius of the
   database is "an app that must be rotated", not "tokens that work until they expire".
4. **`tokenFor` is the single door.** Every lane resolves through one method: a pasted token as it
   was pasted, an OAuth access token out of its pair, an installation token minted on the spot.
   Everything that calls a provider goes through it, so there is one place to audit.
5. **No JWT library.** The app JWT is RS256, which Bun's WebCrypto signs natively; the only awkward
   part is that GitHub issues PKCS#1 keys and WebCrypto imports PKCS#8, which is a fixed header to
   wrap. Sixty lines and no dependency to keep current beats a dependency for sixty lines.
6. **Authorizations in flight live in memory for ten minutes.** State and PKCE verifier are held in
   a map, swept on use, and single-use — a replayed callback finds nothing. They do not survive an
   api restart, which is the same trade §3.1 makes for presence and rate limits: an authorization
   nobody is waiting on any more is not worth a table.
7. **A clone and a pull request both take a connection.** `auth: {kind: "connection"}` on a clone,
   and a pull-request route that pushes and opens in one round. Both mint the token for that round
   and drop it; the runner sees a token, never a connection.
8. **The callback answers with a redirect, not an error page.** A provider that refuses, or a state
   Perch is not waiting for, lands the person back on the Connections page with the reason in the
   query — a stack trace on a URL somebody was redirected to is nobody's idea of a good time.

### Consequences
GitHub works end to end: clone, push, open a pull request, all on a credential that exists for
seconds. A second connector is a YAML file plus whatever its API shape needs. What is not here:
MCP OAuth with DCR, refresh jobs for expiring tokens, the grants UI, and every connector but GitHub
— all of which are task 2.14, with the MCP gateway itself at 1.17.

### What could not be verified here
`docs.github.com` answers 403 CONNECT through this build environment's egress proxy, and the proxy
refuses the `/app/*` GitHub API paths outright. The App lane's request and response shapes are
therefore implemented from knowledge and exercised only against a stand-in that matches them; they
have not been checked against GitHub or its documentation. Worse, the proxy answers
`GET https://api.github.com/user` with 200 for *any* bearer token, so nothing in this environment
can observe GitHub refusing a credential — which is why the end-to-end spec depends on no provider
at all and the provider interaction is covered against a stand-in instead. Whoever has a real
GitHub App should confirm the installation-token exchange before this is relied on.

## ADR-0083: The MCP gateway is a proxy that reads its own traffic

- Status: accepted
- Date: 2026-09-15
- Task: 1.17

### Context
§7.5 says Perch exposes each connection as a Streamable HTTP MCP server at `/mcp/{connectionId}`,
that tools are filtered by a grant's `allowed_tools`, that every call is audited, and that the
upstream carries the delegated token and never the caller's bearer. §3.5 adds the other half: the
downstream consumers — OpenCode and ACP sessions "via injected MCP config", native bots, the Bot
API — never see raw tokens. Nothing in the spec says how a session comes to have a grant, what it
authenticates to the gateway with, or how a self-hosted provider is reached.

### Decision
1. **The gateway speaks MCP on both sides.** A client upstream carrying the connection's token, a
   server downstream carrying nothing. A transparent byte proxy would be smaller, but it could not
   filter a tool list or audit a call — and §7.5 asks for both. So the traffic is parsed, and
   `tools/list` and `tools/call` are the two methods the gateway actually implements.
2. **Stateless per request.** Each request builds its own `Server` and transport and closes them.
   A proxy in front of somebody else's server cannot honestly promise session continuity it does
   not control, and a skeleton can afford one upstream connection per request.
3. **A session authenticates with a token of Perch's own.** An HMAC over `{ws, user, session, exp}`
   with the api's session secret, twelve hours, minted when the session is created and handed to
   the runner in the ACP `mcpServers` config. It is not a bearer the caller brought: §7.5 forbids
   forwarding one upstream, and this way there is nothing to forward. A leaked gateway token is
   good for one session's connections and expires on its own.
4. **A new session is granted its own owner's personal connections, and nothing else.** A person
   acting through their own agent is on-behalf-of by definition, so `connection_grants` gets a
   `session` row per personal connection at session create (and at fork), with `obo` true and no
   allow-list. A **workspace** connection is not auto-granted — §3.5 wants those granted explicitly
   — so it stays invisible to a session until the grants UI of task 2.14. Nothing here narrows a
   tool list; a grant's `allowed_tools` does, and the gateway honours one the moment it is written.
5. **No grant, no tools — not a broken turn.** A session whose grants or provider are unreachable
   starts with no MCP servers and a warning in the log. An agent that cannot list a provider's
   issues is still an agent; failing the turn would make a connection outage look like a model
   outage.
6. **`mcp_url` is overridable per connection, like `api_base`.** A self-hosted or enterprise host
   runs its own MCP server, and the manifest's public URL is wrong for it. The override rides in
   the connection's metadata, is accepted on the create route, and is the same escape hatch
   `api_base` already was.
7. **`session.create` carries `mcp_servers`.** Additive to §7.6: `[{name, url, token}]`, mapped on
   the runner onto ACP's `McpServerHttp` with an `authorization` header. The token travels in the
   agent's session configuration, not the runner's environment, so nothing the agent spawns
   inherits it.
8. **Denials are audited before the upstream is touched.** `tools.called` carries the caller, the
   connection, the tool, a SHA-256 of the arguments, and `ok | error | denied`. The hash, never the
   arguments: a tool call's arguments are exactly the sort of thing that should not be readable in
   an audit log a whole workspace can list.

### Consequences
An ACP agent gets a provider's tools without ever holding a provider's credential, and a workspace
can see what its agents called. What is not here: `requires_permission` tools returning pending with
an inbox item (there is no inbox until Phase 2), runner-local stdio servers behind the same shape,
rate limits, Perch's own `/mcp/perch` server, and the grants UI — task 2.14 and later.

### What could not be verified here
This build environment cannot reach `api.githubcopilot.com`, so the acceptance runs against a
stand-in MCP server on localhost, reached through the connection's `mcp_url` override — the same
field a GitHub Enterprise install would use. What is proven is the whole path: an ACP agent lists
and calls a tool through `/mcp/{connectionId}`, the provider sees only its own PAT, the runner sees
only Perch's token, the allow-list refuses a tool, and both outcomes are audited. What is *not*
proven is that GitHub's own MCP server accepts the same traffic. Whoever has a fine-grained PAT
should point a connection at `https://api.githubcopilot.com/mcp/` and confirm before relying on it.

## ADR-0084: Previews are a proxy with two doors, and a ticket to get through either

- Status: accepted; amended by ADR-0197 (path mode has an origin of its own; Vite needs more than one line there) and ADR-0209 (the app's own cookies and authorization go upstream, redirects and framing)
- Date: 2026-09-15
- Task: 1.18

### Context
§5.6 says every listening runner port becomes `https://<port>--<workspace>.preview.<domain>` with a
path-mode fallback at `/p/<workspace>/<port>/`, gated by the Perch session, with WebSocket
passthrough for HMR and share links that expire and revoke. What it does not say is where the api
reaches a runner's port, how a browser stays signed in on an origin that is not Perch's, or what
happens to a dev server's own HMR configuration in the middle.

### Decision
1. **One hostname label, not two.** The preview host is `<port>--<workspace>.<PERCH_PREVIEW_DOMAIN>`
   rather than §5.6's `<port>--<workspace>.preview.<domain>`: a `*.<domain>` wildcard certificate
   covers exactly one label, and one label is what §8's Caddyfile (`*.{$PERCH_PREVIEW_DOMAIN}`) asks
   for. `.env.example` already pointed the variable at `preview.perch.example.com`, so the "preview"
   part lives in the operator's domain, where it belongs.
2. **A runner says where it can be reached.** `runner.register` gains an optional `preview_host`
   (additive to §7.6). A hosted runner is a container on the api's own network and names itself; the
   in-process runner is loopback; a laptop stays silent, because the api has no route to it, and
   gets the tunnel of task 1.19 with an error that says so rather than hanging.
3. **The proxy is thin on purpose.** Hop-by-hop headers are dropped, Perch's own cookie and
   authorization never go upstream, redirects to the dev server's own origin are moved under the
   path prefix in path mode, and bodies are streamed. A dev server is a moving target; the less the
   proxy reinterprets, the fewer frameworks it breaks.
4. **Perch's framing headers stop at the preview.** X-Frame-Options and the COOP/COEP family are
   Perch's own; applied to a proxied response they would keep the Preview tab from framing it at
   all. The shell skips them for preview requests, which is what §5.6's "CSP relaxed for previews"
   means in practice.
5. **A member gets in with a ticket, not a cookie Perch cannot send.** A preview's origin is not
   Perch's, so the session cookie does not reach it. The Preview tab puts a short-lived HMAC ticket
   (workspace, user, port, fifteen minutes) on the frame's URL once; the proxy exchanges it for a
   cookie on that origin and the dev server's own links work from there. Over HTTPS the cookie is
   `SameSite=None; Secure`, so it survives the frame; over plain HTTP it is `Lax`, which is enough
   when the preview domain sits under Perch's own domain — the layout the docs recommend and the
   Caddyfile assumes.
6. **A share is a hash and an expiry.** `preview_shares.token_hash` holds a SHA-256 of a 32-byte
   token; Perch cannot show a link twice. A share opens one port in one workspace until it expires
   or is revoked, and `runner_id` became nullable (migration 0012) because a share is resolved by
   port when it is used — a restarted container should not invalidate a link, and laptop mode has no
   runner row to point at.
7. **HMR works out of the box in wildcard mode, and takes one line in path mode.** Vite 8's client
   dials the page's own origin, which in wildcard mode is the preview's — so the socket comes
   through Perch and nothing needs configuring. In path mode the same client dials the root of
   Perch's origin, because it has no way to know the prefix; a project that wants hot reload there
   sets its dev server's `base` (or `server.hmr.path`). That is why §5.6 makes the wildcard the
   primary and the path the fallback, and why the docs say so plainly.
8. **Never 22, 5432, 6379.** The proxy answers only for ports a workspace's own runner reported
   listening, and refuses a short list that is never a dev server. A preview is a window onto an
   app, not a tunnel to the database.

### Consequences
A dev server on a runner is watchable from anywhere, on a phone or a desktop, with its hot reload
intact and a link you can hand to someone who has no account. What is not here: the inspector and
click-to-source, the console strip, screenshots, and previews on a local runner — 1.19 and Phase 2.

### What was actually verified
The acceptance runs a real Vite 8 dev server beside the e2e server and watches it through Perch:
the page renders in the Preview tab, an edit to one of its modules changes the page without a
reload, and the socket that carried the update was on the preview's hostname while the dev server
was never reached directly — a deliberately mutated build (WebSocket passthrough disabled) fails
that assertion, which is how we know it is not Vite's own direct-connection fallback passing the
test. Path mode is exercised over HTTP in the same spec. The e2e instance answers on
`perch.localhost` with previews on `<port>--<slug>.perch.localhost`, which is the recommended
production layout with `localhost` standing in for the domain — and a secure context, so passkeys
and WebCrypto still work in the rest of the suite.

## ADR-0085: The message catalog is split by route, and the entry chunk is checked for leaks

- Status: accepted
- Date: 2026-09-15
- Task: 1.18

### Context
§9.1 says every user-facing string goes through `t("key")`. The catalog was one JSON file imported
by the i18n module, which the shell imports, so it shipped whole in the entry chunk: 21.9 KB of
strings in front of the first paint, growing with every screen. Task 1.15 added 30 keys, 1.16 added
28, and at 179.2 KB of a 180 KB budget (ADR-0072) the Preview tab would have breached it. Raising
the budget would have been the wrong answer: the strings were not needed yet.

### Decision
1. **`en.json` is the shell's vocabulary.** The rail, the sidebars, sign-in, the command palette,
   settings' chrome, the setup wizard — everything the first screen can say.
2. **A route's vocabulary is a fragment beside it.** `en.code.json` (editor, files, terminal,
   session, diff, projects, preview) and `en.settings.json` (brains, connections) register
   themselves through a side-effect import; ES module order guarantees the strings are in the
   catalog before anything in the chunk renders. `t()` and `MessageKey` are unchanged for callers:
   the key union spans every fragment, so a typo is still a type error.
3. **The import goes in a component module, never a route file.** TanStack Router's
   autoCodeSplitting keeps a route file's own imports in the eagerly loaded half, so a fragment
   registered there lands in the entry anyway. A route's components register it instead, and the
   route's own `t()` calls live in the component half that loads with them.
4. **A barrel-reachable component cannot register for itself.** A side-effect import is never
   tree-shaken, so it rides into the entry even when the component it sits in does not. Subpath-only
   components (SessionTranscript, DiffView) register for themselves; EditorGroup's consumers do it
   for it, its demo included.
5. **`bun run perf` fails on a fragment key found in the built entry chunk.** That catches both
   mistakes at once — a shell string filed under a route, and a fragment dragged into the first
   paint — and it is checked on the build, where the truth is.
6. **Setup and invite stay in the core catalog.** They are single-file routes with no component
   module to hang a fragment on, and contorting a route to save 660 bytes is not worth the reader's
   confusion.

### Consequences
Initial js+css went from 179.2 KB to 176.5 KB with no change to what any screen says, and a route's
strings now cost the route rather than the first paint. A second locale would follow the same split.
The rule to remember: a fragment key may only be used from a module in a chunk that imports the
fragment, and the perf audit is what enforces it.

## ADR-0086: The preview tunnel is framed text over the runner's own stream

- Status: accepted; amended by ADR-0209 (whose port it is, the app's own cookies and authorization, bodies at the pace they are taken)
- Date: 2026-09-15
- Task: 1.19

### Context
§5.6 says that for local runners the api tunnels HTTP and WebSockets through the runner's
connection, and §7.6 gives the method: `http.open {port, path, method, headers}` → a stream token,
"carries request body then response head and body; WebSocket upgrades tunneled the same way". What
it does not give is the shape of what crosses that stream — and a `RunnerStream` carries text, while
an HTTP body does not.

### Decision
1. **One frame per line, tagged, with bytes in base64.** `b:` bytes, `t:` text, `h:` the response
   head as JSON, `o:` the upgrade succeeded, `e:` end of body, `c:` closed, `x:` failed. The
   encoder and decoder live in `packages/events` so both ends share one definition, and a frame a
   side does not understand is dropped rather than guessed at. Base64 costs a third more bytes on a
   lane that is already the slow one; mangling an image costs more.
2. **The runner makes the request, so it only ever reaches its own loopback.** The api sends a port
   and a path; the runner fetches `http://127.0.0.1:<port><path>`. There is no host to smuggle and
   nothing else on the machine to reach.
3. **Direct where it works, tunnelled where it does not.** `PreviewService.reach` returns a direct
   host for a runner that published one (task 1.18) and a tunnel for one that did not. Nothing in
   the Preview tab, the URLs or the share links changes between them; only which way the bytes go.
4. **A tunnelled request runs as the person who got in.** A member's request acts as that member; a
   share link's acts as whoever created the share. That is what §7.6's owner check on a local
   runner reads, and on-behalf-of is the honest reading of a shared preview.
5. **Perch's credentials never cross.** The same header rules as the direct proxy: hop-by-hop
   headers, `cookie` and `authorization` are dropped before the request leaves the api
   (AGENTS.md §1.6).

### Consequences
A dev server on a laptop is watchable from a phone with no port forwarding, no tunnel service and no
inbound firewall rule. The cost is latency and a base64 tax on every byte, paid only by runners that
need it. `mcp.spawn` can use the same framing when task 2.x needs it.

### What was actually verified
`apps/api/test/preview-tunnel.test.ts` connects a runner the way `perch runner connect` does — a
real socket to `/api/runner`, a real token, `kind: "local"` and no `preview_host` — and asserts the
lane is the tunnel, then pulls a page, a 200 KB request body, a binary body whose bytes are not
valid UTF-8, and a WebSocket relayed frame for frame in both directions. A port nothing is serving
fails as a preview error rather than hanging. The browser half — the Preview tab at a phone's
viewport — is task 1.18's Playwright spec; this environment has one machine, so a spec cannot have a
laptop runner the in-process runner cannot also see, and the tunnel lane is therefore proven at the
api rather than through Chromium.

## ADR-0087: The Git panel stages by selection, and writes messages on the inline lane

- Status: accepted
- Date: 2026-09-15
- Task: 1.20

### Context
§5.1 asks for a git panel with "status, stage, AI commit message, branch, push, Open PR". Two of
those words hide decisions: "stage", because Perch has no index of its own, and "AI commit message",
because a draft has to run somewhere and every lane so far costs a session.

### Decision
1. **Staging is a selection, not an index.** The panel ticks paths and `git commit` takes them;
   Perch never runs `git add` on its own. An index Perch managed would drift from the one a session
   or a terminal in the same checkout is using, and a person would have two notions of "staged" to
   keep straight. What you tick is what lands; ticking nothing commits everything that changed.
2. **The message runs on the inline lane.** The same one-prompt, one-answer, nobody-watching lane ⌘K
   uses (task 1.14): no session pane, no permission prompts, no transcript. `inlineEdit` and
   `commitMessage` are now two prompts over one `inlineRound`.
3. **The draft is written against a ref, not the index.** A new file is the usual case for a
   feature's first commit and is invisible in `git diff` alone, so the message is drafted from the
   working tree against HEAD — or against git's empty tree when the repository has no commits yet.
4. **Push and Open PR borrow a connection for one call.** The same credential path a clone takes
   (task 1.16): minted, used, forgotten. A push with no connection still goes, for a remote that
   needs no credential; Open PR without one is disabled with a line saying why.
5. **Every button is a route.** `git/status`, `git/diff`, `git/commit`, `git/message`,
   `git/branches`, `git/push` under the project, beside the `pull-request` route task 1.16 added.
   The panel is a client of the api like anything else, and a script can do what it does.
6. **The commit is the member's.** `git.commit` carries the member's name and email as the author
   (ADR-0070), so a commit made from Perch is attributed to the person who made it rather than to
   whatever git config the runner image happens to carry.

### Consequences
The loop §2 names — clone, ask for a change, watch it, review the diff, commit, PR — is now
clickable end to end. What is not here: the Pull Requests page with inline comments and "ask the
agent to address review" (Phase 3), and a hunk-level stage (the session pane's DiffView has hunk
accept and reject; the panel's unit is a file).

### What was actually verified
`e2e/git.e2e.ts` at both viewports: a file edited in the editor shows up in the panel, the agent
writes the message from the diff, the commit lands and the panel goes quiet, and a branch is made
from the panel. `apps/api/test/git-panel.test.ts` covers the same routes directly against a real
repository on the in-process runner, including a push with no remote failing as a git failure rather
than a hang. Push and Open PR against a provider are `apps/api/test/connections.test.ts`, which
drives them against a stand-in GitHub over authenticated smart HTTP — this environment cannot reach
the real one.

## ADR-0088: Laptop parity is one process driven over HTTP, on a laptop the test declares

- Status: accepted
- Date: 2026-09-15
- Task: 1.21

### Context
§2 promises the same product with and without Docker, and Phase 1 built twenty tasks' worth of
features against the server. Nothing so far proved that a person who downloads the binary gets them:
the laptop smoke from task 0.14 starts `perch dev` and asks whether it is alive, which a broken
runner, a missing engine, or a preview that never reaches the dev server would all survive.

### Decision
1. **The parity test spawns the real binary and speaks only HTTP.** `apps/cli/test/parity.test.ts`
   runs `bun apps/cli/src/index.ts dev` on a real port against a temporary data directory, completes
   the setup wizard the way the browser does, signs in, and then drives Phase 1 through the api: a
   project, the file system, git with a drafted message, a session with a permission and its diff,
   ⌘K, a brain against a stand-in provider, a connection, the gateway's challenge, a preview with a
   share link, and a terminal. Nothing imports laptop-mode internals, so the test cannot pass on a
   code path the binary does not take.
2. **The laptop is declared, not inherited.** The machine a test simulates has exactly one agent on
   it — the fake ACP one from the runner's fixtures, handed over in `PERCH_ACP_AGENTS` — so the
   child gets a `PATH` with any `opencode` filtered out. A runner reports the engines whose programs
   it can find, and a new project's default engine is `opencode` (§6), so an OpenCode that happens
   to be installed would capture the two lanes with no engine picker (⌘K and the commit message) and
   send the round off the machine. The test asserts the engine the inline session actually opened
   on, so a change here fails loudly instead of reaching for the network.
3. **A spike may not leave the process changed.** `spikes/opencode/spike.test.ts` put its own
   `node_modules/.bin` on `process.env.PATH` at module scope; a root `bun test` runs every file in
   one process, so every later test saw an OpenCode that the machine did not have. The mutation now
   lives between the spike's `beforeAll` and `afterAll`. Spikes stay runnable (§9.3) but are no
   longer allowed to decide what the rest of the suite believes about its environment.
4. **Stand-ins, not the internet.** The brains lane talks to a local OpenAI-shaped `/models`, the
   connections lane to a local GitHub-shaped `/user`, and the preview lane to a local dev server on
   a real port. The whole test passes with the network unplugged, which is the point: laptop mode is
   what works when nothing else is reachable.

### Consequences
Phase 1 now has a floor under it: a feature that only works with Docker fails here. The lanes this
test drives are the ones task 1.22 will drive through the browser, on four engines.

What it does not cover: OpenCode and the credentialed engines (task 1.22 runs those on a real key,
on Ollama, through OpenCode, and through ACP), Docker-only paths such as the supervisor, and the
desktop wrapper, which has its own tests.

### What was actually verified
`bun test apps/cli/test/parity.test.ts` — five lanes green against a real `perch dev`. Reverting
both halves of decision 2 and 3 and running `bun test spikes/opencode/spike.test.ts
apps/cli/test/parity.test.ts` reproduces the failure they fix: the commit-message and ⌘K lanes come
back `502 upstream_failed` from an OpenCode that leaked onto the path, reaching for a provider
catalogue this environment cannot fetch.

## ADR-0089: The exit criterion is one spec run four times, against stand-ins for everything off this machine

- Status: accepted
- Date: 2026-09-15
- Task: 1.22

### Context
§2 ends Phase 1 with a sentence: clone via GitHub, ask for a change, watch it in Preview from a
phone, review the diff, commit, open a pull request — "on a paid key and on Ollama, through
OpenCode and through ACP, and the same from `curl | sh` with no Docker". Every part of that exists
by task 1.21 and each has its own spec; nothing had yet run the whole sentence in one go, and three
of its four ways need something this project deliberately does not ship: a paid key, a GitHub
account, and an OpenCode installation with a model behind it.

### Decision
1. **One spec, four Playwright projects.** `e2e/phase1.e2e.ts` is the sentence, start to finish.
   `phase1-key`, `phase1-ollama`, `phase1-opencode` and `phase1-acp` each run it with a lane in
   their `metadata`, so the four green runs the task asks for are four rows in the report rather
   than four copies of a spec that would drift apart. `bun run e2e` runs them with everything else.
2. **A phone's viewport, always.** The criterion says "from a phone"; the loop's hardest screens are
   the ones that become sheets there. The desktop projects skip this spec rather than doubling it.
3. **The lanes differ where a test can see it.** Each asks the agent which provider variables it was
   started with before asking for the change: `OPENAI_API_KEY, OPENAI_BASE_URL` on the key lane,
   `OLLAMA_HOST` on the Ollama one, `env: none` on the lane with no credential at all — names, never
   values (§1.6). The OpenCode lane is told apart by what lands in the diff, which only its adapter
   can write. Four runs that could pass identically would prove one thing four times.
4. **Stand-ins for everything off this machine, and the real thing for everything on it.** A stand-in
   GitHub per lane (`git http-backend` over smart HTTP, plus `/user`, an installation token, and
   `/pulls`) so the clone, the push and the pull request really happen against credentials the
   harness can inspect; the provider that answers the key and the endpoint; a real Vite dev server
   for the Preview tab; and the runner, the api, the engines and the browser as they ship. A "paid
   key" is therefore a credential of kind `api_key` against an OpenAI-shaped endpoint — the path a
   real key takes, minus the vendor, which is the most a project with no paid plans (ADR-0064) can
   run on every push.
5. **OpenCode runs on the adapter's own `baseUrl` seam.** `PERCH_OPENCODE_URL` names an
   `opencode serve` already running, and a runner told about one talks to it instead of spawning
   per project. It is not a test-only seam: pointing a runner at a server you run yourself is a
   reasonable way to run OpenCode, and the refusal message now names it. The harness points it at
   the stand-in from task 1.10's own tests, because the real binary needs a provider key and the
   internet to answer a prompt — the binary itself is spike 0.4.3's subject (ADR-0031).
6. **Each lane gets its own origin, and pushes to its own branch.** Four runs of one loop must not
   see each other's work: a second lane cloning the first lane's push would find the change already
   made and nothing to commit. A branch named for the lane and the minute also makes a retry clean.
7. **Two gaps the criterion exposed, both filled here.** Cloning through a connection was an api
   route with no way to reach it from Code mode; it is now the "A connected service" choice under
   Authentication. And a connection could only ever point at the public service, which left GitHub
   Enterprise (and this spec) with nowhere to go; the Connect form now has an API base field, which
   is the field the api already accepted.

### Consequences
Phase 1 has an acceptance that fails when any part of the loop breaks, on every push, in about
thirty seconds. What it does not prove is a real model's judgement: every lane's agent is a
stand-in, so the spec says the loop works, not that the change is good.

A side effect worth knowing: with an OpenCode server reachable, a project that ships no
`.perch/project.json` runs its picker-less lanes — ⌘K and the drafted commit message — on OpenCode,
because `opencode` is a new project's default engine (§6). That is correct, and it is why the
stand-in now answers those two prompts and why the exit-criterion repository declares
`"engine": "acp"`.

### What was actually verified
`bunx playwright test --project=phase1-key --project=phase1-ollama --project=phase1-opencode
--project=phase1-acp` — four passed. The whole suite (38 specs across six projects) is green, and
`bun run check` covers the fixture the api's connections test now shares with the harness.

## ADR-0090: A channel is a room with one lock: archiving

- Status: accepted; amended by ADR-0215 (who is added to a private channel, and what a DM is)
- Date: 2026-09-15
- Task: 2.1

### Context
§5.2 asks for channels — public, private, DMs, groups and item threads — with membership, a header,
archiving, and sidebar sections weighted by unread. The schema for all of it landed in task 0.5, so
what this task decides is who may do what, and what the client is told.

### Decision
1. **One lock, and it is archiving.** Starting a channel, renaming it, setting its topic and adding
   people are every member's to do (`channels.create`, `channels.update`); archiving is owners' and
   admins' (`channels.archive`). A workspace where a member cannot start a conversation is not a
   workspace; archiving, though, takes a room away from everybody in it, so it sits with the people
   who answer for the place. Deleting a channel is not offered at all: an archive keeps what was
   said, and a delete is the one action nobody can undo.
2. **A private channel is private down to its name.** A channel the caller may not see answers 404,
   never 403 — the same rule the workspace itself follows. The listing is filtered the same way:
   every public channel, plus the private ones, DMs, groups and item threads the caller is in.
3. **Joining is a membership, not a request.** A public channel is open to every member of the
   workspace; anything else has to be opened from the inside by somebody already in it. Joining
   twice is the membership you already had, not a second row and not an error.
4. **Unread is counted by id, not by time.** The read mark is a message id and ids are UUIDv7
   (ADR-0025), so "newer than the mark" is `id > mark.id`. A timestamp comparison ties when two
   messages are written in the same instant — which a batch insert does every time — and a tie in
   this query silently loses an unread message. The count leaves out the caller's own messages and
   anything deleted.
5. **A join or a leave is a `channel.updated`, not an event of its own.** §7.2's event names are the
   contract the client subscribes to; membership changes travel as `channel.updated` with
   `changes: ["members"]`, which is enough for the sidebar to refetch and keeps the event list as
   the spec has it. Archiving keeps its own `channel.archived`, because it means something different
   to everybody in the room.
6. **The room, not the conversation.** A channel with no messages says so, because messages are task
   2.2 and a screen that pretends otherwise would be a lie. The header, the topic, the member list
   and the sidebar weight are all real; the body arrives next task.

### Consequences
Phase 2 has somewhere to put a message. The sidebar's weight is already computed from `read_state`,
so 2.2 turns it on rather than adding it.

What is not here: DMs and groups have routes and a section but no way to start one from the UI (they
need the people picker that comes with mentions in 2.2), muting, and the channel header's pins and
bots, which are 2.2 and 2.6.

### What was actually verified
`e2e/channels.e2e.ts` at both viewports: a channel is created and named `#release-notes`, its topic
is set, it appears in the sidebar, a second person in a second browser joins it from Home and leaves
it from inside it — with the member count changing under the first person's eyes both times — and an
owner archives it, which marks it and drops it out of the sidebar while a member has no such button.
`apps/api/test/channels.test.ts` covers the rules directly: name normalization and the conflict, who
sees what, joining twice, adding from the inside, the unread count with messages seeded in the
table, and a member refused the archive that an owner is allowed.

## ADR-0091: On a tunnel stream, the side that sent the last frame never hangs up

- Status: accepted
- Date: 2026-09-15
- Task: 1.19 (fix forward)

### Context
CI went red on `e72c550` with one failure: the preview tunnel's acceptance test posted 200 KB
through a laptop runner and got 49,152 bytes back — three 16 KiB chunks — with a 200 status, no
error frame, and nothing in any log. It passes on an idle machine and fails on a loaded one, which
is the signature of a race rather than a wrong answer.

The cause is in Bun's client WebSocket: `close()` throws away whatever it has not yet written.
A probe makes it plain — a client that sends fourteen frames and closes in the same tick delivers
five of them; the same client that sends the fourteen and lets the peer close delivers all fourteen.
The runner's half of the tunnel did exactly the losing thing: it wrote the dev server's answer,
sent `end`, and hung up. On a quiet machine the queue had already drained; on a busy one — a CI
runner with the api, the runner and PGlite sharing one event loop — most of the answer was still in
the queue when the socket went.

The api made it invisible: when a stream closed mid-answer it closed the response body, so a
truncated page looked like a complete one.

### Decision
1. **The receiver hangs up, not the sender.** The runner finishes a tunnelled exchange by sending
   its last frame — `end`, `close`, or `error` — and then leaving the socket alone. The api closes
   the moment it has the whole answer, which it already did. A 30-second timer on the runner is
   insurance against an api that never closes, not the mechanism. §7.6 says a stream is "closed by
   either side"; this narrows that to "closed by the side that is reading", which is the only side
   that can close without losing what is in flight.
2. **A stream that dies mid-answer is an error, not a short page.** If the api's stream closes while
   the response body is still open, the body is errored rather than closed. A browser that gets half
   a page should see a failed request, and a test that sees one should fail.
3. **The runner keeps closing streams it never wrote to.** A refused token or an unclaimed stream is
   closed immediately: there is nothing queued, so there is nothing to lose.

### Consequences
The 200 KB round trip is whole under load, and any future loss is loud instead of silent. The same
hazard exists wherever a runner writes to a stream and then closes it — `pty` closes its stream when
a shell exits, and can drop the shell's last lines the same way. That is task 1.7's protocol to
change (the api would have to learn "the shell ended" from a frame rather than from the socket) and
is not done here; this ADR is the record that it is known.

### What was actually verified
`apps/runner/test/http-tunnel.test.ts`: the runner's tunnel against a stand-in api over a real
client WebSocket, a 200 KB echo — the answer arrives whole and the api is the side that hangs up.
The test fails on the old code (`hungUpBy: "runner"`, the body short) and passes on the new.
`apps/api/test/preview-tunnel.test.ts` (the acceptance for task 1.19) and
`apps/cli/test/parity.test.ts` stay green, as does `bun run check`.

## ADR-0092: A message is blocks, a thread is one deep, and unread is what the flow shows

- Status: accepted; amended by ADR-0215 (replies count as unread for those they answer)
- Date: 2026-09-15
- Task: 2.2

### Context
§5.2 asks for messages with blocks, edit history, delete, threads with reply counts, a hover
toolbar, pins, bookmarks, read state, and mentions with autocomplete. The schema for most of it
landed in task 0.5; what this task decides is the shape on the wire, who may do what, and the three
rules that only show up once somebody is actually reading a channel.

### Decision
1. **Blocks, with `text` as a courtesy.** The column is `blocks jsonb` and the api validates the
   discriminated union before storing anything, so a bot's diff card and a person's "morning" are
   the same kind of thing. The composer's `POST` may send `text` instead, and the api makes the one
   block it is — a convenience for the client, not a second shape in the database.
2. **Edit history is a table, not a column.** `message_edits` (migration 0013) keeps the blocks each
   edit replaced, with who did it and when. §6 does not name the table; "(edited)" that cannot be
   opened is a claim rather than a history, and an array growing inside the message row would be
   the wrong place for an append-only trail.
3. **A thread is one deep.** Replying to a reply joins the same thread. Slack's rule, because a tree
   of replies is a thing nobody can follow in a chat window, and because the reply count on the root
   is then a number that means something.
4. **Replies are not in the channel's flow, and not in its unread.** The flow lists messages with no
   `thread_root_id`; the unread count does the same. Counting a reply would leave an unread that
   reading the channel could never clear, because the channel never shows it. Threads get their own
   surface in the Inbox (task 2.10).
5. **Deleting empties, it does not remove.** The row stays with `deleted_at` set and no blocks, so a
   thread keeps its shape, a reply count stays honest, and the transcript says plainly that
   something was taken down. Editing is the author's alone; deleting is the author's or an admin's
   (`messages.moderate`).
6. **A pin is the channel's, a bookmark is yours.** Anybody in a channel pins, and everybody in it
   sees the pin, so it travels as a `message.updated`. A bookmark is one person's Later list and is
   published to nobody.
7. **Mentions are `<@handle>` and `<#name>` on the wire.** §7.3 already promises bots that shape.
   The composer writes the token when somebody picks from the list; the client renders it back as a
   name. The list matches a handle *or* a name, because a handle comes from an email address and is
   frequently not what somebody is called.
8. **The mention list is a listbox beside a textbox, not a combobox.** The textarea keeps
   `role=textbox` — it is one, every caller finds it by that role, and the session composer would
   otherwise change shape too. The list is a `listbox` the textarea points at with `aria-controls`
   and `aria-activedescendant`; the caret never leaves the composer, which is what makes typing
   through a suggestion work at all.
9. **Reading is the client's statement.** `POST …/read` with the last message the client has shown.
   The api does not guess from a scroll position it cannot see.

### Consequences
Chat works: a team can talk, thread, pin and correct itself. The unread weight the sidebar has been
drawing since task 2.1 now has something to count.

What is not here: reactions, files and unfurls (2.3), interactive blocks (2.5), bots as authors
(2.6), and search (2.4). Message blocks from a bot are already storable — nothing else can write
one yet.

### What was actually verified
`e2e/messages.e2e.ts` at both viewports, two browsers: a message arrives for the other person; a
mention is picked from the list and lands as a mention rather than the token typed; a reply makes a
thread with a reply count; a pin shows for everybody and a save for only one of them; an edit shows
"(edited)" and opens what it said before; a delete leaves "This message was deleted."; and the
second person's unread badge goes quiet once they have read the channel. `apps/api/test/messages.
test.ts` covers the rules directly: posting into a channel you are not in is refused, paging by id
both ways, the edit history, a thread that stays one deep, pins against bookmarks, a mention that
weighs on the channel, a thread reply that does not, and the delete a member may not do to somebody
else's message. The mention list's keyboard and its axe pass are
`packages/ui/src/shell/composer.ct.tsx`.

## ADR-0093: Uploads are inert, identifiers unfurl as reads, and a phone is told by the bus

- Status: accepted; amended by ADR-0221 (a work item unfurls)
- Date: 2026-09-15
- Task: 2.3

### Context
§5.2 asks for reactions, file uploads with previews, unfurls for Perch identifiers, and web push,
with the acceptance that a push arrives on a phone for a mention. Three of those are ordinary
features over the 0.5 schema. The fourth is the first time Perch talks to a service outside the
instance on somebody's behalf, and files are the first time Perch serves bytes a stranger chose.

### Decision
1. **A reaction is the channel's, and yours is a toggle.** Everybody in the room sees every pill;
   the pill says how many and whether one of them is you. Adding the one you already have changes
   nothing and publishes nothing. An emoji is a handful of code points with no whitespace and no
   control characters — a reaction is not a second way to write a message.
2. **Every upload downloads; only drawable images preview.** `GET /api/files/{id}` always answers
   `application/octet-stream` as an attachment, with `nosniff` and a sandbox CSP, whatever the file
   says it is. `…/preview` serves the bytes as themselves only for PNG, JPEG, GIF, WebP and AVIF.
   SVG carries script, so it has no preview at all. Perch serves uploads from its own origin, where
   a rendered SVG or HTML file would be a session's worth of XSS; the allow-list is the whole
   defence and it is a short one.
3. **One path per upload, dedup later.** `storage_key` is a fresh uuid under the workspace, so two
   people who send the same bytes each keep the name they sent. `sha256` is recorded for the dedup
   that can come later without a migration. The preview of an image is the image: nothing is
   re-encoded yet, and the cap is 25 MB.
4. **A file block may only name a file of its own workspace.** Ids are guessable in the sense that
   any uuid is; posting or editing a message checks every `file` block against the channel's
   workspace, which is what stops one workspace pointing at another's upload.
   The other half of that rule is weaker and worth saying out loud: reading a file is authorized
   against its **workspace**, not against the channel it was posted in. A member of the workspace
   who has a file's id may read it even if it was attached in a private channel they are not in.
   Ids are UUIDv7, never listed, and only ever handed out beside a message the reader could already
   see — but this is not the same guarantee a private channel gives its messages. Making it the
   same means checking that some message naming the file is in a channel the caller can see, which
   needs a containment query over `messages.blocks` and a GIN index to go with it; that lands with
   search (2.4), which needs the same index. Until then a private channel's attachments are as
   private as their ids.
5. **An unfurl is a read, asked once per page.** `POST /api/workspaces/{ws}/unfurl` takes the
   identifiers the client found on screen and answers with a card for each one the caller could have
   opened — nothing else, not even a "you cannot see this". A private channel unfurls for its
   members only; an identifier from another workspace is not a card. The client asks once for
   everything visible rather than once per message.
6. **Push subscribes to the bus like everything else.** The push subscriber watches
   `message.created`, works out who was named, and notifies their devices. Nothing in the message
   path knows about phones. §7.7's event list is unchanged: no `mention.created` was invented for
   this.
7. **Perch ships the web push cryptography itself.** RFC 8291 encryption and RFC 8292 VAPID are a
   hundred lines of WebCrypto with no network of their own, and this is the one place a self-hosted
   Perch talks to a third party for a user — the less of that is somebody else's code, the better.
   The test is the other half of the protocol: it plays the browser, decrypting what Perch would
   POST from the specification rather than from the implementation.
8. **The instance's VAPID keys are made on first use**, kept in `instance_settings` with the private
   half sealed by the vault (`push:vapid`). Laptop mode notifies people with no configuration; a
   team instance needs no new env either.
9. **`push_subscriptions` is a new table** (migration 0014), which §6 does not list. A subscription
   is an endpoint and two keys per device and has nowhere else to live; `notifications` is the inbox
   of §6 and a different thing. The routes sit under `/api/me/push-subscriptions` and
   `/api/me/push-key`, which §7.1 also does not list — a device belongs to a person, not to a
   workspace.
10. **A device that is gone is retired, not retried.** A push service answering 404 or 410 marks the
    subscription expired; it is never offered again and nothing more is sent to it.

### Consequences
A channel can carry more than words, and somebody who is not looking gets told. The tests cover the
halves separately for a reason: no test machine has a real push service, so `apps/api/test/push.
test.ts` proves Perch encrypts and POSTs the right thing to the right devices, and `e2e/push.e2e.ts`
proves the worker turns a delivered message into a notification and an in-app line. Between them the
whole path is covered; neither half stands in for the other.

What is not here: a full emoji picker (six quick ones and no more), thumbnails, virus scanning,
S3-backed storage (`PERCH_S3_*` is still unread), unfurls for work items and pull requests, and mute
preferences — a person who wants quiet turns notifications off for the device.

The initial bundle is at 178.7 KB of its 180 KB budget. The toasts and the push helper are in the
entry because the shell renders them; the next feature that touches the entry will have to lazy-load
something or the budget moves, with its own ADR.

### What was actually verified
`apps/api/test/reactions.test.ts` (3), `files.test.ts` (5), `unfurls.test.ts` (4), `push-crypto.
test.ts` (5) and `push.test.ts` (4): pills and their counts with two people, the `reaction.*` events,
an upload said in a channel and served back with its headers, an SVG that never previews, a file
another workspace may not name, the unfurl rules including the private channel, the RFC 8291 round
trip against an independently written receiver, the VAPID signature verified against its own public
key, and a mention that arrives at a stand-in push service as ciphertext the test decrypts.
`e2e/reactions-files-unfurls.e2e.ts` and `e2e/push.e2e.ts` at both viewports: a reaction from the
toolbar and off again from the pill, a PNG attached and drawn (`naturalWidth > 0`), an identifier
that becomes a card, the worker registering, and a push delivered through the DevTools protocol
showing up as a live region with a link that lands in the right place.

## ADR-0094: Search is two queries, and a file is as private as the message it was said in

- Status: accepted; amended by ADR-0221 (posting a file takes the right to read it, and it goes with its last message)
- Date: 2026-09-15
- Task: 2.4

### Context
§5.2 asks for "Postgres full-text over messages and files with filters" with a results page and a
peek, and the acceptance is 150 ms on 100,000 messages. The schema has had what search needs since
task 0.5: a generated `text_search` tsvector on `messages` with a GIN index. ADR-0093 also left one
thing open on purpose — files were authorized against their workspace rather than the channel they
were posted in — and said the fix would come with this task, because it needs the same index.

### Decision
1. **The matching is Postgres's.** `websearch_to_tsquery('english', …)` parses what people type —
   bare words, quoted phrases, `or`, `-not` — without throwing on punctuation, and `ts_rank_cd`
   ranks. No second index, no search service (spec §3.1).
2. **Two queries, not one.** The first picks ids and ranks and takes the top of them; the second
   fetches those rows and joins the channel and author names. Measured on 100k messages in PGlite
   with a term matching a third of them: one query that ranks and sorts whole rows (blocks jsonb and
   tsvector included) takes ~145 ms; ranking the id/rank pair and fetching thirty rows takes ~45 ms.
   The acceptance is met with room to spare, and it is met by the shape of the query rather than by
   a warm cache.
3. **Scope before filter.** Every search is restricted to the channels the caller can see before any
   filter is applied. A `channel` they cannot see is refused through `channelFor` — 404, the same
   answer the channel itself gives (ADR-0090) — rather than quietly returning nothing, because an
   empty result would confirm the channel exists.
4. **Files are matched by name.** A file name is short and a workspace has thousands of files, not
   millions; `ilike` over them is cheaper than a second tsvector to maintain. If that stops being
   true, the column is there to add.
5. **A file is as private as the message it was said in.** Reading a file now requires being its
   uploader or seeing a message that points at it in a channel the caller can see, which is what
   ADR-0093 left open. The check is a jsonb containment — `blocks @> '[{"type":"file","fileId":…}]'`
   — with a GIN index (`jsonb_path_ops`, migration 0015) behind it. A file nobody has posted is its
   uploader's alone; anything else answers 404, not 403, so an id proves nothing.
6. **Results are marked, not summarized.** The api returns the message; the client marks the words
   that matched. `ts_headline` would mean a second parse of every result on the server for a
   fragment the client can produce from text it already has.
7. **A result opens as a peek** (spec §4) with "Open full" to the channel, because following a
   result straight out of the page loses the list of results.

### Consequences
Chat is searchable and the last hole in file privacy is closed. The `messages_blocks_idx` that does
it is also what a "which messages carry this file" question will want later.

What is not here: search over sessions, work items and code (spec §5.7's `@codebase` is Phase 3),
`type=files` ranking (files come back newest first), highlighting inside code blocks, and paging —
a search answers with its best 50 and asks you to narrow rather than scroll.

### What was actually verified
`apps/api/test/search.test.ts`: stemming and phrases and `-not`; the filters; a private channel that
keeps its messages and its attachments to its members, including the 404 for naming it; files found
by name only where they could have been seen; and the acceptance — 100,000 messages seeded in the
database, three searches, the slowest under 150 ms (about 50 ms in practice, printed by the test).
`e2e/search.e2e.ts` at both viewports: two channels, a word in each, the marked results, the channel
filter narrowing them to one, the peek and its "Open full" landing in the right channel, and a
search that finds nothing saying so.

## ADR-0095: An answer lives in the block, and reaches a bot off the bus

- Status: accepted; amended by ADR-0228 (only Perch writes an answer, and an edit keeps it)
- Date: 2026-09-15
- Task: 2.5

### Context
§5.2 asks for interactive blocks — `button`, `select`, `form`, `approve_deny`, `progress` — where
"interactions post `interaction.received` {block id, values, user, message} to the owning bot over
the Bot API and update the block in place". Two questions are left open by that sentence: where the
answer is kept, and which seam the payload travels on. The bus catalog is exactly §7.7's list and
`packages/events/test/events.test.ts` asserts that nothing else is on it, while `interaction.received`
is a §7.3 Bot API event — so it cannot simply be published. A bot cannot author a message until the
runtime lands in 2.6, and the transports for the Bot API (the socket, the signed webhook) arrive
with 2.6 and 2.7.

### Decision
1. **The answer is written into the block** as `state` on `messages.blocks`: who answered (`byType`,
   `byId`, `byName`), when, and the values. The message carries its own outcome, so the person who
   opens the channel tomorrow reads the same thing as the person who pressed the button — no second
   request, nothing to replay, and one row to keep. `approve_deny` also keeps its `decision` field,
   because the spec gives it one.
2. **Answering is not editing.** `updateMessageBlocks` takes `history: false`: no `message_edits`
   row, no `editedAt`, no "(edited)" mark. Nobody rewrote the message; a question it asked was
   answered, and what changed is visible in the block itself. Filing it as an edit would make the
   history a log of everyone's clicks and put "(edited)" on a message nobody edited.
3. **A block is answered once.** The first answer wins and a second is refused (409). A block with
   no `id` cannot be answered at all: there would be no way to say which of two buttons was pressed.
4. **Answering is writing in the channel** — the same membership check as saying something there,
   not a weaker one. A reader sees the question and is offered no controls.
5. **`interaction.received` goes on its own seam**, `createBotEvents()` in `packages/bots`, not on
   the bus. The bus catalog stays exactly §7.7; the Bot API keeps its own Slack-shaped envelope
   (`{type, botId, workspaceId, payload, ts}`), and the transports in 2.6 and 2.7 subscribe there
   rather than being wired into the features that emit. It is in-process like the bus: a subscriber
   that throws never fails the person who clicked, and an event with nobody listening is not an
   error. `botId` is null until a bot can own a message.
6. **The in-place update travels as `message.updated`**, which is already on the bus and already
   fans out over the WebSocket, so every open tab redraws the block at once with nothing new added
   to the catalog.
7. **`BlockRenderer` is one component behind a subpath** (`@perch/ui/blocks`), not the package
   barrel, because it carries the chat i18n fragment and the barrel is reached from the entry chunk
   (ADR-0085). It renders the five kinds and their answered states; the app keeps the blocks that
   need its own data — text with its mentions, files — and passes them in as `fallback`.
8. **A select sends on a button, not on change.** A native `select` fires `change` per arrow key
   while it is closed, and an answer is one-shot and final: the keyboard would spend it on the first
   option passed over.

### Consequences
A bot can ask a question in a channel and be told the answer, and the message is the record of it.
The Bot API seam exists before anything can transport it, which is what lets 2.6 and 2.7 subscribe
rather than reach into chat.

What is not here: a `form` that opens as a modal (§5.2 says "(modal)"; it renders inline, which is
what works at 390 px and keeps the answer beside the question — a modal can wrap it later without
changing the contract), editing an answered block back to unanswered, per-person answers (one block,
one answer), and the rate limit §7.3 gives bots, which belongs with the Bot API's own routes in 2.6.

### What was actually verified
`apps/api/test/interactions.test.ts`: an approve button answered, its `state` and the §7.3 payload
checked field by field, `message.updated` published, no `message_edits` row and no `edited_at`, a
second press refused; a select and a form checked against the block that asked (a value that is not
an option, a missing required field); a block that is not there (404), a text block and a `progress`
block refused as not questions (409); somebody outside the channel refused, and a deleted message
refused. `packages/bots/test/events.test.ts`: the §7.3 catalog, the payload schema rejecting an
extra field and a bad block type, and a throwing subscriber that never fails the caller.
`packages/ui/src/components/blocks.ct.tsx`: all five kinds, answered in place, axe clean at both
viewports, a reader offered nothing to press, and no horizontal overflow at 390 px.
`e2e/interactive-blocks.e2e.ts` at both viewports: a message of blocks posted over the contract a
bot will use, arriving without a reload, approved and answered in place with no "(edited)" mark, a
select showing the option's label afterwards, and the same thing after a reload.

## ADR-0096: A bot is a member with a ledger, and everything it is told is somebody's words

- Status: accepted; amended by ADR-0198 (whom a bot reads, writes and remembers for)
- Date: 2026-09-15
- Task: 2.6

### Context
§5.3 describes a bot as identity, persona, brain, tools, triggers, scope, memory, budget, rate limit,
owner and visibility, with four ways to make one; task 2.6 is the first of them — the native runtime
— and its acceptance is "a template bot answers a mention within budget". The schema for it (§6
`bots`, `bot_installs`, `bot_runs`, `bot_memories`) did not exist yet, nothing in Perch had ever
called a model directly (sessions call engines on runners), and §7.7's bus catalog has events for a
bot's runs and installs but none for the bot itself.

### Decision
1. **A bot is a member of the channels it is installed in.** `bot_installs` carries the scopes, and
   the install also writes the `channel_members` row that the rest of chat already understands — so
   a bot reads and writes with the same checks as anybody else, and its name and `BOT` badge come
   from the same join as a person's.
2. **The brain is a model profile, called through the AI SDK.** `@perch/gateway` turns a profile
   into a language model: first-party adapters for the providers Perch knows, OpenAI-compatible for
   everything else. The credential is decrypted in `BrainsService`, handed to the gateway, and held
   by the model object for the length of one call — never in a prompt, a log line, a bot's context
   or a response (AGENTS §1.6).
3. **A bot runs on its owner's credential**, and a workspace-visible bot therefore needs an admin to
   create it (`bots.admin`): spec §3.6's "a bot visible to more than one person runs on Lane A or a
   local model" is about whose money and whose account a shared bot spends.
4. **Budgets are checked against the ledger.** Every turn writes a `bot_runs` row with tokens and
   cost, so `dailyUsd`, `perRunUsd` and `perHourRuns` are arithmetic over rows rather than a
   guess. A bot over its budget answers with the reason instead of going quiet — silence looks like
   a broken bot — and the refusal is recorded. A run that overruns what was left finishes and says
   so: the money is already spent, and the honest thing is to show it.
5. **The reply is a placeholder that fills in** (§5.4), and rewriting it is not an edit: no
   `message_edits` row, no "(edited)" — the same `history: false` path interactive blocks use
   (ADR-0095). A channel's answer goes in the thread of the message that asked; a DM has no thread
   to open, so it goes in the conversation.
6. **Tool outputs are wrapped as untrusted, without exception**, and the system prompt says what the
   wrapper means. The wrapper is applied by the registry rather than by each tool, and content that
   tries to close it early has its tags stripped first.
7. **`http_fetch` refuses the network Perch runs on**: no loopback, link-local, private range or
   `.internal`/`.local` name. A bot is not a way to reach the metadata service or a neighbour's
   port. `web_search` is a pluggable endpoint (`PERCH_SEARCH_URL`, Brave-shaped) and says it is not
   configured rather than inventing results.
8. **Triggers are a pure function** of the spec and what happened (`packages/bots/src/triggers.ts`),
   so the rule a bot answers by can be read and tested without a database or a model. `channel_join`
   is the bot's own arrival rather than everybody else's, which is the reading that does not turn a
   greeting into a doorbell. Schedules are the queue's: `bot:<id>:<n>` keyed cron rows on the `bots`
   queue, rescheduled whenever the spec changes.
9. **The runtime never touches Perch.** `packages/bots` is triggers, tools, budget arithmetic and
   one turn over a `BotHost` interface the api implements — no database, no network of its own, no
   credential, and no import of anything but `@perch/db`'s types and the AI SDK.
10. **A bot's turn never happens inside the request that caused it.** The bus subscriber starts the
    run and returns; whoever posted the message gets their 201 immediately.
11. **Recall without an embedding model falls back to the words.** `bot_memories.embedding` is
    nullable and the HNSW index is partial: a Perch with no embedding model configured still keeps
    and finds what a bot remembered, by `ilike` over the content, rather than pretending to a vector
    it never computed.

### A note on shutdown
`BotsService.settled()` waits for whatever a bot is in the middle of saying, and the obvious place
to call it is `boot`'s `close()`. It was not called there: adding **any** extra `await` to `close()`
— `await Promise.resolve()` was enough, at any position — made `apps/api/test/preview-tunnel.test.ts`
spin at 100% CPU during teardown, and that reproduced on `main` without a line of task 2.6 in the
tree. So the spin was a latent bug in the shutdown path rather than something bots introduced.

**Fixed in ADR-0109**, and the drain is now in `close()`: a run in flight finishes instead of being
abandoned with its `bot_runs` row left `running`.

### Consequences
A workspace can have bots that answer, on any provider somebody has a key for or on a local model,
with what each one costs visible per turn. The Bot API seam from 2.5 now has a runtime beside it for
2.7's transports to attach to.

What is not here: the Forge UI (2.8), spec and code bots and the QuickJS sandbox, the Bot API's own
routes and tokens (`chat.postMessage` and friends), bot-to-bot mentions and chains (2.7), DM-a-bot
(2.9), `sandbox_exec`, `repo_read`/`repo_search`, `open_session`, `image_generate` and MCP attach,
per-install tool narrowing beyond the spec's own list, and typing indicators while a bot thinks.

**Spec deviation.** §7.7's catalog has `bot.installed|uninstalled|run_*` but no event for a bot
being created, changed or deleted, and the catalog is closed (a test asserts it is exactly the
spec's list). So bot CRUD publishes nothing and is therefore not in the audit log; when the spec
grows `bot.created`/`bot.updated`, the publish plugs into the same places.

### What was actually verified
`apps/api/test/bots.test.ts` against a stub OpenAI-compatible endpoint (the whole lane: credential in
the vault → gateway → streamed answer): a bot made, refused a taken handle, installed and a member of
the channel; **the acceptance** — a mention answered in the thread, by name, badged, with no
"(edited)", and a `bot_runs` row carrying the model, 120 input and 30 output tokens; the channel's
flow left alone; the model shown the conversation with people's names; silence when nobody named it;
the test chat answering without posting; a rate limit refusing the next run and saying so where it
was asked; a scheduled trigger keyed in the queue and firing into the channel it names; a private
bot invisible to the workspace's owner; and a member refused a workspace-visible bot. Plus the
guards: `fetchable` refusing loopback, private, link-local, `::1`, `file:` and nonsense, and
`readable` stripping scripts.
`packages/bots/test/runtime.test.ts` and `triggers.test.ts` (ADR-0095's commit and this one): the
placeholder, the cost, the budget, the wrapper, and every trigger.
`e2e/bots.e2e.ts` at both viewports: a brain and a bot made over the routes the Forge will use, a
mention in the composer, the answer arriving in the thread with the BOT badge, axe clean, and the
run on the ledger.

## ADR-0097: A tag is a hop, and hops are counted

- Status: accepted
- Date: 2026-09-15
- Task: 2.7

### Context
§5.4 makes a mention the way bots work together and then spends most of its length on what stops that
going wrong: a hop limit, no self-mention, repeat-pair detection, a per-thread budget, a breaker that
pauses the thread and asks a person, and `/stop`. Task 2.6 already made a bot answer a mention, and
nothing in it distinguished a person's mention from another bot's — which is exactly the loop §5.4 is
about.

### Decision
1. **One enforcement point.** A tag arrives as an ordinary message either way — a bot calling the
   `mention` tool posts one, and a bot that simply writes `<@gamma>` in its reply has tagged them
   too. So the rails live where a trigger is matched (`offer`), not in the tool: whatever route a
   mention took, it is counted, paired and paid for the same way.
2. **A bot's reply is offered when it is finished.** A reply reaches people by editing the
   placeholder, so its words never travel on `message.created`. The finished text is handed to the
   other bots explicitly, once — which also means a streaming edit can never set anything off.
3. **The rails are arithmetic over the hops so far** (`packages/bots/src/chains.ts`), so the rule can
   be read and tested without a database: bot-to-bot hops are what the limit counts, a person's
   mention is not one, and A → B → A → B trips on the third leg while A → B → C does not.
4. **The thread's budget is the starting bot's** `budget.perThreadUsd`, spent across every hop —
   which is §5.4's "inherited from the root and split across hops" without inventing a second ledger:
   each hop's cost is on its own `bot_chains` row.
5. **The breaker pauses the thread in the thread's own state.** `chain.stopped` and `chain.breaker`
   are thread facts (§5.4's "shared state: the thread + thread_facts"), so pausing needs no new table
   and a client can see why. A fact is never written as null — the column is json and not-null — so
   clearing one writes an empty string.
6. **The intervene card is an interactive block** (task 2.5): an `approve_deny` whose id carries the
   thread, answered through the route that already exists, and heard on the Bot API seam that already
   exists. Continue clears the pause; Stop leaves it. The inbox copy of that card is task 2.10.
7. **`/stop` and `/resume` are ordinary messages** a person writes, not a control channel: the
   message stands as the record of who called it, and the bots read the fact it sets.
8. **A tag's mode is remembered beside the message it travels on** (consult, handoff, fanout), in
   process, until the hop it causes is recorded. A mention is a message, and a message has nowhere
   to carry a mode; the alternative — a marker in the text — would be visible to everybody reading
   the channel.

### Consequences
Bots can work together in a thread and a person can see what that cost, stop it, or let it go on.
The rails are the same whether a bot was tagged by a person, by another bot's tool call, or by
another bot's prose.

What is not here: an orchestrator flag that lets some bots skip the untrusted wrapper ("unless from a
trusted orchestrator"), group handles (`@newsroom-crew`), task cards for a hand-off (work items are
Phase 3), `policy.yaml` deciding who may tag whom and whether bot-to-bot DMs are allowed (the policy
engine is 2.11 — until then the defaults are the code's), the inbox's copy of the intervene card
(2.10), and typing indicators.

### What was actually verified
`packages/bots/test/chains.test.ts`: a person's tag is not a hop and the first bot-to-bot one is; a
bot never answers itself; six hops by default and two when the spec says two; A → B → A → B tripping
while A → B → C and A → B → A → B → C do not; the budget spent across hops with what is left
reported; and the summary a header shows.
`apps/api/test/chains.test.ts` against the stub provider — **the acceptance**: three bots complete a
fan-out (the lead tags two, both answer, and all three hops are on the chain with their costs), and a
ping-pong pair trips the breaker (the thread pauses, the intervene card is posted, nothing more
happens while it is paused, Continue lets them go on again, and they answer). Plus `/stop` halting a
thread outright and `/resume` letting it carry on.
`packages/ui/src/components/chain-header.ct.tsx` and `packages/ui/test/chain-header.test.ts`: the
header's hops, bots, money and paused state, axe clean, and nothing at all when nothing has happened.
`e2e/chains.e2e.ts` at both viewports: a person asks the lead, the lead tags the desk, the desk
answers, and the thread's header counts two hops with both bots named.

## ADR-0098: A template is a filled-in form, not a bot

- Status: accepted
- Date: 2026-09-15
- Task: 2.8

### Context
§5.3 gives the Forge "form + live test chat + templates" and names six of them. The obvious way to
ship templates is to have the api create a bot from a template id — one click, a bot exists. The
other way is to have the template fill the form in and let the person press Create.

### Decision
1. **A template fills the form in.** `BOT_TEMPLATES` is data; picking one writes a draft into the
   form, and the ordinary `POST …/bots` creates whatever the person ends up with. Nobody gets a bot
   they have not read, the handle can be changed before it is taken, and there is no second creation
   path in the api to keep in step with the first.
2. **The templates live in `@perch/bots/templates`, a module with no imports.** The Forge runs in a
   browser and the bot runtime must not: a subpath of plain data keeps the AI SDK, the tools and the
   host out of the web bundle while the list stays in the package it belongs to.
3. **The Forge is a section of workspace settings**, beside Brains and Connections, rather than a
   seventh rail mode. A bot is configuration of the workspace in the same sense a brain is, and §4's
   rail has its six modes.
4. **The test chat is the ordinary run with nowhere to post it** (`quiet`), so what a person tries in
   the Forge is exactly what a channel would get, ledger row and all.
5. **Skills are part of the spec, not files yet.** §5.3's `skills/` in the Agent Skills format
   arrives here as `spec.skills` — name, description, instructions — put in front of the model with
   the persona. The directory form belongs with spec bots (`bot.yaml` + `skills/`), which is a later
   task; the shape is the same one, so those files will parse into this field.

### Consequences
Six good starting points, and a bot that is always something the person chose. The templates are
a list anybody can extend without touching the api.

What is not here: editing a bot's spec after it exists (the form creates; the card pauses, installs
and tries), the live test chat as a conversation rather than one question, spec bots and code bots,
and per-install tool narrowing in the UI.

### What was actually verified
`packages/bots/test/templates.test.ts`: the six the spec names, unique handles, every template
parsing as a bot spec the api would take, only tools that exist, and the newsroom's schedule saying
when and where. `packages/bots/test/runtime.test.ts`: a bot's skills in its prompt, and a skill with
no instructions left out. `e2e/forge.e2e.ts` at both viewports — **the acceptance**: Grok Newsroom
picked from a template, the form filled in from it, created against the workspace's brain, put in
#general, tried in the Forge's test chat, and then answering `@grok` in the channel with its BOT
badge; axe clean on the Forge.

## ADR-0099: A chat with a bot is a room of threads

- Status: accepted
- Date: 2026-09-15
- Task: 2.9

### Context
§5.2 asks for "DM-a-bot: 'New chat' starts a fresh thread; model picker per DM when the bot allows".
Two things have to be decided: what a chat *is*, and where the picked model is kept.

### Decision
1. **A chat with a bot is an ordinary DM, and every chat in it is a thread.** Opening it makes a
   `dm` channel with the person and the bot in it, one per pair, found rather than remade the second
   time. "New chat" is not a new room and not a new column anywhere: it is simply nothing selected,
   so the next message is a root and the chat hangs off it. A room of threads means the search,
   read state, pins and everything else already written work on chats as they are.
2. **A bot sees the conversation it is in.** Asked in a thread, that is the thread — its root and
   the replies under it, which also fixes a bot answering in a channel thread having never been
   shown the message that started it. Asked in a room, it is the room's recent flow, as before. A
   chat is always a thread, so a new chat starts the bot on what is said in it and nothing else.
   This is what "fresh context per thread" means, and it needs no new memory setting.
3. **The picked brain is kept on the install** (`bot_installs.scopes.brain`), not on the bot and not
   on the person. A DM is one person's room, so per room *is* per person there; and the same field
   will carry a channel pinned to a local model when the policy engine (2.11) wants one, rather
   than a second mechanism for the same idea.
4. **A bot has to offer the choice.** `spec.brain.pick` makes the picker appear; without it the api
   refuses with a conflict rather than ignoring the ask. A bot's maker decides whether its answers
   may come from somewhere else, which matters when the persona was written for one model.
5. **The bot's reply always hangs off what it answers**, in a DM as in a channel. It was the only
   way to make chats hold together, and it costs nothing elsewhere: a room already threaded them.

### Consequences
No migration: the room is a channel, the chat is a thread, the choice is a scope. `New chat` is
free, and a chat can be reopened from the picker with its own context intact. The cost is that a
person cannot talk to a bot in a flat, unthreaded DM any more — every exchange belongs to a chat —
which is the shape §5.2 asks for. Group DMs with a bot in them behave the same way.

## ADR-0100: An inbox item says what it is, rather than being looked up

- Status: accepted; amended by ADR-0220 (a deleted message, and a snooze that runs out)
- Date: 2026-09-15
- Task: 2.10

### Context
§6 gives `inbox_items` its columns: workspace, user, kind, ref_type, ref_id, status, snoozed_until,
resolved_at. Nothing in that row says what the item is *about*, so rendering a queue of twenty means
twenty lookups across five services — a session's pending permission, a message and its channel, a
thread's chain, a bot and its ledger — each of which has to exist and be readable at that moment.

### Decision
1. **One added column: `payload` jsonb**, holding the title, the body and the path the item points
   at, written by the subscriber when the item is made. A spec deviation, and the only one here:
   `notifications.payload` already works this way, and it is what makes a queue one query and a
   phone's launch tab cheap enough to ask for on every start.
2. **A unique index on (user, kind, ref_type, ref_id)**, also not in §6. It is what makes the
   subscriber idempotent: an event delivered twice is one row, and a thing that needs a person again
   after being resolved re-opens the row it already had rather than piling up duplicates.
3. **The inbox is read-only about the world.** Resolving an item puts the row away; it never acts on
   what the row points at. The one exception is by design and lives in the client: Approve and Deny
   on a permission call the session's own endpoint, and the item then resolves itself off
   `session.permission_answered`. So there is one place that answers permissions, and the inbox is a
   second way to reach it rather than a second implementation of it.
4. **`ref_id` is text, not a uuid.** An engine's permission id is its own string (§7.6), so a
   permission item points at `<session>:<permission>` and the client splits it.
5. **A snooze is resolved on read.** `status=open` includes a snoozed item whose moment has passed,
   so nothing has to sweep the table on a timer for a phone to show the right count.

### Consequences
A queue renders in one query and says the same thing the push notification said. What an item says
is what was true when it arrived — a permission whose tool was renamed still reads as it did — which
is right for a record of "this needed you", and is why the row also carries the path to the live
thing. Migration 0018 adds the table.

## ADR-0101: The policy is evaluated where the context is, and the runner keeps its floor

- Status: accepted; amended by ADR-0196 (models) and ADR-0227 (layers, who writes, channels)
- Date: 2026-09-15
- Task: 2.11

### Context
§5.7 puts `.perch/policy.yaml` at workspace and project level and lists rules that live in very
different places: branches and commands belong to a runner, models and budgets to the api, bot rails
to a thread. Task 1.5 already gave every runner fs/git/exec method a policy hook (ADR-0070) with a
built-in floor. The question is where the *document* is read and who asks it.

### Decision
1. **`@perch/policy` owns what a document means** — the schema, the merge, and `evaluate(policy,
   request)` — and knows nothing about databases, runners or HTTP. One evaluator, so the dry run and
   every enforcement point cannot drift apart.
2. **The api evaluates; the runner keeps its floor.** The api has the workspace, the channel, the
   project and the model to hand, so that is where the document is read and enforced. A runner goes
   on refusing what it always refused, whatever the document says, so a policy can only tighten what
   an agent may do. Pushing the document down the §7.6 protocol — so a runner enforces the same
   `commands.deny` inside a session's own tool calls — is a later task, and is why `commands.deny`
   is answered by the dry run today rather than at a second enforcement point.
3. **A later layer narrows and never widens.** Lists join, allow-lists shrink, ceilings take the
   lower number, and a switch that is off by default cannot be turned on further down. A project can
   tighten what it inherits; that is the whole point of having two levels.
4. **A document that will not parse is an empty policy, not a locked door.** A broken file must not
   take the workspace down; writing one through the api is refused (422) so it cannot get there
   quietly, and a file that arrives another way simply does not apply.
5. **The documents live in §6's `policies` table**, one row per workspace and one per project that
   has its own, with `rules` holding what the document parsed to and `version`/`updated_by` saying
   which change this is and who made it. One column is added to that table — `yaml`, the document as
   it was written — because what comes back has to be what somebody typed, for a file people are
   meant to read and check in. The parsed form is cached for five seconds so a busy channel does not
   re-read it per message.

   *Corrected after the fact:* this first shipped as `policy_yaml` columns on `workspaces` and
   `projects` (migration 0019), which is not what §6 says, and the commit that did it wrongly
   claimed no spec deviation. Migration 0020 moves the documents to the `policies` table and drops
   those columns; the one remaining deviation is the added `yaml` column, recorded here.
6. **A refusal is a 451 and a `policy.violation`.** One shape everywhere: the error says which rule,
   the event is what the audit log and any card are built from, and a bot refused in a channel says
   so in the thread rather than going quiet.

### Consequences
The acceptance holds at both ends: a channel pinned to local models refuses a cloud profile before
the model is ever built, and `git push --force` comes back refused from the same evaluator that the
runner's floor refuses it with. What is not yet enforced at a second point — `commands.deny` and
`paths.*` inside a running session — is the runner's floor today and named as such here, rather than
quietly missing.

## ADR-0102: Secrets are looked for in what a commit is about to take, not in the working tree

- Status: accepted; amended by ADR-0227 (what is read)
- Date: 2026-09-15
- Task: 2.12

### Context
§5.7 asks for "secret scanning on every agent diff before commit". A scanner can run in many
places — a file save, a diff apply, a commit, a push — and each catches a different set of
mistakes at a different cost.

### Decision
1. **The gate is the commit.** A key in a file somebody is still editing is a draft; a key in a
   commit is in history, and history is the one place it cannot be taken out of. So `POST
   .../git/commit` reads what it is about to take and refuses before the runner is asked. Saving a
   file stays fast and quiet, which is what makes the gate bearable.
2. **What it reads is the whole change, not `git diff`.** `git diff` knows about files git already
   knows about, and the file an agent has just written is untracked — exactly the case that
   matters. The api asks for the status too and reads each untracked file the commit would take (up
   to 200 files, skipping binaries and anything over 512 KB), so the scanner sees it as the new
   file it is.
3. **Findings carry a mask, never the value.** `sample` is the first and last four characters. A
   card that repeats a key to warn about it has leaked it a second time, into a screenshot, a log,
   or a bug report.
4. **Lines being removed are not findings.** Taking a key *out* is the thing we want to encourage.
5. **The rules are prefix-first.** A provider's own prefix (`ghp_`, `sk-ant-`, `AKIA`) is the
   strongest signal there is; the one shape without a prefix — a name that says secret beside a long
   value — is the only rule likely to be wrong about a repository, and is the one `allowRules` is
   for. Placeholders and example files are skipped, because a scanner people learn to click past is
   worse than none.
6. **It is part of the policy document.** `secrets.scan`, `secrets.ignorePaths` and
   `secrets.allowRules` live beside the other rules (ADR-0101), so a project can name its own
   fixture directories and only a workspace can turn scanning off.

### Consequences
A planted key blocks the commit with a card at both viewports, and the same commit goes through once
the key is out. The cost is one extra `git.diff`, one `git.status` and a read per new file on every
commit; the scan itself is a few regular expressions over the added lines. What this does not catch
is a key committed from a terminal inside the runner, which is the shell's own business (ADR-0101).

## ADR-0103: A project's environment is write-only, and the transcript is redacted

- Status: accepted; items 2 and 6 amended by ADR-0196
- Date: 2026-09-15
- Task: 2.13

### Context
§5.7 asks for an encrypted per-project env, "injected into runner, previews, sessions; never into a
model context". The second half is the hard one: a session runs with the values, an agent can print
them, and the transcript is both a record people read and something a model is shown later.

### Decision
1. **Values never come back over the wire.** `GET .../env` answers with keys, sources and when each
   was set. There is no route that returns a value, so there is nothing to leak through the api,
   the SDK, a screenshot or a log line. Each value is sealed under `project-env:<project>:<key>`, so
   a ciphertext is bound to the row it belongs to.
2. **The transcript is redacted at the one place every event passes.** `SessionService.record()`
   replaces any of the project's values with `[redacted: NAME]` before the event is persisted or
   fanned out, walking the whole event rather than a known field, because a value can arrive in a
   tool's arguments as easily as in text. The engine still runs with the real values; only the
   record is cleaned.
3. **A session's secrets are read once, when its engine is made** — which is before any event of
   that round can arrive — and cached for the life of the process. Re-reading per event would mean
   a decrypt per token of streamed text.
4. **Values under six characters are not redacted.** A three-character value turns a transcript into
   noise, and a secret that short is not one.
5. **`pty.open` takes an `env`** (additive to §7.6, like ADR-0073's `pty_id` and ADR-0083's
   `mcp_servers`), so a terminal — and the dev server somebody starts in it, which is what a preview
   proxies — has the project's environment. `PERCH_*` names are never taken from a project.
6. **The model's credential wins.** The project's environment goes in first and the model profile's
   own credential on top, so a project variable cannot stand in for a provider key (AGENTS.md §1.6).

### Consequences
The acceptance is provable rather than asserted: the fixture agent is asked to print `DATABASE_URL`,
answers with the value, and the transcript says `[redacted: DATABASE_URL]`. What this does not cover
is a value the agent transforms before printing — base64, or a string it assembles — which no
redactor can catch; the answer to that is the same as everywhere else, that an agent is given what
it needs and nothing more.

## ADR-0104: The app-js budget grows with the app; the initial one does not

- Status: accepted
- Date: 2026-09-15
- Task: 2.14

### Context
`scripts/perf-budget.ts` has guarded three numbers since task 0.12: the bytes `index.html` pulls
before anything renders, the app's own JavaScript across every route chunk, and the library packs a
route loads on its own. Phase 2 has added the Forge, chats with bots, the inbox, the policy editor,
the environment card and the grants UI; app-js has crept from 480 KB to 519 KB of a 520 KB budget,
and every remaining Phase 2 task adds a screen.

### Decision
Raise `appJsGzipKb` to 600 and leave `initialGzipKb` at 180 and `packsJsGzipKb` at 480.

What a person waits for before the app is usable is the entry chunk and its stylesheet; that is
what 180 KB guards, and it has not moved (179.5 KB) through all of Phase 2 because every screen's
strings and components sit behind its own chunk (ADR-0085, ADR-0072). App-js is the sum of all
those chunks: it says how much there is to download *eventually*, spread across the screens somebody
actually opens. Holding that sum flat while the product grows would mean either refusing screens or
gaming the split, and neither makes anything faster.

### Consequences
The budget that matters still fails a change that puts bytes in front of the first paint. The app-js
number goes on being measured and reported on every run, so a jump is visible; it is now a number
that can grow with the screen count rather than a wall Phase 2 was about to hit for the wrong
reason. If a single route ever needs its own ceiling, that is a per-chunk budget to add, not a
smaller total.

## ADR-0105: A connection is discovered at the moment of connecting, and lent only on its owner's behalf

- Status: accepted
- Date: 2026-09-15
- Task: 2.14

### Context
Spec §3.5 names four ways Perch can be a client of somebody else's OAuth server — an app registered
here, this instance's client metadata document (CIMD), dynamic client registration (RFC 7591), and
a pasted token — and says MCP OAuth is discovered "RFC 9728 → RFC 8414/OIDC metadata → PKCE". It
does not say when any of that happens, nor what happens when a connection that belongs to one person
is handed to a bot the whole workspace can talk to.

Both questions have an easy wrong answer. Discovery could be a field in the manifest: write
Supabase's authorization server into `connectors/supabase/manifest.yaml` and skip two round-trips.
And a grant could be a plain row: this bot may use this connection, the way a permission usually is.

### Decision

**Discovery happens when somebody clicks Connect, never in a manifest.** A manifest says only where
the MCP server is (`mcp_url`) — everything downstream of that is asked for, in order, at that
moment: the protected-resource document, then the authorization server's metadata, then who Perch
is as a client. The lane that answered is stored on the connection for the card to show, but it is
an observation, not configuration.

**The client lanes are tried strongest first**: an app somebody registered in this workspace, then
CIMD when the server advertises `client_id_metadata_document_supported`, then registration on the
spot, then nothing — which leaves the paste lane, which every provider always has.

**A grant carries an on-behalf-of flag, and the personal-to-shared case may only be taken that
way.** Granting a personal connection to a workspace-visible bot without the flag is a 403 with the
rule named; with it, the gateway refuses at use time whenever the person who set the bot running is
not the connection's owner. The check is at both ends deliberately: the grant so nobody is surprised
later, the use so a grant made before a bot became shared cannot be a back door.

### Consequences
Connecting costs two or three extra HTTP round-trips, and a provider that changes its authorization
server needs no release here — which is the trade this way round. A provider whose MCP server is
unreachable cannot be connected on that lane at all; the card says so and the paste lane is still
there.

`mcp_url` on a connection is an override in the same shape as `api_base`, so a self-hosted Supabase
or an enterprise Clerk is reached without a second connector. The e2e runs the whole round-trip —
discovery, RFC 7591 registration, PKCE, the code exchange — against a stand-in MCP server started by
`scripts/e2e-server.ts` (`apps/api/test/fixtures/mcp-server.ts`), so the protocol is exercised for
real on a machine with no internet, rather than mocked inside Perch.

The on-behalf-of rule makes "ask the shared bot to do it" stop being a way to borrow somebody's
login. It also means a shared bot cannot do anything on a personal connection while its owner is
asleep, which is the point: anything that has to run unattended is connected on the workspace's
behalf, on an API key or a local model (AGENTS.md §1.6).

### Spec deviations
None. `/connections` — where a provider's callback lands — is not in §7.1's route list because it is
a page, not an endpoint: the api redirects there, the browser resolves which workspace it belongs to
and carries the outcome to that workspace's Connections card.

## ADR-0106: A deploy's card is the deploy; the database panel is the MCP gateway

- Status: accepted; amended by ADR-0200 (a read calls only functions known to read; the server's own read-only mode is a second layer), ADR-0223 (the api follows a build, and not the panel) and ADR-0227 (who deploys, and what changes a card)
- Date: 2026-09-15
- Task: 2.15

### Context
Spec §5.5 asks for a Deploy button with "preview-URL cards" and for Supabase's "schema/table browser
in the panel, SQL with permission prompt for writes". §11's acceptance is "a Vercel deploy posts its
preview URL in a thread". Neither §6 nor §7.1 has anything for either: no `deployments` table, no
deploy route, no database route.

Two obvious designs were available and both are worse than what landed.

A `deployments` table with rows the IDE lists, and a card posted beside it. That is two records of
one thing, and they drift: the row says `ready` and the card in the thread still says `building`,
because the card was a notification rather than the thing itself.

A database panel on each vendor's REST API — Supabase's Management API, then Neon's, then
Planetscale's. That is a release per provider, and a second place where a credential is used.

### Decision

**The card is the deploy.** `POST .../projects/{p}/deploys` asks the provider to build and posts one
message carrying a `deploy_card` block: the provider, its deployment id, the target, the branch, the
state, and the URL once there is one. `POST .../deploys/refresh` asks the provider again and
rewrites that same block in place, with no edit history, because a build moving is not an edit
somebody made. The IDE panel polls while the build runs, so the thread fills itself in whether or
not anybody is watching the panel. Nothing is stored anywhere else, so nothing can disagree.

**The database panel is the MCP gateway with two tool names off the manifest.** A connector that has
a database carries a `db` block — `tables_tool`, `query_tool` and the argument names — and the panel
calls those through `/mcp` (task 1.17), which already attaches the connection's own token, filters
by allow-list, and audits every call. Adding a second database provider is a YAML file.

**Read-only is Perch's rule, checked here.** One statement, starting with a read, with no
data-modifying word anywhere in it — so a write cannot hide in a CTE or behind a comment. A refusal
is a 451 naming `db.read_only`, and the provider is never touched. Trusting a server's own read-only
mode would be trusting a promise somebody else made.

### Consequences
A deploy older than its channel's retention is gone with the message, which is the right trade for a
build URL: the deployment still exists at the provider, and the card links to its build page. There
is no "all deploys for this project" list; the channel is that list, searchable like everything else
in it.

Polling is the IDE's, not the server's: close the tab mid-build and the card stays at *Building*
until somebody presses **Check again** — a deploy webhook (spec §5.5's "build/runtime logs → thread")
is what fixes that, and it is Phase 3's.

The blunt read-only test refuses some legitimate SELECTs. It is easy to loosen later and impossible
to un-drop a table, so it starts strict and says why.

### Spec deviations
Three, all additive.

- **`deploy_card`** joins the §6 message-block union. The interactive blocks of §5.2 are unchanged;
  this is a card the app draws, like `diff_card` and `session_card` before it.
- **`deploy.started`** joins the §7.7 bus catalog, the way `session.turn` and `session.status` did
  (ADR-0074). It carries the project, the provider, the deployment, and the message its card is in.
- **Five routes** beyond §7.1: `POST .../projects/{p}/deploys`, `POST .../projects/{p}/deploys/refresh`,
  `GET .../connections/{id}/db/tables`, `POST .../connections/{id}/db/query`, and
  `PATCH .../projects/{p}`. §7.1 lists no route for either feature while §5.5 asks for both; these
  are the smallest surface that does what §5.5 says. The PATCH is the one that is not about a
  provider: a project's repository could only be set by cloning, so a project created empty and
  pushed somewhere later could never deploy. It takes a name, a default branch, and a repository URL
  — the plain fields §6 already gives `projects` — and the Deploy panel asks for the URL rather than
  refusing.

No table was added, so there is no migration and §6 is untouched.

## ADR-0107: The source tag is scanned, not parsed, and the plugins depend on nothing

- Status: accepted
- Date: 2026-09-15
- Task: 2.16

### Context
Spec §5.6 asks for "@perch/inspector dev plugin (Vite, Next, Nuxt, Astro, Webpack/Rspack, SvelteKit,
Solid; wraps the code-inspector-plugin approach) tagging `data-perch-src="src/components/Button.tsx:42:7"`".

The obvious way to do that is to parse each file — Babel or SWC — walk the JSX, and add an
attribute. It is also the way that puts a second JavaScript toolchain into every project that wants
the inspector, with its own version to keep in step with the project's own.

### Decision
`tagSource` is a scanner. It walks the file once, tracking strings, template literals and comments,
and when it finds a `<` that opens a tag it recognises — a component, a dotted name, or a known HTML
element — it inserts one attribute after the tag name. Anything it is not sure about is left exactly
as it was.

The plugins are plain objects with the hooks each tool calls. `@perch/inspector` imports nothing but
`node:path`, so adding it to a project adds a transform and not a toolchain.

### Consequences
Some elements are missed: a component behind a computed name, JSX inside an unusual macro. A missed
tag costs the inspector one source link and the agent one search; a tag written into a string would
cost a build. The failure mode is the right way round, and the unit tests pin it there.

`a < b` is not mistaken for an element because a lowercase name has to be a real HTML tag, and a
capitalised one has to be followed by something that closes like a tag. Everything the scanner
refuses to touch is still inspectable — the client falls back to describing the element by its place
in the DOM, which is what §5.6's "fallbacks" are.

If a project ever needs perfect coverage, a parser-backed plugin can be added beside this one
without changing anything downstream: the attribute is the contract.

## ADR-0108: A screenshot is the runner's own browser, asked directly

- Status: accepted
- Date: 2026-09-15
- Task: 2.16

### Context
Spec §5.6 asks for "Screenshot via headless Chromium in the runner → attach to prompt or post to
thread", and §5.6 later attaches `@playwright/mcp` to sessions for the agent's own eyes. §7.6 has no
method for either.

### Decision
`preview.screenshot` is added to the §7.6 protocol — additive, like `project.setup` (ADR-0069) and
`git.apply` (ADR-0079) — and the runner answers it by running the headless browser it already has:
`--headless --screenshot`, a window size, and a URL. No library, no driver, no second dependency.

What comes back is a PNG in base64, which the api stores as an ordinary file. From there it is
either a context chip on the next turn or a message in a channel, which is the difference between
"look at this" and "everyone should see this".

Which browser is an environment question: `PERCH_CHROMIUM`, then the one Playwright installed, then
the usual system paths. A runner with none says so in a sentence that names the fix.

### Consequences
A screenshot is a page as a browser renders it with no scripting of its own — no clicking, no
waiting for a selector. That is all §5.6 asks of this one; the scripted kind arrives with
`@playwright/mcp` in Phase 3, and it will want the driver, not this.

The runner image installs a browser for that Phase 3 work anyway, so this costs nothing there. A
local runner on a laptop almost certainly has Chrome or Chromium; when it does not, the button says
what to install rather than pretending.

### Spec deviations
`preview.screenshot` (§7.6), and `POST /api/workspaces/{ws}/projects/{p}/screenshot` (§7.1 lists no
route for a feature §5.6 asks for). Both are the smallest surface that does what §5.6 says.

## ADR-0109: A closing database drains what it started and refuses what comes after

- Status: accepted
- Date: 2026-09-15
- Task: the shutdown race (the follow-up ADR-0096's "note on shutdown" left open)

### Context
`Booted.close()` could not be given one more `await`. Adding `await Promise.resolve()` anywhere in
it — before the first line, before the last — made `apps/api/test/preview-tunnel.test.ts` pin a core
and grow to about 4 GB instead of finishing. Nothing in the function looked like a loop.

What the extra tick changed is what had *started* by the time `db.close()` ran. Perch's real
shutdowns already yield: `apps/api/src/index.ts` and `apps/cli/src/laptop.ts` both await the queue
worker before closing, and `RunningServer.stop()` force-closes every socket first. A socket closing
is not quiet — the runner channel's `onClose` marks that runner offline, and it does so
fire-and-forget, because a WebSocket callback cannot be awaited by whoever closed the socket. One
extra tick was enough for that write to be in flight when PGlite was told to close.

And PGlite closing with a query in flight does not fail — it spins. Inside its own
`execProtocolRawSync` is a `for (;;)` that runs `_PostgresMainLoopOnce()` until the input buffer is
consumed, with the error from each iteration swallowed. When the connection is already tearing down
that condition is never met, so the loop runs for ever, allocating as it goes. That is the core at
100% and the 4 GB.

### Decision
Two changes, at two levels, because the cause has two halves.

**The database handle is made ordering-insensitive.** `createDb`'s PGlite handle counts the queries
it has started. `close()` waits for those to finish (up to `PGLITE_DRAIN_MS`, five seconds), then
refuses anything that arrives afterwards with "the database is closing; this query was not run",
then closes. A stray write during teardown is now a rejected promise with a sentence in it, rather
than a wedged process. This is the half that matters, because Perch cannot promise that nothing
anywhere ever starts a write while shutting down: a socket closing, a subscriber finishing, a
`.catch()` on a background job are all ordinary.

**The runner channel stops losing the write.** `close()` now tears each session down itself, awaited,
rather than closing the socket and hoping its `onClose` runs in time; and it drains any teardown a
socket already started on its own. So a shutdown leaves runners `offline` in the database, which is
what somebody sees after a restart.

With those, `close()` gained the `await bots.settled()` that task 2.6 wanted and could not have: a
bot's in-flight run finishes instead of being abandoned with its `bot_runs` row stuck on `running`.

### Consequences
`apps/api/test/shutdown.test.ts` holds the property rather than the ordering: an app closes after
its sockets were killed and a tick passed; it closes with a query in flight and that query still
gets its answer; a query issued after closing is refused; and a shutdown really does mark its
runners offline. The extra tick is in those tests on purpose — it is the thing that used to break.

A close now takes as long as the work it is waiting for, which for Perch is milliseconds. The
five-second cap means a genuinely wedged query delays a shutdown by five seconds and no more; after
that the close proceeds, which can still meet PGlite's spin — a cap is a bound on waiting, not a fix
for a query that never ends.

Postgres is untouched: `postgres.js` closes its pool with its own timeout and has never had this
problem. The guard is PGlite's because the bug is.

## ADR-0110: An index nobody has to pay for, and context that rides beside the turn

- Status: accepted; amended by ADR-0206 (embedding is in the ledger and stops with a budget) and
  ADR-0212 (a pass that could not read something keeps what the index had of it)
- Date: 2026-09-15
- Task: 2.17

### Context
Spec §5.7 asks for a "codebase index (symbols + embeddings in pgvector) behind @codebase; semantic
search across code, chat, docs; generated repo docs and an AGENTS.md draft", and §11's acceptance is
"an @codebase question cites the right file". §6 fixes the table — `repo_index: project_id,
commit_sha, path, chunk_no int, kind check in (symbol, chunk, doc), symbol?, content, embedding
vector(1024), text_search tsvector generated, unique(project_id, path, chunk_no, commit_sha),
hnsw(embedding), gin(text_search)` — and it is implemented exactly, plus `start_line` and `end_line`
so a hit can cite `path:line` rather than a file, which is what "cites the right file" is worth
having. §7.1 has no route for any of this, so the endpoints, the job, and the shape of the context
were this task's to choose.

Three choices needed making, and each had an obvious answer that is wrong.

**Embeddings could have been required.** pgvector is already there for `bot_memories`, so the
straight reading of "symbols + embeddings" is that a project is indexed once a workspace has an
embedding model and not before. But Perch is self-hosted and open source: an instance with no
provider key and no Ollama is the normal first hour, not an edge case. An index that refuses to
exist until somebody has paid for a model would make `@codebase` a feature of installs with
credentials, which is the opposite of what this project is.

**The context could have been written into the turn.** `withCodebaseContext` did exactly that at
first: rewrite `body.text` in the route, and everything downstream carries it. It works, and it puts
twelve thousand characters of somebody else's code into the transcript under the person's name.

**The index could have been a fresh read of the repository each time.** Simpler — no table, no
staleness. Also ten seconds a question on a real repository, and no vectors at all.

### Decision
**The embedding is optional and named, not assumed.** `repo_index.embedding` is
`vector(1024)` and nullable. Every chunk gets a row and a generated tsvector; a chunk gets a vector
only when the workspace has a model profile whose `default_for` is the new `"embedding"` — a third
value beside `chat` and `code`. A search asks the words always and the meaning only when there are
vectors, and merges the two lists with reciprocal rank fusion (k=60), which needs no shared scale
between "how well the words matched" and "how near the vectors are". A provider that refuses does
not fail the pass: the rows go in without vectors and `embedding_skipped` says why. So a Perch with
no brains still has a codebase index, and `@codebase` still cites the right file — which is the
acceptance, met without a credential.

1024 is the spec's number, not a choice — but living with it is. Providers return whatever width
their model has, so `fit()` in `packages/gateway/src/embeddings.ts` folds a longer vector and pads a
shorter one, then L2-normalises, and `dimensions: 1024` is asked for in the request as well for the
providers that honour it. Folding loses information; being unable to use a provider's model at all,
or having to migrate a column to change models, loses more.

**The context rides beside the turn, not inside it.** `codebaseContextFor` returns the block;
`SessionService.sendTurn` takes it as `options.context`, records the turn as the person typed it,
and prepends the context only on the way to the engine. The transcript is what a person said; the
model gets what it needs. Nothing about `UserTurn` or the §7.6 runner protocol changes — the engine
seam never learns that `@codebase` exists.

**The index is rows, rebuilt on a job.** `POST .../projects/{p}/index` queues a pass on the new
`repo-index` queue and `project.updated` says when it landed; `wait: true` runs it inline for
scripts and for the panel's Index now. A pass writes every chunk for the current commit before
dropping the other commits' rows, so a search during a reindex finds the old answer rather than
none. Chunking is `@perch/repo`: a symbol chunk per declaration found by the shape its language
declares things in, a 60-line window with 10 lines of overlap for everything else, and Markdown cut
at its headings — no parser, the same trade ADR-0107 makes for the inspector's source tag.

### Consequences
A workspace names its embedding brain the same way it names its chat and code brains, so
`PROFILE_DEFAULTS` is now `["chat", "code", "embedding"]` and the make-default route takes all
three. That is a widened check constraint, in migration `0021_repo_index.sql` along with the table.

The code lane joins the existing search box rather than getting a page: `GET .../search?type=code`
searches every project of the workspace the caller can see, and the page links each hit to
`/$workspace/code/$project?file=…&line=…`, which is a deep link the editor route now honours for
anything that wants to point at a place in a file. That lane is the words only — a box that fires as
you type should not call an embedding provider on every pause, and it spans projects that need not
share an embedding model. The meaning is asked of one project at a time: the panel, or `@codebase`.

A 3,000-file cap and a 400 KB per-file cap bound a pass. A repository past the cap indexes its
shallowest files first — breadth-first — because those are what an answer is most often about. A
`node_modules`, a lockfile, and a build directory are never read at all.

`@codebase` is only ever as fresh as the last pass. Perch does not watch the filesystem for this: a
watcher on a runner is a different feature with a different cost, and an index a person presses is
one they can reason about. The panel says how many files and when, which is what makes a stale
answer diagnosable rather than mysterious.

## ADR-0111: A project decides its own buttons, and how hard its agent thinks

- Status: accepted; amended by ADR-0216 (the file is read when it changes, and what widens it waits for a person)
- Date: 2026-09-16
- Task: 2.18

### Context
Spec §5.1 asks the session pane for "quick actions from .perch/project.json run commands plus custom
actions, background policy per project: what runs unattended, what waits, auto-settle"; §4 asks the
composer in session mode for a "reasoning level". §11's acceptance is "a custom action runs from the
session pane and from ⌘K". §6's `coding_sessions` has no column for a reasoning level, §7.6 has no
field for one, and `projectConfigSchema` had `run` and a `background` block that nothing read.

Three questions, and the obvious answer is wrong in each.

**Reasoning could have been a string Perch invents and prepends.** "Think harder about this." It
would work on every engine and mean nothing on any of them: a sentence in a prompt is not a setting,
and it would sit in the transcript as if a person wrote it.

**Unattended tools could have been a Perch-side allow-list.** A workspace setting, an admin screen.
But which tools are safe to run without asking is a property of the repository — its test command is
harmless, its deploy script is not — and the repository already has a file that says such things.

**Auto-settle could have been a timer.** End a session that has been idle for N minutes. That is a
different feature (an idle reaper, which the runner already has for its own sessions) and it answers
a different question: "has this been abandoned" rather than "is this finished".

### Decision
**The reasoning level is a session column and an ACP session config option.** `coding_sessions`
gains `reasoning` (`auto`, `low`, `medium`, `high`; `auto` is where a session starts and means "the
agent's own choice"), settable at creation, on `PATCH /api/sessions/{s}`, and per turn. It travels
to the runner as an optional `reasoning` on §7.6 `session.send`.

What the ACP adapter does with it is the part worth writing down. ACP 1.4 gives a session config
option the category `thought_level` — the protocol has a place for exactly this — so the adapter
looks for that option, then for one whose id or name says reason/effort/think, and sets it with
`session/set_config_option`. The value is matched to the agent's own vocabulary by name
(`low` also means `minimal`, `fast`, `off`) and, failing that, by position: first is least, last is
most. Refusing to map a level whose name Perch does not recognise would make the control do nothing
on most agents. An agent that advertises no such option ignores the level entirely, and the docs say
so rather than pretending otherwise.

**The background policy is the project's file, and it is two separate things.**
`background.unattended` is a list of tool names — literal, or one trailing `*` — that may run with
nobody watching: the api answers that permission `allow` itself and writes a `tool_result` into the
transcript saying the project allowed it, rather than leaving a record that looks like somebody
pressed a button. `background.autoSettle` ends a session once a round finishes with nothing waiting
on a person, so a background run does not hold a runner open for a conversation nobody is having.
Neither weakens the policy engine (task 2.11): what the tool then does is still governed by
`.perch/policy.yaml`, and a denied command is still denied.

**Actions are the run commands plus the project's own, merged.** Every key of `run` is already an
action — a project that declares `test` has said what pressing Test should do — and
`config.actions` adds named ones that can take a run key over by using its id. An action is either a
`prompt` (a turn in the session, in the action's own mode and level) or a `run` (typed into the
project's terminal, where its output belongs), never both, because a button a person presses has to
have one obvious outcome. They appear as a row in the session pane and as commands in ⌘K; from ⌘K
with no session open, the action waits in a small store while the route opens one.

**`.perch/project.json` can be re-read without re-cloning.** The file is the project's own document
and changes with a pull or an edit; before this, the only way Perch noticed was `project.setup`,
which deletes and re-creates the checkout. §7.6 gains `project.config`, which re-reads the two
checked-in files where the project already is, behind `POST .../projects/{p}/config/reload`.

### Consequences
Migration `0022_session_reasoning.sql` adds the column and its check constraint.
`REASONING_LEVELS` lives in `@perch/events` beside `sessionModeSchema` and in `@perch/db` beside the
session modes, because both the wire and the column need it.

`project.config` is additive to §7.6 and registered in `packages/events/test/events.test.ts`
alongside the other additions. `session.send` gains an optional field rather than a new method,
which older runners ignore.

The shell gains `setCommands` so a screen can contribute to ⌘K and take its commands away when it
leaves. Today only Code mode uses it; Home and Inbox are the obvious next callers.

`projectActions` is derived, never stored: there is one source of truth for what a project can do,
and it is the file in the repository. A project whose `project.json` is malformed keeps its old
config and says why in `config_error`, exactly as it did at setup.

## ADR-0112: A bot outside Perch is a token, its installs, and a socket that tells it things

- Status: accepted; amended by ADR-0198 (scopes on the socket, the `system` actor) and ADR-0199 (a bot token ends when whoever made it leaves)
- Date: 2026-09-16
- Task: 2.19

### Context
Spec §7.3 gives the Bot API a Slack-shaped surface, seven scopes, "Rate limit 60 req/min per bot
with Retry-After on 429", and "Events via wss:///api/bot/socket or HMAC-signed webhook". It does not
say where a bot's token comes from, what a bot may see, or how a socket decides what to send. §6 has
no table for a bot's credentials, and §11's acceptance is "an external script posts a message and
receives an app_mention".

### Decision
**A bot token is a row, minted per bot, and shown once.** `bot_tokens` (migration
`0023_bot_tokens.sql`) stores the sha-256 hash, a hint, its scopes, who made it, when it was last
used, and when it was revoked — the same shape `api_tokens` already has, for the same reason. The
value starts `pbot_`, which is what tells a bot's bearer apart from a person's at the door. Minting
and revoking live on the bot's card in the Forge and under `.../bots/{bot}/tokens`, authorized with
`bots.write`: giving a program the right to act as a bot is an admin decision, not a bot's.
*Revised by the code audit:* `bots.write` is every member's, so that sentence was not what the
code did — any member could mint a token that acts as an admin's workspace-visible bot, with the
connections granted to it. Tokens are now the owner's to mint, list and revoke, or an admin's for
anybody else's bot (`mine`, the same rule as changing or deleting the bot).
**No Bot API call names a workspace.** A token names one bot, a bot belongs to one workspace, so the
routes are `/api/bot/chat.postMessage` rather than `/api/workspaces/{ws}/…`. A bot that had to say
which workspace it was in could try to say the wrong one.

**A bot's subscription is its installs.** There is no subscribe operation on the socket and no
channel parameter that widens anything: `conversations.list` is the channels the bot was put in, and
every other call is checked against them. A second way to choose what a bot hears would be a second
permission system, disagreeing with the first about a private channel.

**A scope that was not minted is refused, not narrowed.** A call answers 403 naming the scope it
wanted, so a bot fails loudly at the line that needs more rather than quietly doing less.

**The window is per bot, not per token**, as §7.3 says: minting a second token must not buy a second
minute. It is a fixed window rather than a sliding one, so a rate-limited bot can reason about when
it will not be.

**`Retry-After` is a header, set by the error handler.** Any `rate_limited` PerchError whose details
carry `retry_after` now renders with the header, so the MCP gateway's limits and the Bot API's agree
without either knowing about the other.

**The SDK publishes as `perch-bot-sdk`, unscoped**, staged by `scripts/build-bot-sdk.ts` and pushed
by `release.yml` when `NPM_TOKEN` exists — the same shape, and the same skip, as `perch-dev`. A
scope needs an npm org and nothing about writing a bot should wait on one.

### Consequences
Two of §7.3's endpoints are not here. `work.create` needs work items, which arrive in Phase 3 (§10);
the `work:write` scope exists and is refused until then. The HMAC-signed webhook alternative to
socket mode is not built: the socket is the acceptance path, and a webhook adds a delivery-retry
story that belongs with outbound webhooks rather than with the Bot API. Both are spec deviations,
recorded here.

`files.upload` stores through the same `storeUpload` a person's upload does, so a bot's file obeys
ADR-0094 unchanged: until the bot says it in a channel, the file is the uploader's alone.

Socket mode takes its token as a query parameter, because a browser's `WebSocket` cannot set a
header and an external bot may be running in one. The token is checked on open and the socket is
closed with 1008 if it is not one; it is never logged, and the `hello` frame carries the bot's
identity so a script does not have to ask.

`channel.joined` is emitted off the existing `bot.installed` bus event: being put in a channel is
the one thing a bot cannot learn by listening, because until it is installed it hears nothing from
there at all.

## ADR-0113: A register of long lists, because virtualization is a decision and not a number

- Status: accepted
- Date: 2026-09-16
- Task: 2.20

### Context
Spec §8 asks CI for a "perf audit" and §11's task 2.20 names three gates: the WS payload budget, the
bundle size budget, and a "list virtualization check". The first two were built in task 0.15 and are
numbers with budgets. The third is not: ground rule 7 says "every long list is virtualized", which
is a property of each screen, and nothing in a bundle or an envelope can measure it.

### Decision
**`LIST_SURFACES` in `scripts/perf-budget.ts` is the register.** Every list Perch renders from
server data has a line saying how it is kept short, and the audit checks the claim:

- `virtualized` — the file must render through `VirtualList` or its own `useVirtualizer`.
- `capped: n, in, proof` — the named file must still contain that string. Delete `SIDEBAR_ROWS = 30`
  or `limit: 100` and the audit says which cap went and where it was.
- `bounded: why` — a reasoned exemption, written down where a reviewer sees it. Three qualify: the
  editor's open tabs, the drawer's four tabs, a preview's ports and share links. Each grows with
  what one person did, not with the size of the workspace.

**And a net, which is the part that matters.** Any `.tsx` under `apps/web/src` or `packages/ui/src`
with its own scroll container and a `.map(` that is not in the register fails the audit. A new
screen cannot ship a long list without somebody writing down how it stays fast.

**One `VirtualList`, not five.** Perch had four virtualized lists and each had built its own
scroller. `packages/ui/src/components/virtual-list.tsx` is that scroller once: a labelled `<ul>`
whose rows carry `aria-setsize` and `aria-posinset`, so a screen reader is told how long the list
really is rather than how much of it is in the DOM.

**`VirtualList` is behind `@perch/ui/virtual-list`, not the barrel.** On the barrel it put
`@tanstack/react-virtual` in the entry chunk and the initial-paint budget went from 179.8 KB to
187.6 KB — over 180. It is off it for the reason ADR-0085 keeps i18n fragments off it, with a
library instead of strings: the virtualizer belongs to the screens that have long lists, not to the
first paint.

**Two lists that were not virtualized now are**: Home's every-channel list and the Git panel's
changed files. A workspace's channels have no ceiling and a refactor can touch thousands of files.

**The sidebar is capped rather than virtualized.** `Sidebar` is one scroll container for every
section, so a section cannot own a virtual window without nesting scrollers inside it, which is
worse to use than the problem. Channels, DMs and Bots show the first `SIDEBAR_ROWS` (30) by weight
and a last row saying how many more there are; on Channels that row links to Home, where the whole
list is virtualized.

### Consequences
`bun run perf` gains a `long lists` line and the CI step is renamed to say so. `scripts/perf-budget.test.ts`
covers the gate itself: this repository passes, a surface that stops virtualizing is named, a cap
that disappears is named, and an unregistered scrolling list is named.

The register is a maintenance cost by design. Renaming a file or moving a cap breaks the audit,
which is the point: the alternative is a rule in a document that nothing enforces.

`PALETTE_SHOWN = 50` caps ⌘K's commands per group, which is new. Nothing reaches it today; the
palette takes commands from whatever screen is open (ADR-0111), so it is the one list whose length
is decided by code rather than by data.

## ADR-0114: Phase 2's exit criterion is one afternoon, not seven specs

- Status: accepted
- Date: 2026-09-16
- Task: 2.21

### Context
Spec §2's Phase 2 exit is seven clauses: a team of three uses it daily; @grok answers in #general; a
Vercel deploy posts its preview URL in a thread; clicking a button in Preview and typing "make this
primary" lands the right edit; a permission is approved from the phone inbox; a channel pinned to
local models refuses a cloud model; three bots complete a fan-out and a ping-pong pair trips the
breaker. Six of the seven already have a spec of their own. Task 2.21 asks for the criterion "as
Playwright specs" and an "axe sweep on Home, Code, Inbox".

### Decision
**`e2e/phase2.e2e.ts` is one test, not seven.** Task 1.22 did the same for Phase 1, for the same
reason: the clauses passing separately is what the feature specs already prove. What the exit
criterion asks is whether they hold *together*, in one workspace, with the state each one leaves
behind — and the first clause, "a team of three uses it daily", is not a feature at all. It is the
sentence the other six are in.

**Three browsers and a phone.** Ada sets the nest up and ships it, Grace joins by invitation and
asks a bot in the channel the policy pins, Linus points at the page in Preview, and Grace's
permission is approved from a phone context opened from her own storage state — the same account on
a 390 px viewport, which is what "the phone inbox" means. One Playwright project, `phase2`, at a
laptop's viewport, because the spec opens the phone itself; the phone is where the criterion says it
has to work, not where the whole afternoon happens.

**The axe sweep runs where the person is.** Home after the nest is set up, Code with the project
open, Inbox on the phone. Each sweep names the screen in its failure message, because a violation
that says only `color-contrast` in a 400-line spec is a worse bug report than one that says where.

**The bots' words are scripted in the stand-in provider, by handle.** `SCRIPTED` in
`scripts/e2e-server.ts` gives `desk` two specialists to tag, `crypto` and `gaming` their pieces, and
`ping`/`pong` each other. Anything not in that map still answers with what it was asked, which is
what the other specs rely on. The fan-out and the breaker were covered by `apps/api/test/chains.test.ts`
from the model's side; this is the first time they run in a browser.

### Consequences
`bun run e2e` gains one project and about twenty seconds. The `desktop` and `mobile` projects ignore
`phase2.e2e.ts` the way they already ignore `phase1.e2e.ts`, so the afternoon runs once rather than
at two viewports.

A spec this long fails in more places than a short one, and each failure is now a claim about the
whole phase rather than one feature. That is the point, and it is also the cost: when it goes red,
the feature spec beside it says which clause.

## ADR-0115: A list that only the socket updates is a list that can be wrong

- Status: accepted
- Date: 2026-09-16
- Task: 2.20 follow-up (a red `main`)

### Context
CI went red on `94da876` with one failure, twice over: `deploy.e2e.ts` at a phone's viewport waited
sixty seconds for a project to say "Ready" and it said "Setting up" the whole time. The runner RPC
has a timeout and a setup that fails writes `status: "error"`, so a project stuck on `setting_up`
for two minutes is not a setup that hung — it is a browser that never asked again.

Code's project list refetches when a `project.*` event arrives on the workspace topic and at no
other time. That is right until an event is missed: a reconnect, or a subscribe that lands after
the publish. Then the row says "Setting up" about a project that is ready, until somebody reloads.

### Decision
**The socket is the fast path, not the only path.** `projectsQuery` polls every two seconds while
any project is `pending` or `setting_up`, and stops the moment none is — the same shape the
previews query has used since task 1.18, and for the same reason: something comes up on its own and
a person is watching for it. The predicate lives in `apps/web/src/code/project-status.ts` with no
imports, so it can be tested without a DOM.

**And `deploy.e2e.ts` waits as long as its siblings.** Its project-status assertion was sixty
seconds where `inspector.e2e.ts` already allowed ninety for the same work; it is now a hundred and
twenty. The assertion is unchanged — what a loaded CI machine gets is patience, not a lower bar.

### Consequences
Every list in Perch that a WebSocket keeps fresh has this shape of bug available to it. This one was
found because a project's setup is the slowest thing a person watches; channels, sessions and the
inbox are refetched on the same socket and would show the same staleness for a shorter time. The
honest next step is not to poll them all, but to make a reconnect refetch what it subscribed to —
which is a change to `apps/web/src/lib/ws.ts` and a task of its own, not a fix on a red `main`.

## ADR-0116: A bot in a repository is the repository's, and `model:` names a profile

- Status: accepted; amended by ADR-0212 (a bot that is gone from the repository is switched off, not deleted)
- Date: 2026-09-16
- Task: 3.1

### Context
Spec §5.3 lists spec bots as one of the four ways to make a bot: "spec bots
`bots/<handle>/bot.yaml` + `SYSTEM.md` + `skills/` in the Agent Skills format, hot-reload on push",
with an example whose keys are `daily_usd`, `long_term`, and `model: xai/grok-4.3`. §6's `bots` row
stores a camel-cased `BotSpec` and has no column saying where a bot came from.

### Decision
**The repository is the source of truth, and a sync makes the workspace match it.** A new directory
becomes a bot, a changed one is rewritten, a directory that is gone takes its bot with it. Rows
carry `source_project_id` and `source_path` (migration 0024), and the sync only ever looks at rows
that name the project it is syncing — a bot made in the Forge is never touched by a `git pull`.

**`model:` in `bot.yaml` names a model profile, not a vendor's model id.** The spec's example says
`model: xai/grok-4.3`, which reads as a provider and a model. Perch has no way to run that: a
self-hosted instance reaches every model through a profile, which is where the credential, the
policy's per-channel allow-list and the budget live (ADR-0064). A raw vendor id in a file anybody can
commit would be a credential nobody granted. So the value is read as the profile's name, and the
file can still say `profile:` if it prefers. Recorded as a spec deviation.

**The file is written the spec's way; the column keeps §6's.** `daily_usd`, `long_term` and
`max_steps` are what a person writes; `dailyUsd`, `longTerm` and `maxSteps` are what is stored.
Triggers take any of three forms — a bare word (`dm`), a shorthand block (`{schedule: …}`,
`{keyword: …}`), or the long form the column stores — because the spec's own example uses two of
them in one list.

**One bad directory does not lose the rest.** A `bot.yaml` that stops parsing pauses that bot and
keeps the reason on its row; every other bot in the repository still syncs. A handle another bot
already holds is refused with a reason rather than taken, because a handle is a name people type and
two bots cannot share one.

**A push hot-reloads, and it cannot fail the push.** `git.push` syncs after the push succeeds and
swallows what the sync throws into the log, because a repository whose bots stopped parsing is still
a repository somebody is entitled to push. The Git panel's Reload bots button is the same sync,
asked for by hand, and it is where the errors are shown.

### Consequences
Syncing reads files on the runner, so it needs the project to be ready and its runner online — the
route answers 409 otherwise, like every other file call.

A synced bot's `schedule` triggers become cron jobs through the same `BotsService.reschedule` a Forge
bot uses, so a bot that arrives by `git pull` can wake up on a timer. Removing its directory
unschedules it before the row goes.

The idempotence check compares the spec and budget order-insensitively, because jsonb hands back its
own key order: a repository nobody touched must not look like one that changed.

## ADR-0117: A code bot has no permission a form bot does not

- Status: accepted
- Date: 2026-09-16
- Task: 3.2

### Context
Spec §5.3: "code bots `export default bot({ onMessage, onSchedule, onWebhook })` with
`@perch/bot-sdk` in a QuickJS sandbox". §9.3 fixed the ceiling at a 200 ms CPU budget, and spike
0.4.5 (ADR-0033) proved the shape: the sync release build, an interrupt handler, a memory limit, and
host tools as QuickJS promises settled from the host.

### Decision
**`perch` inside the sandbox is the bot's own tool allow-list, nothing more.** A code bot calls
`perch.chat_post(…)`, `perch.http_fetch(…)` and the rest through the same registry a native bot's
model calls, narrowed the same way by its spec and its install. A tool the bot was not granted is
not a property on `perch`, so the refusal is a `TypeError` in the bot's own code rather than a
permission check somewhere else. There is no second surface to keep in step.

**`@perch/bot-sdk` is not what runs inside.** The published SDK is HTTP and a WebSocket, which a
sandbox with no host cannot do; what a code bot is written against is the same *shape* — named
methods, awaited — backed by the host. The spec's sentence is read as "the bot-sdk's shape", and
that is a deviation worth naming.

**Two ceilings, because one is not enough.** The interrupt handler only fires while JavaScript is
running, so a bot waiting on a tool is invisible to it: `cpuMs` (200) bounds one slice and is reset
each time a tool answers — so a bot that awaits twice is not punished for the wait — while `wallMs`
(15 s) bounds the whole run from outside. `toolCalls` (32) bounds a loop made of allowed calls,
which neither of the others would catch.

**`export default` is rewritten, `import` is refused.** QuickJS has no module system. The one-line
rewrite turns the spec's `export default bot({…})` into an assignment; an `import` throws before
anything runs, because silently ignoring it would fail later in a way nobody can read.

**A failed run is a row, not an exception.** A bot that loops, throws, or runs out of memory comes
back with `error` set, the reason is posted where it was asked, and `bot_runs` records it. Nothing a
bot's file does can fail the request that triggered it.

### Consequences
`bots.code` (migration 0025) holds the JavaScript, synced from `bots/<handle>/bot.js` by task 3.1's
sync, so a code bot arrives, changes and leaves with its directory like a spec bot does.

A code bot spends nothing: `bot_runs` records zero cost, because no model was asked. Budgets still
apply to the runs-per-hour ceiling, which is the one that matters for something this cheap to start.

The QuickJS runtime is created per run and disposed after it. That is a few milliseconds of setup
per event, which is far below what a model call costs and buys a bot that cannot keep anything
between runs except what it `remember`s through a tool.

## ADR-0118: A grant is checked where the tool is called, and the audit says who called it

- Status: accepted
- Date: 2026-09-16
- Task: 3.3

### Context
Spec §3.5: "workspace connections are admin-created with explicit grants (bots, channels, tools)".
Task 2.14 built `connection_grants`, the grants UI, and `ConnectionsService.mayUse` — and nothing
called it. The Bot API's `tools.call` (task 2.19) refused a personal connection and then handed the
gateway `allowList: null`, so any bot token with `tools:call` could call any tool on any workspace
connection. The gateway's audit line, meanwhile, wrote `callerType: "user"` whoever was calling.

### Decision
**`mayUse` is called where the tool is.** A bot's `tools.call` fails with 403 and a reason when the
connection was not granted to it, and the grant's `allowed_tools` becomes the gateway's allow-list,
so a tool outside the grant is refused by name before the upstream is contacted. Refusals are
audited, because a denied call is a thing that happened.

**`callerType` is who actually called.** It comes from the actor on the event rather than a literal.
A bot's tool call audited as a person's is a lie in the one record meant to settle arguments.

**`mayUse` takes an invoker that may be nobody.** An external bot with a token of its own is a
program, not somebody's turn, so it passes `invokedBy: null` and an `obo` grant refuses it. In
practice a workspace connection already refuses `obo` when the grant is made, and a personal
connection is refused before this; the null case is the belt to that pair of braces, and it is what
makes the rule true at the call rather than only at the form.

### Consequences
A bot that could call a workspace connection's tools before this can no longer do so until somebody
grants it — which is the rule §3.5 states and a change in behaviour worth saying out loud. The grants
UI from task 2.14 is where that is done.

`interaction.received` needed nothing: task 2.5 emits it on the bot-events seam addressed to the
message's bot author, and task 2.19's socket forwards it. What was missing was a test that a button
press crosses all of it — the person's press, the socket, and `chat.update` rewriting the message in
place rather than saying it twice.

## ADR-0119: A provider's signature scheme is a line in its manifest

- Status: accepted; amended by ADR-0198 (a card names nobody) and ADR-0221 (who makes the secret, and what is read out of the body)
- Date: 2026-09-16
- Task: 3.4

### Context
Spec §3.5: "inbound webhooks at /hooks/:provider/:id with signature verification → channel cards",
and a manifest field `webhook_signature` that says only `hmac_sha256` or `none`. That is not enough
to check one: GitHub sends `X-Hub-Signature-256: sha256=<hex>` over the body, Vercel sends a bare hex
digest in its own header, and Clerk uses Svix — `v1,<base64>` over `<id>.<timestamp>.<body>`, valid
for five minutes. Three providers, three schemes, one field.

### Decision
**The manifest says where the signature is and what was signed.** A `webhook:` block gives the
header, the prefix, the encoding, a `signed` template (`{body}`, `{id}`, `{timestamp}`), the headers
carrying the delivery's id and event name, and a tolerance. The three schemes above are three blocks
of YAML, and a fourth provider is a fourth file — which is the rule the connectors have followed
since task 1.16.

**Verification is pure.** `verifyDelivery` takes headers, a body and a secret and returns a verdict;
it reads nothing and writes nothing. That is what lets it be tested against real signatures, and it
is why the route hands it the body exactly as it arrived rather than anything re-serialized.

**The same delivery twice is one card.** `webhook_deliveries` has a unique index on
`(webhook_id, delivery_id)` and the insert decides: a second delivery is a `200` saying `duplicate`,
not a second card. A provider that sends no id is deduplicated on a hash of its body instead — which
is weaker, and is the best that can be done for a provider that will not identify itself.

**Every refusal answers the same way.** A wrong id, a wrong provider on a right id, and a paused
endpoint are all `404`; a bad signature is `403`. Nothing says which part was wrong in a way that
helps somebody guessing.

**A delivery is a card, not a message from anybody.** The card is posted as `system`, because a
webhook is not a person and not a bot. Perch reads a handful of fields it knows — a push's ref,
commits, pusher and compare link — and titles the card from them; anything else is titled with the
provider's own event name, which is still worth a card.

### Consequences
`/hooks/:provider/:id` is the only unauthenticated write in Perch. It reads the raw body, caps it at
a megabyte, and does nothing at all before the signature checks out.

`webhook` joins the trigger kinds a bot can fire on, with `match:` narrowing to a provider or to
`provider:event`. The bot answers in the card's thread, so its reply sits under what happened.

`webhook_card` is a new message block. It renders in the transcript beside `deploy_card`, and every
string in it is the provider's — clipped, never executed, and wrapped as untrusted before any model
sees it, like every other tool output.

## ADR-0120: A cron expression means an hour somewhere

- Status: accepted
- Date: 2026-09-16
- Task: 3.5

### Context
Task 2.6 put a bot's `schedule` triggers on the Postgres queue, which read every expression in UTC.
Spec §5.3's own example is `schedule "0 9 * * 1-5"` with the prompt "Post today's gaming + crypto
headlines" — a morning digest, which is nine o'clock *somewhere*, and in UTC it drifts an hour twice
a year for most of the world. §11's task 3.5 asks for a per-bot timezone, a catch-up policy, and a
run ledger.

### Decision
**The zone lives on the bot and travels with the job.** `spec.timezone` is an IANA name; `jobs`
gains a `timezone` column (migration 0027) so a scheduled row carries the zone it was written in and
`complete()` computes the next run in it. Every schedule made before this one meant UTC, and a null
column still means UTC, so nothing moves under anybody.

**A typo is refused where it was written.** `botSpecSchema` checks the name with `Intl`, so a bot
with `Mars/Olympus_Mons` is a 422 when it is saved rather than a 500 the first time it is scheduled.
`nextCronRun` falls back to UTC rather than throwing, because a job already in the table must still
fire.

**Catching up is the default, and the bot may say otherwise.** Perch is not always up at nine. A
missed firing runs late for up to `catchUpGraceMinutes` (an hour); `catchUp: false` skips it instead,
which is what a greeting wants — arriving at noon saying good morning is worse than not arriving.
The policy is read in the bots service from the job's own `runAt`, not in the queue, because it is a
question about what the bot is for and the queue has no opinion about that.

**The ledger is `bot_runs`, read back per cron.** A scheduled run already records its trigger and
its `triggerRef` (the expression), so "when did it last fire" is a query rather than a new table.
`GET .../bots/{bot}/schedules` joins that to the queue's own rows for `next_run_at`.

### Consequences
A minute either side of the due time is not "late": clocks and pollers are not that precise, and a
worker that claims a job forty seconds after it was due should run it whatever the policy says.

The schedules endpoint indexes by position among the *scheduled* triggers, which is the same index
`reschedule` uses for its `bot:<id>:<n>` keys. Reordering a bot's triggers reshuffles those keys,
which is already true and is why `reschedule` unschedules every key beyond the current count.

## ADR-0121: A bot's MCP tools are its grant, not its spec

- Status: accepted
- Date: 2026-09-16
- Task: 3.6

### Context
Spec §5.3 ends the native tool list with "MCP attach (any MCP server)", and §3.5 says a tool marked
`requires_permission` "returns pending + inbox item, completes on approval". A bot's spec is a
document its author writes; a connection is a credential an admin added. If the spec decided what a
bot could reach, writing `mcp: [{connection: github}]` into a YAML file would be enough to spend
somebody else's token.

### Decision
**The spec asks, the grant answers.** `spec.mcp` is a list of connections a bot would like, and it
is only ever narrowing: `narrowTools(grant, asked)` intersects the two, so a spec can ask for fewer
tools than it was granted and never for more. A connection with no grant for that bot contributes
nothing and says so in the log rather than failing the turn — a hopeful spec should be quiet, not
broken.

**The tools are built where the model runtime lives.** `packages/bots/src/mcp.ts` turns a list of
`AttachedServer` — a provider name, its tools, and two closures — into a `ToolSet`. The api closes
those over the gateway; nothing in `packages/bots` can see a connection, a vault or a token, which
is what keeps AGENTS.md §1.6 true by construction rather than by review. `apps/api` gained no
dependency on `ai` for this: the `ToolSet` type is re-exported from `@perch/bots`.

**A tool from an upstream is namespaced and wrapped.** `mcp__<provider>__<tool>`, so an upstream
cannot publish a tool called `remember` and shadow a native one, and every answer comes back through
`untrusted()` — an MCP server is somebody else's words, the same as a fetched page.

**A permission is a row, not a held-open turn.** The bot's turn does not wait for a person: the call
is written to `bot_tool_calls` as `pending`, the model is told it asked and should stop, and the
question is put twice over — an `approve_deny` card in the thread, and an inbox item. Approving
moves the row out of `pending` in one statement (so two people pressing Approve run the call once),
re-checks the grant (it may have been revoked while it waited), runs it through the gateway, and
posts the result in the thread. The alternative — blocking the turn on a human — holds a model
connection open for as long as somebody takes to look at their phone.

**Two events the spec's §7.7 list does not name.** `bot.permission_requested` and
`bot.permission_answered` exist because the inbox subscribes to the bus and never to a feature
(§9.1). Without them the bots service would have to write inbox rows itself, which is the coupling
that rule exists to prevent. This is the deviation from §7.7 this task carries.

**Runner-local stdio is a different job.** §11's line for this task names three sources: a
connection's server, a pasted URL, and a runner-local stdio one. The first two are the same code
path — a connection whose `mcp_url` points wherever an admin pasted — and ship here. The third is a
runner protocol method (`mcp.spawn`, §7.6, shaped but not implemented) plus a JSON-RPC transport
over a runner stream socket, with no credential and no grant in it at all. It is task 3.24.

### Consequences
A bot's permission card is posted by the bot, so it arrives in the thread under what was asked and
answers through the interaction seam every other block uses (task 2.5). It carries the bot's *name*
rather than its handle, because a card that says `@scout` would mention the bot that posted it.

`requires_permission` is per grant, not per manifest: the same tool can need a person for a bot in
a shared channel and not for a session its owner is watching. A manifest-level default would be a
better answer for the common case, and can be added later without moving this.

## ADR-0122: An agent bot's session belongs to the thread it came from

- Status: accepted; amended by ADR-0196 (whom the session runs as, on which brain, who answers it, what ends it) and ADR-0200 (which connection it is pushed with)
- Date: 2026-09-16
- Task: 3.7

### Context
Spec §5.3 says an agent bot is `engine: opencode|acp` plus `projects: [...]`, and that `@dawn add a
dark-mode toggle` "opens a session on that project, posts a session_card in the thread, asks
permissions in-thread, and finishes with a diff_card, Open in IDE, and a PR link". §10's Phase 3
exit criterion is the same sentence, shorter: from chat, a diff card and a PR.

Two things had to be decided: where the coupling between a chat and a session lives, and how far a
finished session gets on its own.

### Decision
**The session carries the chat, and the chat subscribes.** `coding_sessions` gains `channel_id` and
`bot_id` (migration 0029). Nothing pushes updates into the thread; a subscriber watches
`session.permission_requested`, `session.done` and `session.error` and posts into the thread of any
session that has those two columns set (§9.1). The session service gained three optional fields and
no knowledge of chat at all.

**`AgentBotsService` is its own service, on both seams.** The bots service holds an `AgentSessions`
interface with one method and is handed an implementation at boot. It does not import the session
service, and the session service does not import it — which is also why `bots` and `sessions` could
be built in either order once the seam existed.

**A bot's turn is over once the session is open.** `runAgent` finishes the `bot_runs` row as soon
as the card is posted rather than waiting for the engine. A bot run is a model turn's ledger, and an
agent bot's turn costs nothing: the session keeps its own. Holding the run open for an hour would
also hold a chain hop open, and the chain breaker would eventually trip on work that was going fine.

**An engine's permission is the same `approve_deny` block as everything else.** The block id encodes
`session.permission:<sessionId>:<permissionId>`, the answer arrives on the interaction seam (task
2.5), and it is passed straight to `respondPermission`. No new transport, and the session pane's own
prompt still works — whoever gets there first answers it.

**Finishing ships.** `services/ship.ts` does branch → secret scan → commit → push → pull request in
one call and stops at the first step it cannot take, saying which. It is a service rather than four
route handlers because an agent has nobody to press the four buttons; the Git panel's endpoints stay
as they are, and `wholeChange` — the secret scanner's reader — moved out of `routes/git.ts` into it,
so the gate is one implementation rather than two. `pullRequest: false` on a bot opts out.

**The push connection is named, then guessed, then not.** `spec.connection` wins. Otherwise a
connection whose provider matches the repository's host, workspace-owned before personal. Otherwise
the workspace's only connection, which can only be wrong if there was never a right answer. A guess
past that point would be spending somebody's credential on a hunch.

**A card carries its own link.** `session_card` and `diff_card` gained `url` (a path in this Perch)
and the diff card `prUrl`/`prNumber`. The alternative — the client joining session → project → key →
workspace slug to build the link — puts routing knowledge in a renderer for something the api knew
when it posted it. The inbox already works this way.

### Consequences
The commit is authored as the bot (`<handle>@bots.perch.local`) rather than as its owner, because
the owner did not write it. The session, the push and the audit trail are all still the owner's:
they are who has a runner and a credential.

An engine that asks for a permission and gets no answer waits as long as the session's silence timer
allows, exactly as it does in the pane. Nothing in this task shortens that; a permission that nobody
answers is the inbox's problem, and the inbox already has session permissions in it.

## ADR-0123: Hermes is the ACP client with a Hermes-shaped launch

- Status: accepted
- Date: 2026-09-16
- Task: 3.8

### Context
Spec §3.3 lists `hermes` among the Engine interface's ids — "hermes = Hermes Agent runtime for Nest
agents (Phase 3)" — and §9's rule 13 says bespoke adapters exist only "for extras an agent offers
beyond ACP (OpenCode) or for runtimes that don't speak it yet (Hermes)". That parenthesis was true
when the spec was written. It is not any more: Hermes Agent ships `hermes acp`, an ACP server over
stdio with stdout reserved for JSON-RPC and logs on stderr (verified against its own docs,
2026-09-16).

### Decision
**No second protocol.** The `hermes` engine is the ACP client the runner has had since task 1.9,
launched as `hermes acp` (falling back to the `hermes-acp` console script the `[acp]` extra
installs, and to `PERCH_HERMES_COMMAND` for a checkout off the PATH). Writing a bespoke adapter for
a runtime that speaks the contract would be a second mapping of the same events to maintain, and
§3.3's own rule says not to.

**An engine id of its own, not a registry entry.** `hermes` could have been one more row in
`ACP_AGENTS` next to gemini and codex. It is not, because the engine id is what a project's
`.perch/project.json` and a bot's spec name, and `hermes` is one of the ids the spec gives the
Engine interface. A session that says `engine: "hermes"` should not also have to know that the agent
behind it is called hermes.

**The model travels as `HERMES_INFERENCE_MODEL`.** `hermes acp` publishes no flags of its own; the
CLI documents that variable as the equivalent of `--model`. A session on the engine's own default —
`provider: "engine"` — sets nothing, so Hermes uses what the person configured. Perch chooses a
model; it does not hand over a key.

**Lane B by doing nothing.** Hermes reads `~/.hermes`, and the runner already runs an agent with the
person's own `HOME` (`/data/homes/<user>`, task 1.2). So a Nous Portal or Codex subscription signed
in through the terminal is that person's, serves only their sessions, and never enters the vault —
spec §3.6's Lane B, arranged by not arranging anything. The acceptance test checks exactly this: the
environment Hermes was handed carries the model and that home, and no Perch credential.

**Installed from its repository, at a tag.** Upstream deprecated the `hermes-agent` PyPI package at
v0.19.0; the supported install is a checkout. The runner image clones `v2026.9.14` into a venv of
its own and installs `-e '.[acp]'` (Python 3.12, within its `>=3.11,<3.14`), which is what puts
`hermes` on PATH. Pinned like every other dependency and recorded in docs/dependencies.md.

### Consequences
This is the first engine whose runtime is Python. It lives in `/opt/hermes` with its own venv rather
than in the image's system Python, so nothing else in the runner is affected by what it pulls in.

A Hermes session's `agent` column stays null: there is one program behind this engine and naming it
twice would be noise. The refusal when Hermes is missing names the binary rather than the engine,
because "hermes is not installed" is actionable and "the hermes engine is unavailable" is not.

Spec deviation: §9's rule 13 describes Hermes as a runtime that does not speak ACP. It does now, and
this ADR is the record that the rule was followed rather than the parenthesis.

## ADR-0124: The Nest is a roster, not a runtime

- Status: accepted
- Date: 2026-09-16
- Task: 3.9

### Context
Spec §5.3 ends its bots section with "Nest agents (Birbus orchestrator; Dawn, Julius, Paige, Kimi
specialists) join via the Bot API or the hermes adapter", and §10's Phase 3 exit asks that "a Nest
agent posts via the Bot API using a granted Supabase connection". Neither says what a Nest agent *is*
in the database.

### Decision
**They are bots, made from data.** `packages/bots/src/nest.ts` is a list — handle, name, persona,
triggers, budget, which door, what it expects to be granted — with no imports, like the Forge's
templates, so a browser can show the roster without the runtime. `NestService.install` turns entries
into ordinary rows in `bots`. Nothing about them is privileged afterwards: edit, re-scope or delete
them like anything else, and a second install takes nobody's name — a handle already here is
reported and left alone.

**The door decides the level.** `door: "bot_api"` makes an `external` bot with a token minted once
(§7.3): the agent runs wherever it already runs and Perch is somewhere it talks. `door: "hermes"`
makes an agent bot with `engine: "hermes"` and the workspace's projects (tasks 3.7, 3.8): Perch runs
it. Dawn is the hermes one, because the whole point of Dawn is that a mention becomes a session.

**Installing grants nothing.** Kimi's entry says it expects a `supabase` connection; that is a label
on a card and a line in the response, not a grant. A grant is an admin's decision on the Connections
page (spec §3.5), and until one exists the agent is refused with a 403. The acceptance test checks
that order explicitly: the call before the grant is refused and never reaches the provider.

**Kimi is the data specialist.** The spec names the five and says what Birbus, Dawn, Julius and
Paige do; it does not say what Kimi does. Read against §10's exit criterion — a Nest agent on a
granted Supabase connection — the gap in the team is the one who answers from the data, so that is
what Kimi is. Read-only is written into its persona and its skill, not just hoped for.

**Its own path, not under `/bots`.** `/api/workspaces/{ws}/nest`, because `/bots/nest` collides with
`/bots/{bot}` and resolving that by route ordering is a trap for whoever adds the next route.

### Consequences
The roster is Perch's opinion about a good team, and somebody else's Nest will differ. It is data in
one file for exactly that reason: a fork edits the list, and nothing else changes.

Birbus carries `orchestrator: true` and the tools to tag and wait, but what an orchestrator *does*
with a fan-out — the plan card, the per-child budgets, folding the answers back — is task 3.10. Until
then Birbus is a bot that may tag other bots, which is what task 2.7 already gives it.

## ADR-0125: The passkey plugin is not part of the first paint

- Status: accepted
- Date: 2026-09-16

### Context
The initial-paint budget (`scripts/perf-budget.ts`, 180 KB gzipped for everything `index.html`
references) had drifted to 179.9 KB — a tenth of a kilobyte of headroom, which means the next task
to touch the entry fails the gate for a reason that has nothing to do with it. A budget that can
only be met by adding nothing is not a budget; it is a wall.

### Decision
**Two auth clients, one session.** `lib/auth-client.ts` makes a better-auth client with no plugins
and is what the shell imports — it asks who you are before anything is drawn, so whatever is in it
is downloaded by everyone. `lib/passkeys.ts` makes a second client with `passkeyClient()` and is
imported by exactly the two screens that use passkeys: signing in, and settings → security. Both
speak to the same endpoints and the same cookie, so there is one session; what they do not share is
code nobody else needs.

Measured: 179.9 KB → 176 KB, so the passkey plugin was 3.9 KB of every first paint for a feature
used on two screens.

### Consequences
Four kilobytes is not much, and the point is not the four kilobytes: it is that the budget has room
again, and that the way to find more is the same — look at what the shell imports, and ask which of
it belongs to a screen instead. `virtual-list` moved out of the `@perch/ui` barrel for exactly this
reason in task 2.20 (ADR-0113).

The passkey e2e (Chromium's virtual authenticator, desktop and mobile) covers both screens and
passed unchanged, which is what makes this safe: a split that silently broke sign-in would have
shown up there.

## ADR-0126: An orchestrator fans out in one call, with a share each

- Status: accepted
- Date: 2026-09-16
- Task: 3.10

### Context
Task 2.7 gave bots `mention`, `wait_for_replies` and `hand_off`, plus the rails: hop limits, the
repeat-pair breaker, a per-thread budget. §11's line for 3.10 asks for three more things —
"a plan card, per-child budgets, and a result the orchestrator folds back" — and for the
`orchestrator: true` flag to mean something, which until now it barely did.

### Decision
**`fan_out` is one tool call, not three.** A model that tags three bots with `mention` and then
calls `wait_for_replies` has four chances to get the sequence wrong, and there is no moment where
Perch knows the whole plan — which is exactly what a plan card and a budget split need. `fan_out`
takes the tasks together, so the host can post the plan, split the money, tag, wait, and update the
card. A fourth native tool beyond §5.3's list; this ADR is the record.

**The flag is the gate.** `fan_out` refuses a bot without `orchestrator: true`, saying so rather
than failing quietly. Having the tool in a spec is not permission to use it — the flag is, which is
what §5.3 has it for.

**A share is a ceiling, not an allowance.** `ChainState.shares` maps bot id → dollars, written to
the thread's facts by the fan-out and read back by `mayHop`. A pool alone is first-come-first-served:
the first specialist to run can spend everything and the other two get a refusal that is not about
them. A share says how much of the pool is whose. It never *widens* anything — when the thread's
budget is gone everybody stops, share or no share, and a bot with no share is governed by the pool
alone.

**Even shares, not weighted ones.** What is left, divided by the number actually tagged. An
orchestrator could be allowed to say "give Kimi half", but that is a model deciding how to spend
somebody's money on a hunch, and the even split is the one nobody has to audit.

**The plan card is a block, rewritten in place.** `plan_card` joins §5.2's set: rows of
`{handle, text, status, note?, budgetUsd?}`, edited as answers land through the same
`updateMessageBlocks` path a streaming reply uses — no edit history, no "(edited)" mark, because
nobody rewrote anything.

### Consequences
The orchestrator's folded answer lands *above* the plan card and the tags, because a bot's reply
goes into the placeholder its run opened with (spec §5.4). Reading top to bottom you get the answer,
then the working-out. The alternative — holding the placeholder until the end — would leave a bot
that fans out looking silent for a minute.

`wait_for_replies` and `mention` still work exactly as they did, and a non-orchestrator can still
consult one bot at a time. What it cannot do is run three at once on somebody else's budget.

## ADR-0127: A manifest says how a provider is spoken to; the harness proves it

- Status: accepted
- Date: 2026-09-16
- Task: 3.11

### Context
Task 1.16's manifest schema was written against four providers that all look alike: a bearer token,
a JSON API, a hex HMAC over the raw body with the delivery's id and type in headers of their own.
§5.5's seed list is not like that. Slack signs `v0:<timestamp>:<body>` and puts the event id in the
body. Stripe sends `t=<ts>,v1=<hex>` in one header, so the timestamp is an entry inside the
signature rather than a header beside it. Linear wants the token with no `Bearer` in front of it and
has no GET that proves a key works, because its API is GraphQL over POST. Notion refuses every
request that does not carry `Notion-Version`.

Each of those is one line of YAML or a special case in TypeScript. The whole point of a manifest is
that it is the first one, so the schema had to grow. And once a connector is a file that a person
can write — which §5.5 says it is, and which this task makes true for files outside the repo — the
file needs something that tells them it is wrong before a connection does.

### Decision
**Four additions to the manifest schema**, all optional and all defaulted to what the four original
connectors already did:

| Field | Means |
|---|---|
| `token_scheme: bearer \| raw` | whether the token goes behind `Bearer `. Default `bearer` |
| `headers: {…}` | headers on every call Perch makes for this provider, REST and MCP alike |
| `webhook.timestamp_prefix` | the entry prefix the timestamp is behind when the signature header is a list |
| `webhook.id_header` / `event_header` now optional | a provider that puts neither in a header is normal, not a misconfiguration |

Dropping the `x-github-delivery` / `x-github-event` defaults is the one change that is not purely
additive: a manifest that relied on them now has no id header. Every connector that signs sets both
explicitly, and the alternative — a Stripe delivery looked up under GitHub's header name — is worse
than a missing field. Deliveries without an id are already deduplicated by a hash of the body, so
nothing regresses.

**A refresh happens on use, not on a timer.** `tokenFor` is the only place a connection's token
leaves the vault, so it is the place that knows a call is about to happen. A token expiring within
a minute is swapped first, on the same client the connection was made with, and the call goes out
with the new one. §3.5's words are "refresh jobs on the Postgres queue"; this is the same promise
without the queue, and it is a deliberate deviation. A job would refresh tokens nobody is using, run
on a clock that a laptop closing the lid stops, and still have to check expiry at the point of use
for the connection that expired between ticks. A refresh the provider refuses marks the connection
invalid, which is what the timer would have done.

**A connector can be a file the repo has never seen.** `PERCH_CONNECTORS_DIR` is read at boot, on
top of the built-ins, keyed by directory name — so a file can add a provider or replace one that
ships badly, without a fork and without waiting for a release. An unreadable file is logged and
skipped; it never keeps an instance from starting.

**The harness is a function, and `perch connectors check` is its terminal.** `checkManifest` parses
the file and then exercises what it claims: it signs a delivery with the manifest's own scheme,
verifies it, changes a byte, and signs with somebody else's secret. A scheme that cannot tell those
apart is an error, because it is a door left open. Lanes that do not add up — `mcp_oauth` with no
MCP server, a paste lane with no `test_path` — are checked the same way. Everything runs against
the manifest alone, with no network and nothing stubbed, which is what lets the same function run
over every built-in connector in CI and over a file somebody is writing.

`webhook_signature: none` is a **warning, not an error**. Supabase's webhooks are Postgres triggers
with whatever headers you give them; Notion verifies with a token you copy once; Discord signs with
Ed25519, which is not this schema's shape. Those providers exist, and Perch accepts them with the
endpoint's unguessable URL as its only protection. Refusing them would mean no connector; saying
nothing would mean nobody knows. So it is said, once, in the harness and in the docs.

### Consequences
Six connectors join the four that shipped: Slack, Stripe, Linear, Notion, Sentry, Discord. Notion
and Discord carry `webhook_signature: none` with a comment saying exactly which scheme Perch would
need in order to do better, and Linear has no `test_path` because there is no call that would be
one — both surface as warnings rather than being hidden.

The rest of §5.5's seed list — Google Workspace, Jira, Cloudflare, Railway, Netlify, HeyGen, X — is
not here. A manifest is only worth what its endpoints are, and a guessed `test_path` fails at the
worst moment: after somebody has pasted a real credential. They are a follow-up task, one that
verifies each provider's endpoints and signature scheme against its documentation first.

Ed25519 webhook signatures are not supported. Adding them is a `webhook_signature` variant and a
verify branch, and Discord is the reason it will happen; it is not this task.

## ADR-0128: An api token's scopes are the grant on Perch's own MCP server

- Status: accepted
- Date: 2026-09-16
- Task: 3.12

### Context
§7.5 asks for "Perch's own MCP server at /mcp/perch (channels.list, messages.search,
messages.post, work.create, work.update, sessions.open, connections.call)" and §7.1 puts its auth
as "session, api token, or virtual key with a grant". Two of those three do not exist yet: virtual
keys are Phase 4, and a session's tool token is minted for a session rather than for a person.
What does exist is the api token of task 0.8, and it already carries exactly the scopes this
needs — `chat:read`, `chat:write`, `sessions:open`, `work:write`, `tools:call` — which were
written into `API_TOKEN_SCOPES` before there was anything to spend them on.

### Decision
**The scopes are the grant.** Each tool names one, and a token without it does not see that tool
at all: `tools/list` is filtered, not just `tools/call` guarded. An agent that cannot post should
not plan a post and discover at the end that it could not — the menu it is given is the menu it
has. `read` and `write` carry the narrower scopes and `admin` carries everything, the same
widening REST already does.

**A tool that will not run answers, rather than failing the call.** MCP has both: a JSON-RPC error
and a result with `isError`. A refusal an agent could do something about — a scope it lacks, a
channel that is not there — comes back as a result carrying Perch's own message (§7.8 writes those
for people), because an agent can read it and try something else. A JSON-RPC error would only tell
it the call broke.

**No workspace in the path.** `/mcp/perch` is one URL, as the spec writes it. A token made for a
workspace acts in that one; a token made for none acts in every workspace the person belongs to.
That is why `channels.list` spans workspaces and stamps each row with its own: it is the first
call an agent that was told nothing can make, and the ids it answers with are what every other
tool takes. A tool that genuinely needs one workspace and cannot pick — `messages.search` — says
so and lists the choices, rather than guessing.

**`connections.call` is gated by visibility, not by a per-subject grant.** The grants of §3.5 are
for bots and sessions, which act on somebody's behalf and must be told whose. An api token *is*
the person: it reaches the connections they could already use from the product — their own, and
the workspace's — and the gateway attaches the credential upstream exactly as it does for a
session, with the same audit row. Narrowing further would mean a person's own token could do less
through MCP than their browser can, for no gain.

### Consequences
Five of the seven tools §7.5 names ship. `work.create` and `work.update` are about work items,
which task 3.13 builds; `PERCH_TOOLS` is a list so that adding them there is an entry and a case,
and 3.13's line says so. Shipping a work tool now would mean designing work items inside 3.12,
which is the batching AGENTS.md §1.2 forbids.

`/mcp/perch` is registered before `/mcp/:connectionId`, which is safe because a connection id is
a uuid and `perch` is not one.

Virtual keys will be a third `callerOf` beside the session token and the api token, for every MCP
route at once, when Phase 4 builds them. Nothing here has to change to admit them.

## ADR-0129: The board follows the session, and a card's session settles

- Status: accepted
- Date: 2026-09-16
- Task: 3.13

### Context
§4 gives work items seven states, and two of them — `Running` and `Needs you` — are not states any
other tracker has. They are not opinions about the work; they are facts about an agent. A tracker
where somebody has to drag a card into Running the moment they start a session is a tracker that
is wrong most of the time, and 3.13's acceptance says as much: "closed by the session that
finished it".

### Decision
**One subscription, on `session.status`.** A coding session's own statuses are already the answer:
`running`, `needs_you`, `error`, `ended`. So the board reads them rather than keeping a second
opinion about the same thing — running → `running`, needs_you and error → `needs_you`, ended →
`in_review`. `idle` is deliberately not mapped: a session between turns has not moved.

**`ended` lands in `in_review`, never `done`.** An agent finishing is not a person agreeing. The
only thing that puts an item in `done` is somebody saying so, and an item already in `done` or
`cancelled` is never dragged back by anything on the bus — a person's word is the last one.

**A session opened from a work item settles by itself.** Task 2.18 made auto-settle a per-project
policy, on the reasoning that a background run should not hold a runner open for a conversation
nobody is having. A session opened from a card is exactly that run: it belongs to the card rather
than to somebody at a keyboard, and there is no route that ends a session by hand. Without this
the item would sit in `running` forever and the acceptance could not happen — the card would never
move. So `work_item_id` on a session is itself the auto-settle signal, whatever the project says.

**`KEY-123` is allocated in the insert.** The number comes from
`select coalesce(max(number), 0) + 1 … where project_id = $1` inside the `insert … returning`,
with the unique index as the arbiter and a retry when two writers read the same max. The
alternative — a sequence per project — is DDL at runtime for every project ever created.

**`cycles` and `modules` ship with the migration and nothing else.** `work_items` references them
by foreign key, and a shipped migration is never edited (AGENTS.md §7). Their tables exist; what
is built on them is a later task's.

### Consequences
`work.read` and `work.write` join §7.1's policy actions, both open to every member: a board is
what a team does together, and a member who can open a session can certainly move a card.

`work.create` and `work.update` complete the seven tools of §7.5 on `/mcp/perch`, which ADR-0128
left at five. An agent may name an item by its id or by `KEY-123`, because `KEY-123` is what a
person would have said to it.

A bot hears `work_item.updated` over the Bot API carrying the identifier, the title, the state and
which fields moved — not the item. A bot that cares reads it; a bot that does not should not be
handed it.

The board caps at 200 items and scrolls per column rather than virtualizing seven independent
lists. Past 200 the useful answer is a filter, not more cards; the cap is registered in
`scripts/perf-budget.ts` like the inbox's, so it cannot quietly go away.

## ADR-0130: A worktree belongs to a work item, and outlives no part of it

- Status: accepted
- Date: 2026-09-16
- Task: 3.14

### Context
§11's line for 3.14 asks for "one git worktree and one runner directory per work item, created on
assignment and removed on close, so two agents on one repository never share a checkout". Task 1.5
already built `worktree.create` and `worktree.remove` on the runner, and §7.6's `session.create`
already takes a `worktree` that decides the agent's cwd. What was missing was anybody asking.

### Decision
**A worktree is asked for by the session, not by the item.** `CreateSessionInput.worktree` names a
branch; `SessionService.create` makes the worktree on the runner *before* the row exists, so a
session that cannot get the directory it asked for has not started rather than started in the
wrong one. That puts the capability where race mode (3.16) will also want it, instead of inside
the board.

**"On assignment" means when an agent starts.** An item assigned to a person needs no worktree —
they work in their own checkout — and a directory with nobody in it is a directory for nothing. So
`startSession` is what asks, which is the moment an item is actually handed to an agent.

**`perch/key-123`, lowercased.** The branch is the identifier, and the worktree is named for the
branch. Lowercase because git refs are case-sensitive while a lot of filesystems are not, and
`KEY-123` and `key-123` being two branches that are one directory is a bad afternoon.

**A project with nothing to branch from still takes work.** An empty project is a repository with
no commits, and git cannot branch from a ref that does not exist. Rather than refusing to start the
item, `startSession` catches the refusal, says so in the log, and opens the session in the project
directory. The isolation is the point, but a board that cannot start an item on a fresh project is
worse than a board that occasionally shares a checkout.

**Closing gives the directory back; the branch stays.** `done` and `cancelled` remove every
worktree the item's sessions had. Removing the branch too would throw away commits nobody has
merged — a checkout is a place to work, not the work.

### Consequences
A session's row now reports `worktree`, `branch` and `work_item_id` over REST, which the session
pane and the Pull Requests page (3.20) both want: "which branch is this agent on" stops being a
question you answer by reading a diff.

Nothing changed on the runner. `worktree.create` and `worktree.remove` were built in 1.5 and are
used here exactly as §7.6 describes them, which is the first evidence that the protocol was worth
writing before there was a caller.

Two items on one project can now run at once. What they cannot yet do is land in order — that is
the merge queue, task 3.15.

## ADR-0131: The queue lands one branch at a time, and hands a failure back to its author

- Status: accepted
- Date: 2026-09-16
- Task: 3.15

### Context
Task 3.14 gave every work item its own worktree so three agents can write three branches at once.
That is only half an answer: three branches that were each written against yesterday's `main` do
not all apply to it. §5.7 asks for "merge queue with rebase, conflict detection, 'ask the agent to
resolve'", and §11's line for 3.15 for "three branches merge in sequence; the one whose checks fail
is sent back with the failure".

### Decision
**Serial per project, and the claim is the lock.** `claimNext` moves a row from `waiting` to
`landing` in one guarded update, so two api processes cannot both be landing on one project. The
loop runs while there is anything to land and stops when there is not, so an idle project costs
nothing — no worker, no timer, no queue table to poll.

**Checks before the merge, in the branch's own worktree.** A branch that is already broken should
not move the base at all, and rebasing it first would only tell us about the merge. "The project's
checks" is the first of `check`, `test`, `ci` or `verify` in `.perch/project.json`'s `run` map — a
project that names none is a project with no checks, and its branches land on git alone.

**`exec` was already in §7.6.** It was declared with the rest of the protocol in task 1.5 and
implemented there too; what was missing was a caller. The merge queue is the first thing that
needed to run a command and wait for its exit code, and it uses `exec` exactly as §7.6 writes it.

**`git.merge` is the one new method.** Rebase and fast-forward have to happen as one operation on
the runner: two of them racing from the api side is precisely what a queue exists to prevent. The
rebase runs in the branch's own worktree, because git will not rebase a branch that is checked out
somewhere else and after 3.14 it usually is. `worktree.create` became idempotent in the same
change — asking twice is now asking where a branch is, which is how the queue finds the directory
to run checks in.

**A failure is the author's, not the queue's.** A branch that conflicts or fails its checks is
marked `failed` with git's own words or the tail of the command's output, its work item goes to
`needs_you`, and the session that wrote it is sent a turn saying what broke. Then the queue moves
on to the next branch. A queue that stops at the first red branch is a queue that one agent can
hold hostage.

**`merge.*` are four additive bus events** (ADR register in `packages/events/test/events.test.ts`):
§5.7 names the queue and not its events, and a queue nobody can watch is a queue you have to poll.

### Consequences
`queue_card` joins §5.2's blocks: one card per entry in the work item's thread, rewritten in place
through the same `updateMessageBlocks` path a streaming reply uses, with no edit history — the
queue is rewriting its own status line, not editing somebody's message.

A branch that lands takes its work item to `in_review`, not to `done`. That is the same rule
ADR-0129 set: an agent finishing, or a merge succeeding, is not a person agreeing.

What is not here: the queue does not push. It lands on the runner's checkout, and getting that to
a remote is the Pull Requests page's business (3.20) and `ship()`'s. Nor does it re-queue a branch
whose agent has fixed it — the agent is asked, and somebody puts it back in the queue. Doing that
automatically is the testing loop, task 3.18.

## ADR-0132: A race is several ordinary sessions and one decision

- Status: accepted
- Date: 2026-09-16
- Task: 3.16

### Context
§5.7 asks for "the same task on two engines/models side by side; compare diffs, cost, preflight;
pick a winner", and §11's line for 3.16 for "a race finishes with one diff applied and the rest
discarded". The question is how much of that is new machinery.

### Decision
**Almost none of it is.** An entrant is an ordinary coding session in an ordinary worktree (task
3.14), the checks are the merge queue's checks (task 3.15), and the winner lands through the queue
like any other branch. What race mode adds is two tables, a comparison, and a decision. The
alternative — a parallel path that runs engines outside the session lifecycle — would have had to
re-earn permissions, budgets, transcripts and cancellation, all of which sessions already have.

**Every entrant's row goes in before any of them is asked anything.** A round can finish inside
`sendTurn` — a fast engine, a cached answer, a fake one in a test — and two things break if the
bookkeeping is written afterwards. An entrant with no row yet cannot be found when its session
ends, so it never finishes; and a race whose other entrants do not exist yet looks over after the
first one comes back, and gets decided on a field of one. So the rows are written first, then each
session is created, given its id, and only then asked.

**Two to eight.** One engine is a session, not a race, and `POST …/races` says so with a `422`.
Eight is a number rather than a principle: a race is a comparison somebody reads, and past eight
rows nobody is comparing.

**The checks decide when nobody has.** When every entrant has finished and the project has checks,
the cheapest entrant whose checks pass wins, with the smallest diff breaking a tie: a race is won
by the answer that works, and among those by the one that asked for the least. A project with no
checks never decides by itself — there is nothing to prefer one diff over another, and guessing
would be worse than waiting for a person. `decided_by` records which it was.

**The winner's diff is applied by landing it, not by copying it.** `decide()` puts the winning
branch in the merge queue, which rebases and fast-forwards it exactly as it would any other branch,
so a race winner meets the same checks and the same serialization as everything else. Every other
entrant is `discarded`: its worktree is given back, its branch stays. A branch with commits on it
is still there when somebody wants to look at what the engine that lost was thinking.

**`race.*` are three additive bus events** (ADR register in `packages/events/test/events.test.ts`),
for the same reason `merge.*` were: §5.7 names the feature and not its events, and a race nobody
can watch is a race you have to poll.

### Consequences
`race_card` joins §5.2's blocks: one card per race in the item's thread, rewritten in place, with
a row per engine carrying what it changed, what it cost and what the checks made of it — and a
**Pick** on each row while the race is open. The comparison is the card, because the decision is
one glance across four numbers rather than four cards to hold in your head.

A race that is about a work item takes it to `in_review` when it is decided, the same rule
ADR-0129 and ADR-0131 set: an engine winning is not a person agreeing.

What is not here: a race cannot be re-run, and a person cannot edit a winner's branch before it
lands — they pick, and then it is an ordinary branch in an ordinary queue. Cost comes from the
session's own usage, so an engine that does not report usage races with a cost of zero and wins
ties it should not; that is the engine's gap rather than the race's, and it shows on the card as
`$0.00` rather than being hidden.

## ADR-0133: A session that nobody is sitting in front of says so

- Status: accepted
- Date: 2026-09-16
- Task: 3.16

### Context
Task 3.13 made a session opened from a work item settle when its round goes quiet: it belongs to
the card rather than to a person at a keyboard, and its ending is what moves the card to review.
That rule was written as `session.workItemId !== null`. Task 3.16 needs the same behaviour for a
race entrant, which may have no work item at all — a race can be started from a bare prompt.

### Decision
**`coding_sessions.unattended`, a boolean, replaces the inference.** The rule was never really
about work items; it was about whether anybody is waiting at a keyboard for the next turn. A
session that the board or a race opened is machinery, and machinery lets go of its runner when it
is done. `create()` defaults it to `true` when a work item is given, so 3.13's behaviour is
unchanged without any caller having to know about the column, and the migration backfills existing
rows the same way.

An entrant that never ends is worse than a held runner: its ending is what gets it measured and
compared, so a race of idle sessions is a race that never finishes.

### Consequences
Auto-settle now reads `background.autoSettle || session.unattended`. A project's own auto-settle
policy (task 2.18) still applies to everything, including sessions a person opened. Anything that
starts a session on somebody's behalf in a later task — the testing loop, a scheduled run — says
`unattended: true` and gets the same lifecycle for free rather than growing another special case.

## ADR-0134: A background run is one card, and the phone hears only what needs a person

- Status: accepted
- Date: 2026-09-16
- Task: 3.17

### Context
§5.7 asks for "background by default: sessions keep running when the tab or laptop closes; every
state change posts to the task's thread; the phone gets what needs a human", and §11's line for
3.17 for "a background session finishes overnight and its card is the whole story".

The first clause was already true and always had been: a session runs on the api, driven by the
round loop in `SessionService`, and a browser is a viewer. Closing a tab has never stopped one, and
the acceptance test proves it by never opening a WebSocket at all. So this task is the other two
clauses.

### Decision
**One card, rewritten in place.** Not a message per event. A run that says four things overnight is
four notifications to scroll past in the morning; a run that keeps one card is a thing you read.
The card carries what it was asked, where it got to, the tool it is waiting on, and — once it is
over — turns, tool calls, files changed, cost and elapsed time. `coding_sessions.card_message_id`
is where it lives, the same way a race and a queue entry each carry theirs.

This is the third feature to want a card rewritten in place (3.15, 3.16, now 3.17), and all three
use the same `updateMessageBlocks(..., {history: false})` path a streaming reply uses. A machine
rewriting its own status line is not somebody editing a message, so it leaves no edit history.

**The counts come out of the transcript, not a second ledger.** Tool calls, files touched and the
last thing it said are folded out of `session_events` when the card is written. The transcript is
already the record; anything else would be a copy of it that can disagree with it.

**`background.notify` decides what reaches a phone**, per project, in `.perch/project.json` beside
`unattended` and `autoSettle` (task 2.18): `needs_you` (the default — a permission it is stuck on,
or a failure), `always` (those plus the finish), `never`. `needs_you` is the default because that
is the whole promise: a run getting on with it is a card to read later, and a run that is stuck is
somebody's evening. One notification per state per session, tagged `session:<id>`, so an evening of
state changes replaces itself on the lock screen instead of stacking up.

**A channel is required.** `POST …/sessions/background` takes `channel_id` and refuses without it
(`422`). A background session with nowhere to report is a session nobody will ever read, and
defaulting it to some channel would be a guess about whose attention this deserves.

### Consequences
`background_card` joins §5.2's blocks. The finish line is ADR-0133's: the session is `unattended`,
so it settles when its round goes quiet, and the card's `done` and the session's `ended` are the
same moment rather than two things that can drift apart.

Push reuses task 2.3's `notify()` and its vault-held VAPID keys, so a laptop-mode Perch wakes a
phone with no configuration — and a push that fails is a notification somebody misses, never a run
that fails.

What is not here: no schedule (a run every night at two is cron, task 3.5's, pointed at this
endpoint), no budget ceiling of its own (the policy engine's, task 2.11), and no digest of several
runs. The approval inbox already collects what needs a person across features (task 2.10); this
adds the card, not a second queue.

## ADR-0135: The tests run at the end of a round, and the loop is short

- Status: accepted
- Date: 2026-09-16
- Task: 3.18

### Context
§5.7 asks for a "testing loop: failing tests → bounded auto-fix loop with budget", and §11's line
for 3.18 for "an agent breaks a test, is told, and fixes it without anybody typing".

### Decision
**It hooks the end of a round, not the bus.** Every other feature in this phase subscribes to
`session.status` and works from there. This one cannot: an unattended session settles the moment
its round goes quiet (ADR-0133), and a session that has ended cannot be told anything. So
`SessionService` gained one seam — `onRoundEnd`, which answers whether something is about to send
another turn — and auto-settle waits for that answer. The loop is the only thing that sets it
today.

It runs only for a round that finished **cleanly**. An agent that errored, or one parked on a
permission, has a different problem from a failing test, and telling it about the tests would bury
the real one.

**Off unless the project asks.** `background.testLoop` absent means off. A suite after every turn is
somebody's bill and, in a session a person is sitting in, a surprise turn they did not type. It is
also the third place a project's checks could run — the merge queue holds branches to them (3.15)
and a race measures its entrants with them (3.16) — and a third one running automatically, on
everything, would be surprising rather than helpful.

**Only after a round that wrote something.** The transcript says whether it did: a `tool_result`
carrying a diff since the last turn. A round that answered a question has nothing to test.

**Two attempts, and then a person.** `attempts` defaults to 2 and is capped at 5.
`coding_sessions.fix_attempts` counts them and a passing run resets it, so the count is per problem
rather than per session. When it runs out the session is parked at `needs_you` with the failure as
its status message, which is where both the inbox (2.10) and the background card (3.17) already
look. An agent that cannot fix what it broke in two goes will not fix it in five, and each go is
real money.

**`exec` gained an optional `project`, and its `cwd` became optional.** §7.6 writes
`exec {command, cwd, timeout}`, which obliges the caller to know which directory a project is in.
The merge queue and race mode both had one to hand from `worktree.create`; a session working in the
project checkout does not, and the api would have had to reconstruct the runner's own directory
layout to say so. Naming the project instead keeps that knowledge on the runner, where it belongs.
`cwd` still wins when both are given, so every existing caller is unchanged.

### Consequences
Spec deviation: `exec`'s params, as above. Recorded here and noted in the commit.

The failure the agent sees is the tail of the command's output, capped, and the turn says "do not
change the tests to make them pass" — the one obvious way to satisfy a test loop is to delete the
test.

What is not here: no flaky-test detection (a test that fails once and passes once is still a
failure to this), and no CI-status webhook retry — §5.7 names both, and both belong with the Pull
Requests page (3.20) where a CI run is a thing Perch can see. The loop also does not commit what it
fixed: a session's changes land the way any session's changes land.

## ADR-0136: The floor is the two tables that already know, and Stop is one button

- Status: accepted
- Date: 2026-09-16
- Task: 3.19

### Context
§5.7 asks for "agent presence: busy/idle, 'working on' cards, agent org view, assignment from
chat", and §11's line for 3.19 for "three agents working show three rows, and stopping one stops
it".

### Decision
**No register.** A running coding session is a row in `coding_sessions` with a status; a running
bot is a row in `bot_runs` with a status. Reading both is the list. The tempting alternative — an
in-memory registry every feature reports into — is a third source of truth whose only distinctive
property is that it can be wrong about what is running, and it would be empty after a restart while
the sessions it forgot were still going.

**One endpoint for Stop, whatever the row is.** `POST …/agents/{kind}/{id}/stop` rather than the
caller choosing between a session's cancel and a bot's. The person is looking at a list of things
working, each with one button; making the client know which sort of thing each row is would be
pushing a detail of our schema into their hand. Underneath it is still the session's own cancel and
the bot's own abort.

**A bot's stop reaches the model call.** `BotsService` now keeps an `AbortController` per run in
flight and passes its signal to `runBot`, which already accepted one and had never been given it.
Marking the row and letting the run carry on would be a lie told to somebody watching their bill.
A stopped run finishes as `error` with "stopped by a person", so the row says which it was.

**Stopping something already finished is `{stopped: false}`, not a `404`.** The race between a
person's finger and an agent finishing is ordinary, and an error would make the UI apologise for
something that is not wrong.

**`agent.stopped` is an additive bus event** (register in `packages/events/test/events.test.ts`):
stopping an agent is a state change, so the audit log hears about it by subscribing like everything
else, rather than a feature writing to the audit log directly (AGENTS.md §5).

**It lives in Bots mode's sidebar.** That is §5.7's "agent org view", and it is workspace-wide,
which is the difference from Code mode's Sessions section — that one is a project's sessions,
including the idle ones you might go back to. This one is only what is working, anywhere. A
rail-wide indicator that follows you between modes is §4's business and not this task's.

### Consequences
The list is live off the workspace topic — `session.*`, `bot.run_*`, `agent.stopped` — with a ten
second poller behind it, because a list that is quietly wrong about what is running is worse than
one that is a few seconds late.

Reading the floor needs `sessions.read` and stopping needs `sessions.create`: the right that opens
a session is the right that closes one. Somebody outside the workspace gets a `404` rather than a
`403`, so they do not learn how many agents are working either.

What is not here: "assignment from chat", which §5.7 names in the same breath — that is the board's
(3.13) and the orchestrators' (3.10). Nor a history of what has been stopped; `bot_runs` and the
audit log both keep that already.

## ADR-0137: Pull requests are the connection's, and the push is the reply

- Status: accepted
- Date: 2026-09-16
- Task: 3.20

### Context
§5.1 asks for a "Pull Requests page in Phase 3 with inline comments, request changes, 'ask the agent
to address review'", and §11's line for 3.20 for "a review comment becomes a turn and the push
answers it". Task 1.20 already opens one; this is reading and answering them.

### Decision
**No `pull_requests` table, and no cache.** Every read goes to the provider on the connection's own
delegated token. A copy in Perch would be a second answer to "what does this review say", and it
would be wrong from the moment somebody comments in the provider's own UI — which is where most
reviews are still written. The cost is a round trip per page; the alternative is a page that
confidently shows yesterday's review.

**Three calls for one pull request**, not one: the pull request, its review comments, and the checks
on its head commit. Checks hang off the commit rather than the pull request, so a pull request whose
head moved has different checks from the one you were reading — folding them into one call would
mean pretending otherwise. Checks failing to load is a warning rather than an error: a repository
with no checks answers this differently on every provider, and a pull request is still readable
without them.

**The push is the reply.** "Ask the agent to address it" opens a session on the pull request's own
branch, hands it the review as its first turn — every comment with its file and its line — and tells
it not to reply in the pull request. Perch posting a comment on the agent's behalf would put a
message in a reviewer's inbox that contains no change; the commit that answers them is the answer.

**A branch that is not here is a `422`, not a best effort.** `worktree.create` makes a branch from
the base when it does not find one, so addressing a pull request whose branch this checkout has never
seen would silently give the agent an empty branch cut from `main` — which looks like it is working.
The service asks `git.branch` first and refuses by name. Fetching it instead is a real improvement
and needs a `git.fetch` in §7.6; that is not this task.

**Requesting changes without saying why is a `422`.** The provider would accept it. A request for
changes that does not say what to change is not a request, and the person who wrote it will be asked
anyway.

**`PullRequestDetail`, not `PullRequest`.** 1.20 already registered `PullRequest` as the shape
returned when one is opened. Two schemas under one component name silently keep the first, which is
how the generated client ended up typed as the wrong thing until the collision was noticed.

### Consequences
The page is a drawer tab in Code mode beside Git, Deploy and the database browser, lazily loaded:
it only matters once there is a connection and something to review, and most sessions never open it.

The connection is chosen per request rather than stored on the project. A project can be reachable
through more than one connection (a person's and an app's), and which one a review is submitted as
is a decision worth making explicitly.

What is not here: replying to a single inline comment (the push answers the review as a whole),
resolving a thread, merging from Perch, and requesting a reviewer. Merging especially: the merge
queue (3.15) lands branches on the runner's checkout, and a "Merge" button on this page would be a
second, different way to land something.

## ADR-0138: A tweak changes the page first and the file only when asked, and refuses rather than guesses

- Status: accepted
- Date: 2026-09-16
- Task: 3.21

### Context
§5.6 asks for "Direct tweaks (Phase 3): edit text, classes, common CSS in the panel → applied
instantly → written to source via a deterministic `apply_element_edit` tool → diff card".

### Decision
**Two halves, deliberately unequal.** Typing in the panel changes the page on every keystroke, and
nothing is written anywhere. **Write to source** is a separate press. Looking at a thing is cheap
and editing somebody's repository is not, and a tweak that wrote a file per keystroke would be a
hundred commits' worth of churn for one decision.

**Deterministic means it is given the position, not asked to find it.** `data-perch-src` already
carries `file:line:column` for the `<` that opens the element (task 2.16), so the caller never names
a file. Everything that makes this hard — "which `<div className="p-2">` did they mean" — was solved
by the tagger, and the edit is a pure function over a file and a position. `applyElementEdit` lives
in `@perch/inspector` with no I/O in it at all, which is why it can be exhaustively unit-tested.

**It refuses more than it attempts.** `className={cn(a, b)}` is not a string to rewrite; an element
holding a child element has no "the text"; a position the file has moved on from is not that element
any more. Each refusal is a `422` carrying its reason, because a reason is something the panel can
show and an agent can work around, and a guess is a wrong edit in somebody's repository. The scanner
is the tagger's, not a parser: a JSX toolchain in the api to change one attribute would be a large
dependency bought to make the failure mode worse.

**Common CSS reaches source as classes.** §5.6 names "text, classes, common CSS". In a
Tailwind-shaped project — which is what §5.6's "classes (Tailwind-aware)" assumes — a CSS tweak *is*
a class change, and that is the edit this writes. Writing an inline `style={{…}}` into somebody's
JSX is a different and worse change than the one they made in the panel, so it is not offered.

**Whitespace survives.** An element written over three lines keeps its indentation: only the trimmed
text is replaced. JSX collapses it either way, and reflowing a file to change one word makes a diff
nobody wants to read.

### Consequences
The endpoint returns the diff of the one file, computed here rather than asked of git: the working
tree may have other changes in it, and this card is about the one edit just made.

It goes through `projects.update` and the runner's own policy hook — writing a file is writing a
file, whoever pressed the button — so a protected path is protected from the panel exactly as it is
from a session.

What is not here: the same edit as an agent tool on `/mcp/perch`. The service is shaped for it
(`editElement` takes a project and a link and nothing web-shaped), and the tool belongs with the
rest of the agent's eyes rather than with the panel's hands.

## ADR-0139: A session's MCP servers can be spawned, and the browser's command is the operator's

- Status: accepted
- Date: 2026-09-16
- Task: 3.21

### Context
§5.6 asks for "Agent eyes: @playwright/mcp in the runner attached to sessions when a preview is
open (navigate, accessibility snapshot, screenshot, click, console)". §7.6's `session.create` carries
`mcp_servers`, and task 1.17 defined that as `{name, url, token}` — Perch's own gateway, reached over
HTTP with a token minted for that session.

### Decision
**`mcp_servers` becomes a union: the HTTP shape, or a command.** Playwright's server drives a
browser, and the browser has to be where the page is — on the runner, next to the dev server it is
looking at. There is nothing for the api to serve over HTTP, and proxying a browser's control
channel through Perch to reach a process on the same machine as the page would be an elaborate way
to make it slower. ACP already has both transports (`McpServerHttp`, `McpServerStdio`), so the
runner maps each onto the one it means.

Spec deviation: §7.6 writes `mcp_servers` with the HTTP fields. The union is additive — every
existing caller and every existing server is unchanged — and recorded here.

**The spawned shape carries no credential**, and says so in the schema. An HTTP server's token is
Perch's own, minted per session and scoped; a command line is a command line on a machine Perch does
not own, and putting a secret in one would put it in that machine's process list.

**The command is configuration, not a pinned dependency.** `PERCH_PLAYWRIGHT_MCP` names it and unset
means off. Which build of `@playwright/mcp` matches the browser in a given runner image is that
operator's decision; Perch shipping `npx -y @playwright/mcp@latest` would be Perch choosing a package
manager, a network fetch and an unpinned version inside somebody else's container. The hosted image
sets one; `.env.example` shows the shape.

**"A preview is open" means the project's own configured port.** Not any listening port: a runner has
other things listening, and Perch would not know which of them is the page — the in-process runner
sees the whole machine, which is how the first version of this test failed. A session with nothing to
look at gets no browser, because a process and a context window spent on nothing is worse than no
tool, and an agent offered tools that cannot work is an agent that will try them.

### Consequences
The eyes are attached per round rather than per session, so a preview that comes up mid-session is
seen by the next turn — the same rule the rest of `mcpServers` already follows.

A failure here costs a session its eyes, not its turn: `mcpServers` has always swallowed its own
errors, and an agent that cannot look at the page is still an agent.

What is not here: Perch does not check that the command exists. A misconfigured one fails when the
agent tries it, in the agent's own words, which is where an operator will be looking.

## ADR-0140: One way to drive the browser, and it comes back with a verdict

- Status: accepted
- Date: 2026-09-16
- Task: 3.21

### Context
§5.6 asks for "Preflight before push: run test/lint/build from project.json, then an agent visual
smoke over the configured routes (screenshot each, fail on console errors) → checklist card;
configurable warn or block".

Task 2.16 drove headless Chromium with `--screenshot`, and ADR-0108 said why: the browser is there
for the agent's eyes anyway, and a second way of asking it for a picture would be a second thing to
keep working.

### Decision
**The CLI cannot answer "fail on console errors", so the DevTools protocol does.** Verified rather
than assumed: Chromium logs `console.log`, `console.error` and an uncaught exception all at
`INFO:CONSOLE` on stderr, so what the page thought was an error is not recoverable from it.
`Runtime.consoleAPICalled` carries the level, `Runtime.exceptionThrown` is unambiguous, and
`Network.responseReceived` gives the requests that did not come back.

**So `visit` replaces `--screenshot` rather than joining it**, and `screenshot` asks `visit` for the
picture. That is ADR-0108's own reasoning applied to its own decision: one way to drive the browser,
and it is the one that can answer both questions. `preview.screenshot`'s result gains two optional
fields; a runner that predates them reports a picture and no verdict, which preflight treats as no
verdict rather than as a pass.

**Two halves, and the second is the point.** The commands are what CI would say later. The look is
what no suite says at all: a page that throws on load passes every unit test ever written. A route
whose preview is not serving is a failed row saying so — quietly passing a check that did not run
would be worse than either answer.

**Off unless the project asks**, and then `warn` or `block`. Same reasoning as the testing loop
(ADR-0135): a suite and a browser on every push is somebody's bill, and a default that surprises
them is worse than a feature they have to turn on. `block` refuses with `409` and the checklist.

**`conflict`, not a new error code.** §7.8's set is the set. A push the project's own state refuses
is a conflict with that state, and inventing `preflight_failed` would make every client that
switches on the code wrong.

### Consequences
The browser test moved to the CI job that has a browser. `bun test` skips it where there is none —
which is honest about what a unit-test job can check — and the Playwright job runs it with the
chromium it already installs.

The checklist card carries the picture of each route as a file, not as base64 in a block: a block is
read into every client that renders the thread.

What is not here: a diff between this run's pictures and the last one's. §5.6 does not ask for it,
and a visual regression that nobody has a baseline for is a screenshot with an opinion.

## ADR-0141: Tracing wraps the link, not the helper, and a work item's cost is added up on the way out

- Status: accepted
- Date: 2026-09-16
- Task: 3.22

### Context
§5.7 asks for "OTel traces and cost per task: one trace per session and per bot run, spans for
model calls, tool calls and runner RPCs, cost rolled up to the work item", and §8 pins the shape:
"OpenTelemetry SDK, OTLP export off by default".

Three things had to be decided that the spec does not settle: where a runner RPC becomes a span,
how a span opened deep inside a round finds the round, and where a work item's cost lives.

### Decision
**Every runner RPC is traced where the registry hands out the link, not in the `runnerCall`
helper.** The helper looked like the one door — it is what the services use and what its comment
claims — but a project's setup, a terminal and a preview tunnel take the link out of the registry
and call it directly. A helper traces the callers who remember to use it; `RunnerRegistry.attach`
traces the link itself, so "every RPC is a span" means every one, including the ones written next
year.

**Nesting is explicit wherever it is asserted, and by context everywhere else.** `session.round`
and `bot.run` are active spans, so a runner call three layers below needs to know nothing about the
round it is part of: the AsyncLocalStorage context manager the SDK installs at boot carries it.
But the active context is only as good as that context manager, and there is none when the SDK is
off — so every span whose parentage is part of the answer (a tool call, a bot's model call, a
bot's tool call) is handed its parent instead of inheriting one. A test can then assert the shape
without installing a process-wide async hook, which is not a thing a test fixture should switch on
for a suite that is not about tracing.

**The tracer is resolved per call, not kept.** `trace.getTracer()` binds to whichever proxy is
current, and the provider arrives at boot — after every module that traces has been imported. A
tracer held in a module is a tracer that can be bound to a proxy nobody registered against.

**Tracing off is the default and costs nothing.** With no `PERCH_OTLP_ENDPOINT` there is no SDK
loaded at all — the import is lazy — and `span()` is a few allocations around the same call. A
Perch with tracing off behaves exactly like a Perch with tracing on, minus the spans.

**A work item's cost is computed, never stored.** `GET /api/work-items/{id}/cost` adds up the
item's own sessions at the moment it is asked. A `work_items.cost_usd` column would be a second
ledger that can disagree with the first, and the disagreement would always be discovered by
somebody arguing about a bill. Two clocks come back rather than one: `elapsed_ms`, the item's own,
and `working_ms`, the time an agent was actually running — larger than elapsed when a race (3.16)
ran three engines at once, which is the honest answer rather than a rounding error.

**Attributes are ids and small facts.** Never a prompt, a message, a file's contents or a tool's
arguments — §9.1's rule for log lines, applied to spans, and asserted by a test that walks every
attribute of every span the suite made.

### Consequences
A collector sees what an agent spent its time on, per round and per tool, on any instance whose
operator points it somewhere. A board shows what a finished item cost without one. The cost of the
computed rollup is a query per finished card, which is why the board asks only for the cards whose
work is over.

## ADR-0142: A runner-local MCP server has no credential, so it has no grant

- Status: accepted
- Date: 2026-09-16
- Task: 3.24

### Context
§3.5 ends its paragraph on the MCP gateway with "runner-local stdio MCP servers are exposed through
the same shape", and §7.6 gives the runner method: `mcp.spawn {command, args} → stream token`. §6
keeps a row for one in `mcp_servers` with `runner_id`, `transport`, and `command`.

What the spec does not say is how such a server is gated. A connection's server is gated by a
grant: the gateway holds a token that belongs to somebody, and a grant is how that somebody lends
it. A server the runner spawns holds nothing.

### Decision
**No grant, and no vault entry.** What gates a runner-local server is the workspace its row belongs
to, the bot spec (or caller) that names it, and the runner's own policy on the command — the same
`exec` policy that decides whether a command may run at all (ADR-0070). Writing the row is an
admin's act (`connections.admin`), because the command runs on the workspace's own machines; a
member with `connections.read` can see that it exists.

**The row carries a project, not only a runner.** §6 lists `runner_id`; which runner a project is on
changes with the day, and the api already works that out for sessions and previews. What does not
change is which repository the server is part of, and that is the directory its command runs in. So
the row keeps `project_id` as well, and `mcp.spawn` takes the same optional `project` that `exec`
does (ADR-0135).

**A process per call.** The server is spawned when a call arrives and stopped when the stream
closes. A pool would mean processes holding a checkout open between calls, on a machine that is
somebody's laptop as often as not; starting one is cheap where it runs.

**The transport is MCP's own.** stdio framing is newline-delimited JSON and a runner stream is text
frames, so nothing is translated: the runner carries lines, the api parses them, and the gateway
above cannot tell a local server from one behind a URL. The one rule is that a sender frames whole
messages, newline included — the api buffers frames and a message without its terminator is a
message it waits for (which cost an afternoon to find).

### Consequences
A project can ship its own tools and every agent that can already reach its repository can use them,
with nothing to configure beyond a row. The audit says `mcpServerId` where a connection's says
`connectionId`, so "what did this bot call" is answerable across both. And because there is no
token, there is nothing for this lane to leak — which is the only reason it can skip the grant.

## ADR-0143: Three more signature schemes, because that is what the seed list does

- Status: accepted; amended by ADR-0221 (a provider's own secret is taken, and Vercel's is SHA-1)
- Date: 2026-09-16
- Task: 3.25

### Context
§5.5 names thirteen seed connectors and says nothing about how any of them signs a webhook. Task
3.25 asks for Ed25519 "so Discord's deliveries can be verified". Reading the other six providers'
own documentation turned up two more shapes that are not HMAC-SHA256 over a body either:

- **Cloudflare** sends the secret you gave it back in `cf-webhook-auth`, and **Google**'s push
  notifications send the channel token you chose in `X-Goog-Channel-Token`. Neither signs anything.
- **Netlify** sends an HS256 JWT in `X-Webhook-Signature` whose claims carry `iss: netlify` and the
  SHA-256 of the payload.

The alternative was to write `webhook_signature: none` for all three and let Perch trust an
unguessable URL. That would be a lie in the manifest — these providers do authenticate their
deliveries — and `perch connectors check` would print the wrong warning about them forever.

### Decision
`webhook_signature` gains three variants beside `hmac_sha256` and `none`:

- **`ed25519`** — the signature is hex, over whatever `signed` names, and the key is the
  **provider's**. This is the one that changes a flow rather than a computation: an endpoint for
  Discord is made by pasting Discord's public key into Perch (`POST /webhooks {key}`), and the
  answer's `secret` is null because there is nothing to show once. A key sent for any other
  provider is a 422, so nobody pastes one into a provider that would ignore it. A manifest whose
  `encoding` is not `hex` is refused at parse time rather than being quietly unverifiable.
- **`shared_secret`** — the header must equal the endpoint's secret, compared in constant time. The
  body is **not** covered, so the harness always attaches a warning saying exactly that, and it is
  an error for such a scheme to refuse a changed body (that would mean it was not this scheme).
- **`jws_hs256`** — the header is a compact JWS; Perch verifies it with the secret and then checks
  its `sha256` claim against the body it actually received. A token with no `sha256` claim is
  refused, because one real delivery would otherwise let any body through.

Two smaller manifest fields came out of the same reading, and both are ordinary rather than novel:
`token_header`, because HeyGen wants its key in `X-Api-Key` and nothing else, and
`oauth.authorize_params`, because Google will not issue a refresh token without
`access_type=offline` and Atlassian will not issue a useful one without `audience`. The flow's own
parameters — `state`, `redirect_uri`, `code_challenge`, `client_id`, `response_type`, `scope` — are
ignored if a manifest names them: a connector file is content, and content must not be able to
redirect a person's authorization code somewhere else.

### Consequences
Sixteen of the seventeen connectors now verify what they receive (Railway posts unsigned, and says
so). The harness exercises every scheme, including the asymmetric one, by generating a keypair per
check — so a manifest that describes Ed25519 wrongly fails in CI rather than on the first delivery.

## ADR-0144: A burndown asks about the past, so an item records when it was finished

- Status: accepted
- Date: 2026-09-16
- Task: 3.26

### Context
§4 asks for "cycles with burndown and agent throughput". A burndown is a question about days that
have already happened — how much was left last Tuesday — and §6's `work_items` has no column that
answers it. `updated_at` is the nearest thing and is wrong: fixing a typo in a finished item's title
would move the line, and an item that came back out of `done` would never have been in it.

§4 also asks for sub-items, relations, and saved views, and §6 gives tables for the last two. None of
it says what a sub-item of a sub-item is, or who owns a view.

### Decision
**`work_items.completed_at`**, set when an item reaches `done` or `cancelled` and cleared when it
leaves. The burndown is then counted from the items themselves — no snapshot job, no daily rows,
nothing to backfill — by asking, for each day, which items existed by then and which had been
finished by then. Agent throughput comes from the same pass: an item counts as an agent's when it
was assigned to a bot or had a session, which is the difference this tracker exists to show.

**Closing a cycle moves work rather than finishing it.** `POST /api/cycles/{id}/close` carries
everything unfinished into the cycle you name, or back to no cycle, and hands back the burndown the
cycle ended on. `PATCH` refuses `status: closed` precisely because closing has consequences: a
status somebody can type would quietly leave the work behind.

**Sub-items are one level deep.** A parent may not itself have a parent. §4 draws "parent/sub-items"
and an epic type; an arbitrary tree is not readable at 390 px and turns every list into a question
about depth.

**A view belongs to a workspace and may name a project**, because "everything assigned to me" is not
one repository's question. It has an owner: their own views are theirs to change, and `shared` is
what makes one the team's. Others can read a shared view and not edit it.

**Seven additive bus events** — `cycle.created`, `cycle.updated`, `cycle.closed`, `module.created`,
`module.updated`, `view.saved`, `view.removed` — for the same reason as the merge queue's and race
mode's (ADR-0131, ADR-0132): §4 names the features and not their events, and a board watching a
project needs to know when its cycles move, not only its cards.

## ADR-0145: The description editor arrives with the panel, not with the app

- Status: accepted
- Date: 2026-09-16
- Task: 3.26

### Context
§4 asks for "a Tiptap description" on a work item's detail page. Tiptap and the ProseMirror
packages under it are about 118 KB gzipped — a fifth of everything the app ships — and the first
paint budget (`initialGzipKb`, 180 KB) is the one that matters for how Perch feels.

### Decision
`apps/web/src/work/description.tsx` is loaded with `React.lazy`, from the work item panel, and from
nowhere else. Opening a board does not download an editor; opening an item does, once.

The app-JavaScript budget goes from 600 KB to 700 KB to hold it, and the first-paint budget does
not move (it is at 177 of 180 KB with this change in). That is the same reasoning as ADR-0104: the
app number grows with the number of screens, which is the wrong thing for a budget to fight, while
`initialGzipKb` is what guards the first render.

The document is stored in `work_items.description.doc` beside the plain text in
`description.text`, and both are written on every save. A bot reading a description over the Bot
API, a search index, and a person in the editor then see the same words — and an item whose
description was typed by a bot still opens in the editor.

## ADR-0146: Phase 4's task list, written at the gate rather than waited for

- Status: accepted
- Date: 2026-09-16
- Task: the Phase 3 gate

### Context
`TASKS.md` said Phase 4 would be "written at the Phase 3 gate (spec §10) and reviewed by the human
before starting", the same sentence Phase 3 carried. Phase 3 is now `[x]` from 3.1 to 3.26 and its
exit criterion runs as one Playwright spec.

The maintainer's standing direction for this repository is to keep building and push to `main`
(ADR-0065), and AGENTS.md §1.9 says not to ask the human a question the spec can answer.

### Decision
Phase 4's list is written now, from §10's Phase 4 line, in §11's format: 4.1–4.13, each with its
acceptance in parentheses. The ordering is by dependency rather than by the order §10 names things
— the gateway and its keys first, because budgets, the usage dashboard and the reliability bar are
all about what runs through them; distribution early, because the maintainer's ask for this
repository is that "anyone can download and use" it; the launch bar last, because it measures
everything else.

`docs/phase-3-report.md` is the gate itself: what shipped, the exit criterion and where it runs, the
decisions worth reading, the verification numbers from this environment, and the deviations carried
forward. A human reviewing Phase 4 reads that page and edits `TASKS.md`; nothing here is waiting on
that review to start.

## ADR-0147: What a key may name, and what a brain falls back to

- Status: accepted; amended by ADR-0199 (a key ends when whoever it speaks for leaves) and ADR-0206
  (whose credentials a key reaches, and streams in a chain)
- Date: 2026-09-16
- Task: 4.1

### Context
§6 gives `virtual_keys` seven columns — workspace, subject, key hash, prefix, budget, expiry,
revocation — and `usage_events` eleven. §3.4 asks for "fallback chains" and says nothing about
where a chain is written down. §7.4 says a request's `model` is "a profile name or
`provider/model_id` on the allow-list", where the allow-list is the workspace's.

Two things that the spec asks for have nowhere to live in the spec's own columns.

### Decision
Three columns beyond §6, each earning its place:

- **`virtual_keys.models`** — the brains one key may name, by profile name; empty means the
  workspace's whole allow-list. Without it, every key a workspace mints can spend on its most
  expensive model, and the only way to give a script the cheap one is a second workspace. It
  narrows rather than widens: a key can never name a profile the workspace does not have.
- **`model_profiles.fallbacks`** — the chain, as profile names in order. The profile is the thing a
  caller names, so the profile is where "and if that is down, try these" belongs. A fallback the
  key may not name is skipped, not refused.
- **`usage_events.virtual_key_id`** — which key spent it. §6 has `actor_type`/`actor_id`, and for a
  key that speaks as nobody in particular those say `external` and nothing else. A budget is a
  question about one key, so the ledger has to be able to answer it.

Two smaller shapes, for the same reason:

- A key that is `external` is nobody, so it reaches **workspace credentials only** — the personal
  ones stay personal, because `credentialFor` refuses a user-scoped credential to anyone but its
  owner and a key that is nobody is not its owner.
- On the bus, a `usage.recorded` for an `external` key says `system`: §7.7's actor kinds are the
  four a person can be in a workspace, and the ledger keeps the exact word.

`/v1` is not in the OpenAPI document and its errors are OpenAI's shape rather than §7.8's. The
contract there is somebody else's: a client holding an OpenAI SDK should not have to learn Perch's
error model to read a refusal.

## ADR-0148: One ledger, and the tightest ceiling wins

- Status: accepted; amended by ADR-0206 (what is recorded, and when a budget speaks)
- Date: 2026-09-16
- Task: 4.2

### Context
Before this, three things counted money in three ways: a bot's spend came from its own `bot_runs`
rows, a virtual key's from `usage_events`, and a workspace had no number at all. §10's Phase 4 line
asks for "budgets, usage dashboard", and a dashboard that adds up two tables is a dashboard that
will disagree with itself.

§6 has no `budgets` table. It gives a budget to a virtual key and §5.3 gives one to a bot's spec,
and neither is the ceiling a workspace sets for itself or for one person.

### Decision
**One ledger.** `usage_events` is where every model call lands, whoever made it: the gateway writes
one, and a bot run now writes one too. Budgets, the dashboard, and "what did this work item cost"
all read the same table. A bot's own `dailyUsd` still comes from its runs, because that is a cap on
*its* behaviour rather than a question about the workspace's money.

**A `budgets` table**, with one row per subject: the workspace, a person, or a bot. `subject_id` is
never null — a unique index over a nullable column lets two rows for the same subject exist, and
one subject with two ceilings is a question rather than a rule — so a workspace's own budget names
the workspace.

**Every ceiling applies and the tightest wins.** A spender is checked against all of the budgets
above it, in order, and the first one that is reached is the one said out loud. A warning is about
the next call being close; a stop refuses the next call, never the one in flight. A bot says its
refusal in the thread; `/v1` answers `402`.

**A budget never widens anything.** The bot spec's own caps and `policy.yaml`'s ceilings still
narrow a bot; a workspace budget is another ceiling above them, not a permission.

## ADR-0149: A release signs its checksums, and generates the packaging rather than keeping it

- **Status:** accepted; amended by ADR-0226
- **Date:** 2026-09-16
- **Task:** 4.3 (install anywhere)

### Context
Task 4.3 asks for "a `curl | sh` installer that verifies the release signature" and "a Homebrew
tap, winget manifest, AUR PKGBUILD and nix flake published by the release workflow". Spec §8 names
cosign for the images, and nothing at all for the binaries: a release published `SHA256SUMS` and
left it there, which is a promise only against a corrupted download, not against a swapped one.

Two things were undecided. What a "release signature" over a binary is, given that Perch has no key
to keep and no wish to ask a maintainer to guard one. And where four packaging files live, given
that three of the four registries are repositories this project does not own: `homebrew-perch`,
`microsoft/winget-pkgs`, and the AUR each want a push with credentials the release workflow has no
business holding.

### Decision
**One signature, over the checksum file.** The release workflow signs `SHA256SUMS` with cosign
keyless (Sigstore, the same trust path as the images) and publishes `SHA256SUMS.sig` and
`SHA256SUMS.pem`. Signing one small file rather than five binaries keeps the verification a single
step for every platform, and the checksums already bind every asset. The identity is pinned on the
reader's side: only this repository's `release.yml`, through GitHub's OIDC issuer, counts.

**Checksum always, signature where it can be checked.** `install.sh`, `install.ps1` and
`perch upgrade` refuse outright on a checksum mismatch — that check needs nothing but `sha256sum`.
The signature is verified when cosign is on the machine, and saying "the checksum matched; install
cosign to check the signature too" is more honest than a silent skip. `PERCH_REQUIRE_SIGNATURE=1`
and `perch upgrade --require-signature` turn it into a refusal for machines that want one. Perch
does not ship a Sigstore verifier of its own: reimplementing certificate-transparency checks badly
would be worse than the plain truth that cosign is not installed.

**The packaging is generated at release time, not committed.** `scripts/packaging.ts` reads the
release's own `SHA256SUMS` and writes the Homebrew formula, the three winget files, the AUR
`PKGBUILD` and the nix `flake.nix`; the workflow attaches all six to the release. A committed
manifest carries a checksum for a build that has not happened yet, which is how taps end up
installing yesterday's binary. An asset missing from `SHA256SUMS` fails the generator rather than
writing a blank checksum.

**Pushing to the registries stays a separate, credential-gated step.** The release *publishes* the
manifests; a maintainer (or a later workflow with a tap token) copies them into
`homebrew-perch`, `winget-pkgs` and the AUR. The release workflow keeps `contents: write` on this
repository and nothing else, which is the right blast radius for a workflow that runs on a tag.

**An upgrade replaces the running binary by renaming it.** `perch upgrade` stages the new binary
beside the old one, renames the running one to `perch.old`, moves the new one in, and rolls back if
that fails. A running executable cannot be overwritten on Windows but can be moved, so this is the
one shape that works on all three platforms; it also means a failed upgrade leaves a working Perch.

## ADR-0150: A backup is Perch's own rows, and the key is not in it

- **Status:** accepted
- **Date:** 2026-09-16
- **Task:** 4.4 (backups you can trust)

### Context
Two databases, two obvious backup tools: `pg_dump` for team mode, PGlite's own `dumpDataDir` for a
laptop. Neither restores into the other, so a laptop that grew into a team would find that out on
the day it mattered — and `pg_dump` would mean shipping a Postgres client in the api image, pinned
to the server's major version, for the one job it does.

The rest of the question was where a backup runs and what it carries. `apps/api` never mounts the
Docker socket and never sees the project volumes (spec §1.6, ADR-0067); the supervisor does. And a
backup that includes `PERCH_MASTER_KEY` is a file that decrypts every credential in the instance,
while a backup without it restores every message and leaves every credential shut.

### Decision
**A logical dump, in Perch's own format.** `@perch/db` writes the database as gzipped JSON lines: a
header, then one row per line, table by table, timestamps as ISO strings and `bytea` as base64. The
schema comes back from the migrations the binary already carries, so a restore is "migrate, then
load" — which means a backup restores into a *later* Perch, and a laptop backup restores into
Postgres. `perch backup` writes this beside `pglite.tar.gz` rather than instead of it: the exact
copy is the fastest laptop restore, and the portable one is the one that travels.

**Foreign keys are off for the load** (`session_replication_role = 'replica'`, inside the
transaction). A backup is a set of rows that was already consistent, and some of them — a message
that is its own thread root, a work item that is its own parent's child — cannot be inserted in any
order with the keys on. Ordering the tables would still not fix those.

**The queue is not data.** `jobs` is the one table a backup leaves out: restoring a week-old
`supervisor.ensure` would start work nobody asked for.

**The directory is the record.** No `backups` table: what exists on disk is what can be restored,
and a row claiming otherwise is a second source of truth about the one thing that must be true when
everything else is gone. A half-written backup is deleted rather than left to be the one somebody
restores from.

**Two halves, because of the socket.** The api writes the database, the files and the manifest,
then asks the supervisor — through the queue, over a `backups` volume both mount — for the project
volumes, which it tars and records in the same manifest. Nothing about the api's blast radius
changes.

**The key is fingerprinted, not included.** The manifest carries `sha256("perch-key:" + key)`
truncated to 16 hex characters, so a restore can say plainly whether the key it has is the key
those rows were encrypted with. `PERCH_BACKUP_INCLUDE_KEY=on` puts the key in for operators who
want the backup to be sufficient on its own, and the documentation says what that means. A restore
never replaces the running key: a process that booted with one and quietly decrypted nothing would
look like an empty vault rather than the wrong key.

**A restore refuses a database that has rows** unless it is forced, because a restore on top of
live data is a merge nobody asked for.

**`/api/admin/*` is guarded by the instance's admin account** — the one the setup wizard made —
rather than by a workspace role, because a backup is every workspace at once. Task 4.5 gives the
instance a roster; this is the smallest true rule until then.

## ADR-0151: The route invariant is read, not run, and retention is a setting rather than a column

- **Status:** accepted
- **Date:** 2026-09-16
- **Task:** 4.5 (RBAC and audit hardening)

### Context
Task 4.5 asks for "a test that every route names an action `authorize()` knows". A runtime test
cannot answer that: it would have to call every route, with a caller of every role, and a route
nobody thought to exercise is exactly the route that forgot its check. The handlers also do not all
call `authorize()` directly — sessions reach through `load(c, id, "sessions.read")`, work items
through `reach(...)`, the Bot API through a scope check, and the instance's own endpoints through
an admin guard.

The audit log needed the other half of §7.1 too: filters, an export, and a retention, none of which
§6 gives a column for.

### Decision
**The invariant is a static read.** `apps/api/test/authorized.test.ts` parses every route file: it
finds each `createRoute({...})`, each `app.openapi(route, handler)` body by brace matching, and the
file's own helpers, then marks as authorizing anything that reaches `authorize`, the Bot API's
`enter` (scopes), or the instance `guard` — through up to four levels of delegation. What is left
must be named in an exemption table with its reason, and anything exempt that is not public must
still stand behind `requireUser`. Both halves fail loudly: an exemption for a route that no longer
exists is also an error, so the table cannot rot.

This is a heuristic over source text, and it is worth it: it caught its own removal in review (take
the guard off a handler and the test names it), and the alternative — trusting that a reviewer
notices a missing line — is how this class of bug ships.

**Retention is an instance setting, not a column and not an env var.** `audit.retention_days` lives
in `instance_settings`, 0 meaning forever, changed through `PATCH /api/admin/settings` by the
account the instance was set up with. A prune runs nightly at 04:00 UTC, an hour after the backup
(ADR-0150), so a row that is about to be deleted is in last night's copy first; it deletes in
batches, because a year of an instance's log is not a row count to hold in one transaction.

**The export is capped and defanged.** 10,000 rows, the same filters as the page, and every field
that starts with `=`, `+`, `-` or `@` is written with a leading apostrophe. An audit export is
precisely the file somebody opens in a spreadsheet without thinking about it, and a formula in a
cell is code that ran because of a log entry somebody else wrote.

**The page is capped, not paged.** A hundred rows, and the filters are how you reach further back —
the same shape as the usage dashboard, and one fewer piece of state than a cursor UI. An instance
that wants everything takes the CSV.

## ADR-0152: One file pins the agent CLIs, and the image ships it

- **Status:** accepted
- **Date:** 2026-09-16
- **Task:** 4.6 (official CLIs in the runner image)

### Context
Four official CLIs — Codex, Claude Code, Gemini CLI, OpenCode — and two ACP bridges are what a
session actually runs on. Before this they were fetched by `npx` on first use, from versions pinned
in `apps/runner/src/acp.ts`, which meant the first session on a cold runner paid for a download and
the runner could not say what it had until it had tried.

Pinning them in the Dockerfile would have put the versions in a second place, and a Dockerfile
cannot be read by the runner at run time.

### Decision
**`deploy/agents.json` is the pin**, and the image installs from it: the build reads the file with
`jq` and `npm install -g`s exactly those six packages, then ships the same file at
`/opt/perch/agents.json`. What a runner reports is therefore what was installed, not a guess — and
there is one place to change a version.

**The runner trusts the manifest, but checks PATH.** `capabilities.versions` lists an agent only
when its command is really there, so an image whose install was tampered with, or a manifest copied
somewhere it does not belong, does not produce a version Perch cannot run. A machine with no
manifest — somebody's laptop through `perch runner connect` — asks each CLI for `--version`
instead.

**The CLIs are their own build stage.** `--target agents` stops after the six installs, before
Playwright's Chromium and the Hermes checkout, so CI can build that layer on every push and check
that each CLI reports the version the manifest pins. The full image is still built on a tag, where
it is published.

**The ACP table keeps its npx pins, and a test holds them in step** with the manifest: a machine
without the image fetches the same version the image installed, rather than whatever is newest that
day. A binary on PATH still wins over `npx`, which is what makes a session on the image start
without fetching anything.

**OpenCode is held at `@opencode-ai/sdk`'s version** rather than the newest published: the runner
drives `opencode serve` with that SDK, and a client and a server that move independently is a bug
report waiting to be written.

## ADR-0153: The docs site is generated from the Markdown, and installs on its own

- **Status:** accepted
- **Date:** 2026-09-16
- **Task:** 4.7 (the docs site)

### Context
`docs/` is thirty-eight Markdown files that read well in a pull request and badly in a browser: no
search, no navigation, and links that only work on GitHub. The plan names Astro Starlight for the
site (PERCH-PLAN §"Repo map"), which brings its own dependency tree — about 280 packages.

Two things had to be decided: where those dependencies live, and what the site is generated *from*.

### Decision
**The Markdown stays the source.** `scripts/docs-site.ts` walks `docs/`, works out each file's
route, rewrites the links between pages into routes (and the ones that leave `docs/` into GitHub
blob links), and writes Starlight's content collection and sidebar. Nothing is authored twice: a
contributor edits the Markdown, and the site follows. The page's own `# heading` becomes its title
and its first paragraph its description, so the search results read like the pages do.

**The site installs on its own.** `docs/site` is not a Bun workspace: it has its own
`package.json` and lockfile, and CI installs it in its own job. A workspace would have put Astro in
every `bun install --frozen-lockfile` — including the two Docker images, which copy the workspace
manifests and would then have to carry a docs toolchain they never run.

**The sidebar cannot miss a page, and a broken link cannot ship.** The sidebar is generated from
the files that exist, and a test asserts every page is in it; `checkLinks` resolves every internal
link and every anchor, and both `bun run check` (through `scripts/docs-site.test.ts`) and the CI
job fail on a broken one. That is the task's acceptance, and it is enforced twice on purpose: the
gate catches it before the push, the job catches it if the gate was skipped.

**Search needs no service.** Starlight's Pagefind index is built at build time and served as static
files, which is the only kind of search a static site should have to run.

**A release carries the site.** The release workflow builds it with the version in its title and
attaches `docs-site-<version>.tar.gz`, so every release has the documentation it shipped with.
Publishing to GitHub Pages is one setting and one step away; nothing here assumes it, because a
docs deploy that fails must never fail a release.

## ADR-0154: Starter stacks are files in the build, a dev server is the runner's to hold, and the demo is the real thing

- **Status:** accepted; amended by ADR-0209 (Start refuses a port that is taken, and a starter's port is the first free one)
- **Date:** 2026-09-17
- **Task:** 4.8 (one-click templates, starter stacks and a demo workspace)
- **Spec:** §5.1, §5.6, §7.6, §10's Phase 4 line

### Context
Task 4.8 asks for `templates/` filled in, `perch demo`, and "a template becomes a project with its
preview running, in one click". Perch could already *watch* a port; nothing started one, `templates/`
held only a package name, and a fresh instance was a set of empty states.

### Decision
Four choices.

**A starter stack is TypeScript in `@perch/templates`, not files on disk.** The stacks are string
maps in `templates/src/stacks.ts`: typechecked with everything else, in the binary a stranger
downloads, and with no second packaging step between the repository and a new project. Every
version in them is pinned exactly, for the same reason every other version in this repository is,
and a test asserts it. `GET /api/templates` serves the catalogue; it is the same for every
workspace and every instance, so it is behind `requireUser` with nothing to authorize against —
an exemption in `apps/api/test/authorized.test.ts` with that reason written down.

**A project made from a template is an empty checkout the stack is written into.** `source` gains
a fourth value, `template` (migration 0039 widens the check constraint), and `project.setup` still
runs the `empty` path: the runner is not told about stacks at all. Perch writes the files with
`fs.write` — the same call an upload uses — and then re-reads the `.perch/project.json` the stack
brought with it, so a new project arrives with its run commands and its preview already known. The
alternative, teaching the runner about templates, would have put the catalogue in two places and
made every stack change a runner release.

**A dev server is a process the runner holds, not a command typed into somebody's shell.**
`preview.start`, `preview.stop` and `preview.status` are additive to §7.6, for the same reason
`preview.screenshot` is (ADR-0108): the process belongs on the machine the port is on. The runner
keeps one per project with its log, so Start twice is one dev server and closing the tab is not
none, and a start that never comes up answers with the tail of its own output instead of silence.
Two alternatives were rejected: `exec`, which has a budget and would need a detached-background
shell incantation per platform; and `pty.open`, which under tmux shares one session per person and
directory — typing a command into a shell somebody may be using is not a button. The api never
sends a command: it sends "start it", and the runner runs what `.perch/project.json` already said.
Stopping reads the process tree *before* killing anything, because a shell killed first leaves its
children reparented and unfindable.

**The demo workspace is made through the services, not seeded into the database.** `seedDemo`
creates three channels, two bots from the Forge's own templates and a project from the `bun-api`
stack by calling `createChannel`, `bots.create` and `createProject` — the same paths a person's
clicks take — so nothing in the demo is a fixture that only exists in the demo. It is idempotent:
what is already there is left alone and reported as skipped. It runs behind the setup wizard's
response when `PERCH_DEMO_WORKSPACE` is on (spec §4 "first run"), never in front of it, because a
wizard that hangs for two minutes waiting for a runner is a worse first run than an empty one. And
`perch demo` is laptop mode that sets itself up without a wizard and seeds itself, printing the
account it made: one command from a downloaded binary to a Perch with something in it.

### Consequences
The e2e server sets `PERCH_DEMO_WORKSPACE=false`: every spec asserts what it made itself, and the
seeding has its own test. A stack's `.perch/project.json` is validated by `projectConfigSchema` in
`templates/test/stacks.test.ts`, so a stack that Perch would reject cannot ship. A dev server the
runner holds does not survive the runner restarting — the api can start it again, and a runner that
goes down took the dev server with it either way.

## ADR-0155: The scan that runs when nobody has pushed, one signature over everything, and a drill that is a test

- **Status:** accepted
- **Date:** 2026-09-17
- **Task:** 4.9 (security scanning, SBOMs, signatures, the disclosure drill)
- **Spec:** §8 (CI), §1.6 (the invariants), §9.2 (governance)

### Context
Most of what task 4.9 asks for was already here: Trivy on the api image and the repository on every
push, CodeQL weekly, cosign keyless over `SHA256SUMS`, SPDX SBOMs attached to each image, and an
installer that checks the checksum always and the signature wherever cosign is. Four things were
not, and this session produced the argument for the first of them: a `main` went red on a `sharp`
advisory published *after* the dependency was merged. A per-push scan cannot catch that.

### Decision
**A daily scan, not only a per-push one.** `security.yml` runs Trivy over every lockfile in the
repository and over the published `:latest` images, daily and on demand. The failure mode it covers
is the common one — a dependency that was fine when it was merged. Every scan is `ignore-unfixed`
at CRITICAL and HIGH: an advisory with no fix is not something a bump can answer, and a check that
cannot be made green is a check people learn to ignore.

**The runner image is scanned too.** CI looked only at the api image. The runner is the one that
runs other people's code, so the `agents` layer — which is `base` plus the four CLIs — is scanned
in the job that already builds it, at no extra build cost.

**One signature, over the binaries and the SBOM together.** The binaries had no bill of materials;
only the images did. The release now builds an SPDX SBOM of the source tree with syft, writes it
into `SHA256SUMS` beside the binaries, and signs that one file. A separate signature per artifact
would have been more machinery for less: this way a tampered SBOM fails exactly the check a
tampered binary fails, and the installer needed no change at all.

**The drill is a test, not a page.** A written procedure nobody walks decays silently. Everything in
`docs/security.md` that can be checked without an actual vulnerability is checked by
`scripts/disclosure-drill.ts`, and `scripts/disclosure-drill.test.ts` runs the same steps on every
`bun run check` — each negative case breaking exactly one thing and asserting exactly one step goes
red, so a case that broke the fixture instead cannot pass. What the script cannot check is the human
half: that somebody reads the mailbox. `docs/security.md` names the owner, the cadence, and the date
the fork rehearsal was last run, and the drill fails if that date is missing.

### Consequences
A new advisory turns `security.yml` red within a day rather than waiting for a push, which is how
the `sharp` finding should have arrived. Removing the signature, the SBOM, the scans or either
tamper test now fails the local gate rather than a future disclosure. The scheduled run costs two
short jobs a day; a fork with no published image scans what it has and says so rather than failing.

## ADR-0156: The reliability bar is three drills with numbers, and the chaos drill is the one that found a bug

- **Status:** accepted
- **Date:** 2026-09-17
- **Task:** 4.10 (load, upgrade and chaos tests with published targets)
- **Spec:** §10's Phase 4 line, §3.3 (sessions), §8 (CI)

### Context
"A hundred sessions at once, an upgrade with no data loss, a runner killed mid-turn recovering" is
three different questions, and each of them can be answered with a number or with a shrug. The
repository already had budgets for the bundle and the WS envelope (`scripts/perf-budget.ts`); this
is the same idea for the parts that are not bytes.

### Decision
**The engine is in-process for the load drill.** What "a hundred sessions" measures is Perch under
concurrency — the api, the database, the bus, the session service, the WS fan-out. A hundred real
agent CLIs would measure somebody else's startup time on a two-core runner and tell us nothing
about Perch. The chaos drill uses a real agent process, because there the process *is* the subject.

**Open latency is measured after the wave, not inside it.** A hundred opens fired in the same
millisecond queue behind each other by definition; a p95 over that sample is a number about
arithmetic. The drill measures the wave as a whole (7.3 s for a hundred) and then opens ten more
sessions one at a time while the hundred are held (16 ms p50, 40 ms p95) — which is what the next
person through the door actually feels, and the number worth defending.

**The targets have room.** They are set where a slower machine still passes and a regression still
fails. A target nobody can keep green gets deleted; a target that only fails on the fastest machine
in the fleet never fires.

**The bar runs twice, at two sizes.** `bun run reliability` is the published bar and a CI job on
every push. `bun run check` runs the same drills at twelve sessions, so the gate catches a
regression before the push rather than after it.

**`migrateTo` is a new export on `@perch/db`.** The upgrade drill needs a database at an older
schema, and reaching into drizzle's internals from a drill would have been worse than one documented
function that nothing in the product calls.

### Consequences
The chaos drill found a real defect on its first honest run: a session whose runner died stayed
`running` for ever. The silence watchdog cancelled the round by asking the engine to stop — and an
engine whose runner is gone cannot be asked anything, so the round iterated on a stream that would
never produce another event. `armSilence` now arms a second, shorter timer after the cancel, and
`abandon()` ends the round from Perch's side: the transcript gets an error event, the session says
"the agent stopped answering and its runner could not be reached", and the next turn can start. The
drill measures eight seconds from the kill, which is the silence window plus that grace.

The first version of the chaos drill passed for the wrong reason — the session had errored before
anything was killed, because it defaulted to an engine with no server behind it. The drill now
asserts the turn *was* running before the machine disappeared, which is why the defect surfaced at
all. A drill that cannot fail is not a drill.

## ADR-0157: The accessibility bar is a sweep that cannot miss a route, and two real defects it found

**Status:** accepted · **Task:** 4.11 · **Spec:** §1.7, §4

Task 4.11 asks for axe on every screen at 390 px and 1440 px, keyboard-only walkthroughs, focus
order and live regions. Three choices were not in the spec.

**The sweep is one signed-in session, and a unit test keeps its list honest.** Running axe per
screen in the spec that happens to test that screen leaves the screens nobody is testing this week.
`e2e/a11y.e2e.ts` instead signs up once, makes a channel and a project so the two detail routes have
something on them, walks every route in turn, then clears its cookies and walks the signed-out ones.
The risk in a hand-written list is that it goes stale, so `apps/web/test/screens.test.ts` reads the
spec as text and asserts every file under `apps/web/src/routes/**` is either in `SCREENS` or in
`NOT_SCREENS` with a reason longer than a shrug — and that nothing is in both, and that no entry
names a route that no longer exists. A route added next year is audited without anybody remembering.
Both viewports come free: `playwright.config.ts` already runs every spec as `desktop` and `mobile`.

**Arrow keys belong to the tab, not to the built-in button.** The rail is a tablist with a roving
tabindex — correct, and it means Tab reaches exactly one of the six modes. The arrow handling lived
on `Rail`'s own `<button>`, so an app that passes `renderTab` (which `apps/web` does, to render each
mode as a router `Link`) got tabs with no arrow keys: a keyboard could not change mode in Perch at
all. The handler now travels on `RailTabProps`, so every rendering gets it, and it covers Home and
End as well as the arrows. Moving focus selects — automatic activation — because each mode is a
route and arriving on it is the point of moving. `railStep` is exported and unit-tested; the link
rendering, which is the one that was broken, is covered by `packages/ui/src/shell/rail.ct.tsx`.

**The command palette remembers where focus was, rather than asking Radix.** There is no
`Dialog.Trigger` in this composition — ⌘K opens it, and so do buttons all over the app — so Radix's
own restore has nothing to restore to and focus lands on `<body>`, where the next Tab starts the
document over. The palette now listens for `focusin` while it is closed and keeps the last element
that was not inside a dialog; on a close it puts focus back once the unmount has settled (100 ms,
deliberately late: the dialog's own focus handling on the way out is finished, not fought). When
nothing had focus, `<main>` gets `tabindex="-1"` and takes it.

**What the sweep found.** Two real defects, both fixed here: the Work board's column strip scrolled
without being focusable (axe `scrollable-region-focusable`, so a keyboard could not scroll what a
thumb could), and the palette focus loss above. The rail defect came out of the keyboard walkthrough
rather than axe — axe cannot tell that a correct tablist has no way to move between its tabs, which
is the argument for a walkthrough with no `.click()` in it alongside the automated audit.

**Alternatives considered.** A per-screen axe assertion in every spec (rejected: that is what we
had, and it leaves gaps). `jest-axe` over rendered components instead of a browser (rejected:
contrast, focus order and scroll containers need a real layout). Manual activation on the rail —
arrows move focus, Enter selects (rejected: with routed tabs it means two keys for every mode change
and a focused tab that disagrees with the page; automatic activation is the ARIA pattern's own
recommendation when switching is cheap).

## ADR-0158: The Hub v1 indexes the build, not the internet

**Status:** accepted · **Task:** 4.12 · **Spec:** §10 Phase 4 ("Hub v1"), §5.3, §5.5

The task asks for "an index of connectors, bots, skills and templates, installable from inside
Perch". It does not say where the index comes from, and that is the decision.

**v1 indexes this build.** `packages/hub` reads `connectors/` (the manifests), `@perch/bots`
(the Forge's templates and the skills they carry) and `@perch/templates` (the starter stacks) — the
three places those things already live — and turns them into one shape with one Install. There is no
registry to fetch, no manifest to verify, no publisher to trust and nothing that can change between
the moment somebody reads a row and the moment they press it: everything offered came out of the
same commit as the Perch offering it. Upgrading Perch is what changes what the Hub has.

The alternative — a remote index — is the thing the spec calls the Hub *marketplace* and puts in
"Later", and it is a supply chain: it needs signing, provenance, revocation, a review posture and a
story for what happens when a listed bot turns hostile. Shipping half of that behind an Install
button would be worse than shipping none of it, so v1 ships none of it and says so on the page.

**Four kinds, four different meanings of Install.** A bot is created, a project is created from a
stack, a skill is added to a bot that already exists. A *connection* cannot be installed by a
server at all — it is an OAuth round trip or a pasted token, and both need the person — so its
install returns `installed: false` and the URL of the Connections card, and the row says
"Opens the Connections card for this provider" before it is pressed. An Install button that quietly
did nothing, or that claimed to have connected something it had not, would be the worst of the
options; sending somebody to the right screen is the honest one.

**No new permissions.** Installing from the Hub is authorized as the thing it does: `bots.write`
for a bot or a skill, `projects.create` for a template, `connections.read` for the connector
redirect. The Hub is a front door, not a capability — there is deliberately no `hub.install`
action, because a Hub install that could do something the equivalent screen could not is a way
around the policy rather than a feature.

**Installing twice is not an error.** A handle that is taken, a skill a bot already has: the Hub
reports `installed: false` with a sentence saying so. The alternative (a 409) makes the common case
— two people pressing the same button, or one person pressing it twice — look like a failure.

**The index is sorted and cached in the process.** The sources are compiled in, so the answer cannot
change while the server is up; the page does not sort, and the counts in the filter row are the
index's rather than the current filter's, so narrowing never makes it look like things disappeared.

## ADR-0159: The launch bar is four numbers, each asserted where it is measured

**Status:** accepted · **Task:** 4.13 · **Spec:** §2 (Phase 4 exit), §8 (CI)

Phase 4's exit criterion is a promise about a stranger's first ten minutes. Task 4.13 asks for the
two ways in to be green in CI and for time-to-first-agent-PR to be measured. Three choices.

**The budgets live in one file; the assertions live where the paths run.** `scripts/launch-bar.ts`
holds the table — the leg, what it times, what it costs, and where it is proved — and exports
`within(id, ms)`, which the compose smoke, the installer test, the laptop-boot test and the Phase 4
spec each call at the end of the thing they already do. The alternative, a reporting job that
collects numbers from the others and judges them at the end, needs artifact plumbing between jobs
and puts the failure a long way from its cause. This way a regression fails the job that caused it,
with the number in the log; the aggregate view (`bun run launch`) is a convenience rather than the
mechanism. A leg nobody measured in a given run is reported as unproved rather than as a pass,
which is the distinction that makes the aggregate honest.

**Ten minutes belongs to the loop, and the ways in are budgeted inside it.** The spec's number is
for arriving at a pull request. `compose-up` gets ten minutes of its own and `curl-sh` five,
deliberately loose: they run on whatever CI runner and whatever network the day provides, and a bar
that goes red because GitHub's cache was cold teaches nobody anything. The tight number is on
`first-agent-pr`, which is the part Perch controls end to end.

**The Phase 4 spec starts where a stranger starts, and takes no shortcuts.** It opens `/sign-up` on
an instance somebody else stood up and stops when the PR is open, driving every step through the
screen a person would use — welcome, Hub, Connections, clone, session, permission prompt, diff, Git
panel — at a 390 px viewport, because a stranger's first ten minutes with anything are increasingly
spent on a phone. Seeding a workspace or calling the API to skip the middle would measure a
different thing than the one the criterion is about. It runs as its own Playwright project
(`phase4`) on its own stand-in GitHub, so it cannot see the other phases' work.

**What this does not measure.** The criterion's other two clauses — "a T3 Code user joins with
`perch runner connect` in under five minutes" and "first external contributor merged" — are not on
the bar. The first is `perch runner connect`, which task 1.3 covers and which is bounded by a
person's typing rather than by Perch; the second is a fact about the world that no test can assert.
Putting either on the bar would make it a thing that is edited to stay green.

## ADR-0160: Every child of the runner starts from a blanked environment

**Status:** accepted · **Task:** code audit (AGENTS.md §1.6) · **Spec:** §1.6, §7.6

ADR-0073 gave a terminal's shell the runner's environment with every `PERCH_*` variable blanked,
so the connect token (and in laptop mode the master key and the session secret) never reaches a
shell or anything started from one. Sessions got the same through `shellEnv` when engines arrived.
Nothing else did. An audit found `exec` spreading `process.env` into every project command, the
dev server (`preview.start`) and `postCreateCommand` doing the same, `mcp.spawn` starting a
project's MCP server with no environment at all (which inherits the runner's whole), and git's
`cloneEnv` stripping the host's askpass and config overrides while passing `PERCH_RUNNER_TOKEN`
straight through — to a repository's own hooks, which git runs with its environment. Each of these
runs code the project chose, so each was a way for a repository to read the token that lets it
speak to the api as the runner.

**One helper, every child.** `childEnv(base, extra)` in `apps/runner/src/env.ts` is the runner's
environment with every `PERCH_*` variable blanked, plus what the caller sets on purpose; `shellEnv`
is built on it, and every process the runner starts — `exec`, previews, `postCreateCommand`, MCP
servers, git (through `cloneEnv` and every `simpleGit`), agent version probes, ripgrep, the
screenshot browser, even `pgrep` and `taskkill` — is given it. The alternative, blanking only the
children that run project code, would mean deciding per call site which ones those are, and being
wrong once; the uniform rule costs nothing and is checkable. It is checked: `env.test.ts` reads
`apps/runner/src` and fails on any `Bun.spawn`, `spawn` or `simpleGit` call that is not given an
environment, and on any spread of `process.env` outside `env.ts`.

**Blanked, not dropped, and `extra` is applied as given.** The same reason as ADR-0073 (the PTY
layer merges the real environment underneath), and one rule for every child rather than two. A
caller's `extra` is not filtered: git's credential helper is fed through `PERCH_GIT_USERNAME` and
`PERCH_GIT_SECRET` on purpose, and a helper that quietly dropped them would break every token clone
in a way no test of the helper alone would show. A project's own environment (task 2.13) arrives
on `preview.start` as `params.env` and is applied the same way, which is what it was before.

**What this is not.** It is not a sandbox: a project's command still runs as the runner's user,
with its files and its network. §1.6 is about credentials, and this closes the credential the
runner itself holds; the ones it is handed for a session (a brain's key, a project's secrets) are
already scoped to that session by `envOf` and never enter `process.env`.

## ADR-0161: One OpenCode server per project directory and environment

**Status:** accepted · **Task:** code audit (AGENTS.md §1.6) · **Spec:** §3.3 (opencode), §1.6

ADR-0086 chose one `opencode serve` per project directory, started on first use and reaped when
idle. The audit found what that key leaves out: the server reads its provider credentials from its
environment once, at start, and the environment it was started with is the first session's — that
person's `HOME` and `PERCH_USER` from `shellEnv`, and that brain's key from `brains.engineEnv`.
Every later session in the same directory, whoever opened it and whatever brain they chose, ran on
that process, so the second person on a project spent the first person's key. §1.6: personal
credentials are user-scoped and never proxied.

**The key is the directory and the environment.** `serverKey(cwd, env, external)` hashes the
sorted environment (never the values into the key itself) and joins it to the directory; two
people, or one person with two brains, are two servers, and the same person with the same brain
is one. Keying by user id alone was the obvious alternative and is wrong in a smaller way: one
person switching brains mid-project would keep the first brain's key. The cost is one more
`opencode serve` process per distinct environment on a busy project, reaped on the same idle rule
as before.

**A server named by the environment is one per directory.** `PERCH_OPENCODE_URL` names a process
this runner did not start and cannot give an environment to; its credentials are its operator's,
which is the shared case §1.6 allows for API keys and local models, and the runner keys it by
directory as before.

## ADR-0162: An api token's workspace is a membership, checked when it is made and every time it is used

**Status:** accepted; amended by ADR-0172 (the narrowing now also holds on routes without `authorize()`) · **Task:** code audit (AGENTS.md §1.6, §5) · **Spec:** §6 (`api_tokens.workspace_id`), §7.1, §7.5

`api_tokens.workspace_id` was the caller's word: `POST /api/me/tokens` stored whatever was sent,
and the MCP routes — `/mcp/perch` and `/mcp/{connectionId}` — took that stored id as the workspace
the token may act in, because on those routes there is no `{ws}` in the path to authorize against.
Nothing looked the membership up, so a token could name a workspace its owner had never been in
and reach that workspace's shared connections. On REST the same token was accepted in every
workspace its owner belonged to, which is the opposite mistake.

**The binding is a membership.** Making a token for a workspace needs a membership in it (403
otherwise, naming the workspace). Using it on the MCP routes checks the membership again, so
leaving a workspace ends every token bound to it, whether or not anybody remembered to revoke
them. On REST a bound token is narrowed to its workspace: `authorize()` answers every other
workspace with the same 404 a non-member gets, so a bound token cannot even list the other
workspaces its owner is in. A token made with no workspace is as wide as its owner, as before,
and is what the CLI and SDKs use.

**Why not narrow at the door.** The middleware could refuse a bound token outside its workspace,
but the workspace is in the path only on `/api/workspaces/{ws}/…` routes; `authorize()` is where
every handler already resolves the workspace a resource belongs to (AGENTS.md §5), so that is the
one place the check cannot be forgotten.

## ADR-0163: A runner call waits as long as its work, and a reconnect keeps the newer registration

**Status:** accepted; amended by ADR-0216 (an answer after a reconnect) · **Task:** code audit (lifecycle lens) · **Spec:** §3.2, §7.6; ADR-0066, ADR-0069, ADR-0131

Two things the audit found in the runner channel, both of the kind that only show on a real
socket, which is why the in-process runner of laptop mode and of most tests never met them.

**The wait is the work's.** `WsRunnerLink.call` rejected every RPC after one fixed
`requestTimeoutMs` (30 s), whatever it was: a `project.setup` awaiting a clone and a
`postCreateCommand` the runner gives ten minutes each, an `exec` carrying a fifteen-minute budget
for a queue's checks. On a hosted or local runner the api gave up and marked the project error or
the check failed while the runner went on working. `RunnerLink.call` takes an optional
`{ timeoutMs }` (an additive change to the §7.6-adjacent contract in `packages/events`), and
`runnerCall` sizes it: the params' own `timeout` plus thirty seconds of room to answer when there
is one, a known length for `project.setup`, the link's default for everything else. The default
stays short on purpose — a `ports.list` that takes thirty seconds is a runner that is gone — and
the alternative, one long default for everything, would have every dead-runner detection wait
twenty minutes.

**A reconnect keeps the newer link.** The registry attached a runner by id, overwriting whatever
was there, and a socket's teardown detached by id — so a runner that reconnected while the api
still held its previous socket had its new registration removed and closed by the old socket's
teardown, and was marked offline while online. `attach` now closes the previous link for the same
id first, `detach(id, only)` removes an entry only when it is still the link asking, and a
teardown that finds a newer registration under its runner id says so in the log and writes
nothing. The stream hub, on the same lens, now rejects what was still waiting when it closes
rather than leaving a `pty.open` or `mcp.spawn` handler pending past the shutdown.

## ADR-0164: What a caller sends is a value on the runner's argv, never an option

**Status:** accepted · **Task:** code audit (runner lens) · **Spec:** §1.6, §5.7, §7.6

The runner builds command lines for ripgrep and git from what the api sends, and the api sends
what a person or an agent typed: a search query, a branch name, a ref, a path. Each of those went
onto argv as a bare argument, so a value beginning with a dash was read by the program as one of
its own options — with the effects those options have, from a diff written to a path of the
caller's choosing to a checkout that resets the working tree — and a branch value with refspec
syntax reached `git push` as a refspec, past the policy that only ever saw a name. The policy
engine (§5.7) checks the intent the api states; it cannot see an option hiding in a value.

**Every caller value is passed as a value.** The search query is the value of `--regexp`
(with `--fixed-strings` for a literal), the glob the value of `--glob`; git is told where its
options end (`--end-of-options`) before any ref, and given `--` before any path. A branch name is
validated against one rule that lives with the protocol (`BRANCH_NAME` in `packages/events`,
applied in the schema and again where argv is built): what `git check-ref-format --branch` accepts
minus anything that could read as an option or a refspec, so the runner refuses `-f`, `--force`,
`+HEAD:refs/heads/main` and the like before git sees them, and a push names its refspec in full
(`refs/heads/<branch>:refs/heads/<branch>`).

**A path stays inside the project on disk, not only as written.** `resolveInside` compared strings
and followed nothing, so a link inside the project — committed in a repository, or made from a
shell — could point a read or a write outside it, or a write at `.git` past the read-only rule. It
now resolves both sides and refuses a target whose real path leaves the project; a write refuses
any link on the way at all (the read-only paths are named in the policy by where they are, and a
write through a link is a write somewhere else).

**Two small ones on the same files.** A read takes at most the cap from disk rather than reading
the whole file and then cutting; a write lands whole or not at all (written beside the target and
renamed over it, with a plain write as the fallback where a rename is refused).

## ADR-0165: What must not be left running, growing, or waiting for ever

**Status:** accepted · **Task:** code audit (lifecycle and sql lenses) · **Spec:** §3.2, §5.6, §7, ADR-0069, ADR-0074, ADR-0131, ADR-0132

Ten findings with one shape: a state machine that could stick, a map that could only grow, or a
decision that could be made twice. Each is a small change; they are recorded together because
the rule behind them is one rule.

**A round is claimed before the first await.** `sendTurn` checked `rounds` and registered the
round several awaits later (ADR-0074's "one round per session, 409 otherwise" was true only for
turns that did not arrive together); a `starting` set is claimed synchronously and released when
the round is registered or the setup fails. A failure before the round's own try/catch (reading
the project) ends the round it never began instead of leaving the session "running". Shutdown
clears the give-up timers as well as the silence timers, and a session that ends drops its engine
handle, its redaction list (which holds secret values) and any unanswered permission.

**A landing is a lease.** ADR-0131 made the claim the lock; nothing released it if the process
died. On each pump, entries "landing" since longer than the checks' budget plus five minutes are
failed with the reason, and the queue moves on. Five minutes over the budget rather than a
heartbeat: a check that runs to its limit is the slowest honest case, and a heartbeat is a second
mechanism to keep alive.

**A race is decided once.** Two entrants finishing in the same moment both saw no runner left and
both decided; the transition running → decided is one conditional update (`claimDecision`), and
the loser of it does nothing.

**Memory has a bound.** The worker's sleep removed no abort listener (one closure per poll, for
the life of the process); it does now. The bus kept a replay buffer per topic for ever, one per
session; it keeps at most `maxTopics` (5000), forgetting the topic nobody listens to whose last
event is oldest — a client resuming one gets `unknown_topic` and refetches, which the WS protocol
already handles.

**A restart settles what it interrupted.** Project setup runs in-process (ADR-0069), so a restart
mid-setup left the row pending or setting_up for ever, refusing every later call; at boot such
rows are marked error with the reason. The supervisor refreshes `last_seen_at` when it starts a
container, so the idle sweep's "offline and not seen for idleMinutes" does not describe a runner
that was started thirty seconds ago and has not registered yet.

**Two on the database.** The backup dump paged every table with LIMIT/OFFSET and no ORDER BY —
Postgres owes no stable order across two such reads (synchronized sequential scans, parallel
workers), so a page could repeat or skip rows; pages are walked in primary-key order, and every
backed-up table has one (asserted). File-name search handed the person's text to `ilike` unescaped,
so `%` and `_` were wildcards; they are the characters, as they already were on the board.

## ADR-0166: A dependency is declared where it is used, and every pin is one Renovate can see

**Status:** accepted · **Task:** code audit (dependencies and types lenses) · **Spec:** §1.3, §2, §7.3, §7.5, §7.6, ADR-0020, ADR-0021, ADR-0058

Eleven findings about what the repository declares and what the code assumes of what arrives. Each
is small; the rules behind them are three.

**A `package.json` names what its package imports, and nothing else.** `apps/runner` declared
`@playwright/mcp` and never imported it: the command an operator sets in `PERCH_PLAYWRIGHT_MCP` is
spawned as given (task 3.21), so the pin was weight in the image and a version nobody ran.
`packages/engines` still declared the ACP and OpenCode SDKs and zod from before the adapters moved
into the runner. The api's auth test imported `oauth2-mock-server`, and the repository scripts `yaml`
and `@playwright/test`, through the root's install; each workspace now declares its own, at the same
pin. `packages/ui` gave its peers a range where the invariant test read only `dependencies` and
`devDependencies`; the peers are exact and the invariant reads them (the package is private, so an
exact peer costs no consumer anything). `bun.lock` still carried the workspace versions from before
v0.3.0, which `--frozen-lockfile` does not compare for workspace packages; it is refreshed. The web
app's tests sat outside every tsconfig, so `bun run typecheck` never read them; `apps/web/test/tsconfig.json`
brings them in with Bun's types beside Vite's.

**Every pin is one Renovate can see.** Renovate's own managers read `package.json`, `FROM` lines and
workflow actions; the agent CLIs in `deploy/agents.json` and the Bun, Playwright and Hermes versions
the runner image is built with were pins nothing watched. Regex managers cover them: npm for the CLIs
and for Playwright, GitHub releases for Bun, GitHub tags for Hermes (in the Dockerfile and in
`apps/runner/src/hermes.ts`: one dependency in two files, one PR). Two pairs are grouped so a PR never
moves one without the other: OpenCode's SDK and binary (the client and the server it drives move
together, task 1.10), and Playwright's test runner and the image's browser build (ADR-0020).

**What arrives is checked at the boundary, in the shape the boundary declares.** Four sites cast the
runner's answers to hand-written types (`git.push`, `git.branch`, `fs.list`, `fs.read`) where the
schemas in `@perch/events` already say what an answer is; they parse now, as the element editor and
the merge queue did. `/mcp/{id}` handed its path parameter to the database, which refuses a value that
is not a uuid with an error the route turned into a 500; an id of another shape is `not_found`, after
the token check, so a caller without a token still meets the challenge. A tunnel head's `status` and
`headers` reached `new Response(…)` unchecked, which throws on a status outside 200–599 and on a
header entry that is not a pair of strings; the decoder answers null for those and the tunnel drops
the frame, as it drops every frame it cannot read. The bot SDK parsed every body with `JSON.parse`,
so a proxy's HTML error page in front of Perch surfaced as a `SyntaxError` carrying no status; it is a
`PerchBotError` with the status and the code `bad_response` (a code of the SDK's, not the wire's:
the wire never answered).

**Consequences.** The runner image loses a package it never ran. A test or script that imports a new
package declares it in its own workspace. The repository invariant fails on a peer range. Renovate
opens pull requests for the image's build arguments and the agent manifest, grouped as above.

## ADR-0167: The pane's feed is a thing of its own, a table is drawn a page at a time, and a string is never a literal

**Status:** accepted · **Task:** code audit (UI lens) · **Spec:** §1.7, §4, §5.1, §9.1, ADR-0085, ADR-0113

Six findings on the web app, under three rules.

**The session pane's feed is pure of React.** `useTranscript` kept its replay and its in-flight
fetch in refs inside the hook, and a switch between sessions with a replay still on its way did two
wrong things: the old session's rows merged into the new session's records once they arrived, and
the new session's own replay was skipped, because the hook's "one fetch at a time" mark still
pointed at the old one (whose `finally` then cleared whichever mark was current). `TranscriptFeed`
(`apps/web/src/code/transcript-feed.ts`) holds the records, the last seq, the in-flight replay and a
generation number; a switch bumps the generation and drops the mark, and a replay that comes back
under an older generation lands nowhere. The hook is the thin React shell over it. The feed has unit
tests for exactly those cases, which the hook could not have: `bun test` here has no DOM. The channel
transcript's socket effect had no dependency list, so every render re-subscribed to the workspace
topic; it subscribes once per channel and reads the latest `invalidate` through a ref.

**A list in the page's own scroller is capped too.** The perf audit's net (ADR-0113) catches a file
with its own scroll container and a `.map(`; the sidebar's Projects section, the Projects table and
the members table render into the page's scroller, were not caught, and drew every row. The sidebar
draws thirty projects and a link to the table (the cap the channels section already has); the two
tables draw a page of a hundred rows and a page more per ask (`shownRows` in
`apps/web/src/lib/paged.ts`). All three are in the register with their caps as proof. A table stays
a table: windowing its rows through the virtual list would drop the semantics a screen reader and
the tests rely on, and a hundred rows is a DOM a phone draws without noticing.

**A user-facing string is never a literal.** Two placeholders and a checkbox's label were written in
the markup; they go through `t()` now, and `apps/web/test/strings.test.ts` fails on the next
`placeholder="…"` or `aria-label="…"` literal under `apps/web/src` or `packages/ui/src` (demos
excepted; a `${…}` selector inside a template string is not a label).

**Consequences.** Switching sessions mid-replay shows the right transcript; a workspace with many
projects or members loads a page rather than everything; a new literal string fails the unit tests
rather than a review.

## ADR-0168: One test process per workspace, binaries verified into the image, and a memory that forgets

**Status:** accepted · **Task:** code audit, last mile · **Spec:** §1.3, §8, §9, ADR-0058, ADR-0165

**One `bun test` process per workspace.** `bun test` at the root ran every file in one process,
which held every PGlite instance the api's tests had booted until, once, a db test late in the run
could not get memory (run 35637484106). `bun run test` is now `scripts/test-workspaces.ts`: the
workspaces in the order the root `package.json` names them, each in its own `bun test`, sequential,
with the failing workspaces named at the end. A repository invariant walks every test file and
fails if one is outside a workspace the runner visits, so nothing is skipped by the split. The
ceiling is what changed, not the clock; and a workspace's tests still run directly with `bun test
<path>`. Turborepo was the other route and was not taken: its strict environment filtering would
have had to be opened for every variable a test keys off, and a variable missed is a test that
silently skips.

**Amended 2026-12-28: and one per 30 files where a workspace has more.** The api's own process ran out of
memory in the same way, a hundred files and as many databases later (run 52256264612, green on the same
commit an hour before). `runsOf` splits a workspace's files in order, and `repo-invariants.test.ts` holds it to
every file, once.

**Third-party binaries come from their releases, verified.** The runner image ran `curl | bash`
for Bun and `curl | sh` for uv, at pinned versions but through scripts fetched from a second origin
and executed unread. Both now come from their GitHub releases the way Node already came from
nodejs.org: the archive and the checksum file are downloaded, `sha256sum -c` gates the unpack, and
the binaries land where the scripts used to put them (`/opt/bun/bin`, `/opt/uv`). This proves the
transfer and pins the bytes to the release; it does not prove who cut the release. Signature
verification (Bun and Node publish signed checksum files; uv publishes attestations) is the next
step and is left open in `docs/handoff.md`.

**A memory that forgets.** The background service remembered the last state it woke a phone about
for every session, for the life of the process. It is `WakeMemory` now: the same once-per-state
rule, bounded to ten thousand sessions, with the oldest forgotten first and an active session moved
to the young end when its state changes. A session forgotten and then woken again in the same state
wakes the phone once more, which is the right side to err on.

**A committed gate.** Every session so far rebuilt the same shell script to run CI's steps locally
in CI's order. `scripts/gate.sh` (`bun run gate`) is that script, with the Playwright browser
detection the sandbox needs and a red/green summary at the end.

## ADR-0169: A fresh preview ticket is not a reason to navigate

**Status:** accepted · **Task:** code audit, last mile (found by the gate) · **Spec:** §5.6, ADR-0084

The last-mile gate's preview spec failed once under load and passed alone. Its trace told the
story before the code did: the preview's document loaded once, a new HMR socket opened every four
seconds for a minute, and `#app` was never found. Four seconds is the ports poll. Every poll mints
a member ticket for the preview's own origin (ADR-0084), the ticket carries `exp: now + 15 min`,
so every poll's ticket is a different string; the pane put the ticket on the iframe's URL, and a
new URL is a navigation. The Preview tab has been reloading its page every four seconds since
task 1.18, keeping neither scroll nor state, and "hot reload" was a reload. On a quiet machine each
load finished inside the interval and nobody saw it; under load a load outran the next one, and
the page never finished.

**Decision.** The ticket is read through a ref, and the iframe's URL is computed when the pane
opens a port, a path or a reload (the `nonce`), and when a ticket first arrives; a poll's fresh
ticket changes nothing on screen. The ticket in the URL is the one current at that moment; a
reload after the ticket's fifteen minutes takes a fresh one because the reload is in the URL's
inputs. The e2e spec counts the preview frame's navigations and asserts none across two poll
intervals after the HMR edit, so the spec now tells a hot reload from a reload, which it could not.

**Consequences.** A preview keeps its state between polls; HMR is meaningful; the tell for the
next bug of this shape is in `docs/handoff.md`: read the trace before calling an e2e failure a
flake.

## ADR-0170: The runner image's third-party binaries are verified by signature

**Status:** accepted · **Task:** code review, image supply chain · **Spec:** §1.3, §8, ADR-0168

ADR-0168 left the runner image checking Bun, Node and uv against checksums published beside the
downloads, which proves the transfer and not who cut the release. Each now arrives through its
maker's own verification. **Bun** is copied out of `oven/bun:${BUN_VERSION}`, whose build checks
Bun's release against the GPG key Bun pins in its own Dockerfile; **uv** is copied out of
`ghcr.io/astral-sh/uv:${UV_VERSION}`, the install uv's documentation gives for images. Neither is
downloaded in our Dockerfile any more, so neither is checked twice or by a weaker rule. **Node** is
still the official tarball, but its `SHASUMS256.txt.asc` is checked with `gpgv` against the keyring
in `nodejs/release-keys` at a pinned commit (`NODE_KEYS_COMMIT`) before the tarball is checked
against the checksums. A release signed by a key newer than that commit fails the build; the fix is
to move the commit forward, which a Renovate `git-refs` manager does, beside new managers for
`UV_VERSION` (docker) and `NODE_VERSION` (node-version). `scripts/dockerfiles.test.ts` fails if a
Dockerfile pipes a download into a shell, if Node's signature check goes, or if Bun or uv is
downloaded again.

**Consequences.** The image trusts Docker Hub's `oven/bun` and GHCR's `astral-sh/uv` as publishers
(as the api image already trusts `oven/bun`), and GitHub's raw content for Node's keyring at a
commit that cannot change under us.

## ADR-0171: A hosted runner keeps workspaces, members, and the runner itself apart

**Status:** accepted; amended by ADR-0200 (the api names the hosts a token is for; paths a member can swap) and ADR-0216 (what a clone with a credential brings is the member's) · **Task:** code review, runner isolation · **Spec:** §1.6, §3.1, §3.2, §7.6, ADR-0067, ADR-0160

**Context.** A review confirmed that "one container per workspace" did not keep anything apart. The
supervisor gave every workspace's container the whole homes volume and the whole projects volume, so
a member of workspace A could read and write workspace B's projects and every user's home. Inside a
container, the runner agent and everything it started ran as one uid, so any child could read the
agent's connect token out of `/proc/1/environ` (ADR-0160 blanked it only in the children's own
environment) and members of a workspace could read each other's homes, where personal CLI logins
live (§1.6: personal subscription credentials are user-scoped). A replaced container's token stayed
valid for thirty days. Under tmux, every shell started from the environment of whoever had started
the tmux server. And git holding a connection token ran the repository's hooks, asked the
repository's credential helpers, and answered any host that asked for the token.

**1. A workspace's container mounts its own directory of each volume.** In docker mode the
supervisor mounts `<workspace>/` of the homes volume at `/data/homes` and `<workspace>/` of the
projects volume at `/data/projects/<workspace>`, so every path inside the runner
(`/data/homes/<user>`, `/data/projects/<workspace>/<project>`) is what it was. The mount is a volume
subpath (`Mount.VolumeOptions.Subpath`, Engine API 1.45 / Docker 26) when the daemon's API has it,
and otherwise a bind of `<volume mountpoint>/<workspace>` from `volume inspect` — the same directory,
which works for the default `local` driver; a subpath mount with no mountpoint to fall back on is an
error, never the whole volume. A subpath must exist before a container mounts it, so the supervisor
makes both directories through its own mounts of the volumes (compose mounts them at the same
paths), and fails naming the volume it could not see or the directory it could not create. The api
image now creates `/data/homes` and `/data/projects` owned by its user, so a new volume's root is
the supervisor's to write. A request that names no workspace is refused in docker mode: a container
for nobody in particular would be one that sees everyone's files. `apps/api/test/supervisor.docker.test.ts`
proves it against a real Engine: the container lists what it sees into the one directory it can
write, for the subpath lane and (where the test is root) the bind lane.

**Homes are per workspace.** They were one per person across every workspace; they are one per
person per workspace now, because a container sees only its workspace's directory. The first time a
workspace's homes directory is made, each member's old home (`/data/homes/<user>` at the volume's
root) is copied into it once — `cp -a` semantics in TypeScript: links as links, modes, times, and
owners where the supervisor may set them — beside its final name and renamed into place, so a
supervisor stopped halfway leaves nothing that looks finished. The old homes stay where they were;
nothing reads them again.

**2. One live token per hosted runner.** The token minted for a new container revokes every other
live token of that runner (`revokeOtherRunnerTokens`), so whatever read an older container's
environment cannot register as the runner.

**Shared mode is single-tenant.** `PERCH_RUNNER_MODE=shared` is one container for the instance and
keeps the whole of both volumes; `docs/security.md` says what it does not keep apart.

**3. Inside a container, every member is a uid of their own.** The runner image runs the agent as
root with `PERCH_RUNNER_ISOLATION=users` (it keeps the `perch` user and group 1000 for ownership),
and on Linux with root the agent starts nothing as root (`apps/runner/src/identity.ts`). A member
gets a uid from 20000 on first sight, kept in `/data/homes/.perch-uids.json` (root's, 0600,
written beside and renamed over, Zod-checked; a map that does not parse stops the runner rather
than hand uids out again), a passwd entry `perch-u<uid>` in group 1000, and a home owned by that
uid, mode 0700 (a home found with another owner — a legacy one — is handed over once). Every child
goes through one helper, `asUser(argv, user)`, which prefixes `setpriv --reuid --regid=1000
--clear-groups --inh-caps=-all --bounding-set=-all --no-new-privs`: shells, exec, dev servers,
postCreateCommand, MCP servers, ACP / OpenCode / cli-harness agents, git, ripgrep. simple-git
accepts only `[binary, prefix]`, so its git goes through `/usr/local/bin/perch-as`, a four-line
wrapper that reads the uid from `PERCH_AS_UID` and execs setpriv. A child that is nobody's (version
probes, the screenshot browser) runs as uid 1000; the screenshot browser in particular is not run
as the member who asked, because the page may be another member's code and Chromium runs there
without its sandbox. The runner's read-only machine queries (lsof, netstat, pgrep, taskkill) run as
the agent; `apps/runner/test/env.test.ts` fails on any other spawn site that does not go through
the helper, and on an exemption whose site no longer exists.

**Projects stay shared.** `/data/projects/<workspace>` is root's, group 1000, mode 3775 (sticky, so
a member cannot rename a project directory the runner will later follow); every project directory
the runner makes is root's, group 1000, setgid, 2775; the agent's umask is 002; repositories are
`core.sharedRepository=group` (`git init --shared=group`, `git clone --config`); and git is told
every checkout is safe (`safe.directory=*` in `/etc/gitconfig` for shells, and on the runner's own
git command lines, which do not depend on the image). A project from before this — every file
uid 1000's, 644/755 — is made group-writable and setgid once at start, by uid 1000 (whose files
they are), never by a root process walking a tree someone else can change. Bun's `chmod` drops the
setgid and sticky bits in every form, so those modes are set through libc.

**4. What the root agent touches for a member, it touches as that member.** A root process
following a path a member controls is the whole isolation undone by one symlink swapped in at the
right moment — and an ACP agent's `fs/read_text_file` request was not even symlink-checked, so an
agent could have asked the root runner for `/proc/1/environ` through a link. `fs.*`, an agent's
file requests, a project's `.perch/project.json`, a restore's removals and the scratch directories
the runner hands to a member's git all run under `asUserFs(user, fn)`: `setfsuid`/`setfsgid` on
the calling thread (bun:ffi, libc) for exactly as long as a synchronous `fn` runs, checked after
the call, restored in `finally`. The kernel then checks every open as it would the member's own.
Scratch files a member's git needs (an index, a patch, a key) are written by root into a fresh
directory before the directory is handed over, never after.

**Credentialed git runs as an account of its own.** The design this implements ran git as the
member; for a clone or push with a connection token or the deploy key that is not enough, because
git's environment and the key file are readable by every process of the uid git runs as — the
member's own agent among them (§1.6: no connection token reaches an engine). Those runs use
`perch-git` (uid 19999, group 1000, its own home), which nothing else runs as.

**5. The connect token.** ADR-0160 said nothing the runner starts sees its token; that was
incomplete — it kept the token out of each child's own environment, while any child could read the
runner's from `/proc/1/environ`. With the agent root and every child unprivileged, `/proc/1/environ`
is out of their reach. A runner that is not isolated (a local runner, or a hosted one without root)
makes itself non-dumpable at start on Linux (`prctl(PR_SET_DUMPABLE, 0)` through bun:ffi, best
effort, one warning if it cannot), which makes its `/proc` entries root's; the in-process runner of
laptop mode never does, being the api's own process. Asked for isolation and unable to drop to
another uid, the hosted runner exits rather than serve without it.

**What else changed with it.** The image's code, browsers and Hermes are root's now (a page or a
member running as uid 1000 must not change what the root agent runs next). The supervisor takes
the nightly project backup as an ordinary user, so a file a member made private is left out with a
warning (`tar --ignore-failed-read`) instead of failing the backup. The runner's `HOME` for a member
is set by the identity layer, not made root-owned first by the shell code.

**Tests.** `apps/runner/test/identity.test.ts` switches uids for real where the test process is
root on Linux (skipped, and saying so, elsewhere): stable uids across a restart of the map; a child
as Alice cannot read Bob's home or the environment of a root parent (its own `/proc/self/status`
shows four equal uids, no capabilities, no-new-privs); through the handlers, `exec` runs as Alice,
a shell has her uid and HOME, `asUserFs` refuses Bob's files and the runner's `/proc`; a file
written by Alice through `fs.write` or her own shell is changed by Bob, and both commit to one
repository; a legacy project becomes shared at start; and a non-isolated runner's token is readable
by a same-uid child without `makeUndumpable` and not with it.

**6. A tmux server per person and directory.** tmux copies the environment of the client that
starts a server into the server's global environment, once, and every new session starts from it
(`update-environment` refreshes only a short list, not `HOME` or `PERCH_USER`). All shells shared
the default server, so the second person's shell got the first one's `HOME`, `PERCH_USER` and
project environment — on any runner, isolated or not. The shell command is now `tmux -L <name>
new-session -A -s <name>`, the name being the existing hash of user and directory, so each session
is the first on its own server and reattaching (same `-L`, same `-s`) still works. On a hosted
runner the server also runs as the member's uid, under their own socket directory.
`apps/runner/test/pty.test.ts` opens two people's shells in two directories and reads each one's
`HOME`, `PERCH_USER` and project variable back; on the old code the first shell even landed on a
default server left from another run and printed its environment.

**7. Git holding a credential gives it to the remote's own host and to nothing else.** A clone or
push with a token had the token in git's environment while repository hooks ran (`core.hooksPath`
can point into the tree, so a hook is a file any member can write), repository-configured
credential helpers were asked beside Perch's (and `store` is handed the token after a push), and
Perch's helper answered any host, so a changed remote or a `url.*.insteadOf` rewrite sent the token
elsewhere. Every credentialed run now carries, after every config file: `core.hooksPath=/dev/null`,
`core.fsmonitor=false`, `credential.helper=` and then Perch's helper as
`credential.<scheme>://<host>.helper`, `http.sslVerify=true`, and `protocol.allow=never` with the
remote's own transport allowed (and `ext`, `file` refused by name, since a repository's
`protocol.<name>.allow` would beat a general `never`). A token travels only over https — plain http
only to this machine, which is how the api's tests run a git host — and the deploy key only over
ssh. Before a credentialed push the runner reads `git remote get-url --push origin`, rewrites
applied, and refuses before git runs a URL whose host is not the one the project was cloned from,
and a repository whose own config (local or worktree scope) sets a proxy, a CA, `sslVerify` or a
pinned address for the transport — URL-specific settings in the repository beat anything generic
on the command line, so those are refused, not overridden.

The expected host comes from the runner, not the protocol: §7.6's `git.push` carries no host, and
the clone URL is the host the credential was first given to. It is recorded at clone time in
`.perch-remotes.json` in the runner's state directory — the homes directory where members are
isolated (root's, on the workspace's own volume, so it survives the container), the projects root
on one person's machine. A project never cloned here (empty, a template, an upload, or cloned before
this) records the host of its first credentialed push. That first push is trust on first use, the
residual this leaves; closing it needs the api to say which host a connection's token is for, which
is a change to §7.6 and to the connections service and is left for when a connection carries its
host. For the same reason the runner cannot stop a clone URL that names a host the connection was
never for: that check belongs to the api, which knows the connection.

`apps/runner/test/git-auth.test.ts` runs a push end to end against a git host on this machine that
asks for the token the way a real one does: a `pre-push` hook the tree points at does not run, a
helper the repository configured never sees the token, an `insteadOf` rewrite to a second listening
host is refused with neither host hearing anything, and a repository `http.proxy` is refused; each
of those failed on the old code (the hook ran, the rewrite sent the token to the second host, the
proxy was used).

**Consequences.** Team mode's "one container per workspace" is now a boundary: a workspace's
container holds its own files, a member's home is theirs, and nothing a runner starts can read its
token. Homes are per workspace, copied once from the old per-person homes. Members of one workspace
still share their projects on purpose. Shared mode keeps one container and the whole volumes, and
is documented as single-tenant. The runner image runs its agent as root, which is what lets it run
nothing else as root; a runner that cannot isolate (not root, not Linux) says so and protects its
token as far as it can.

**Not done here.**

- Removing a whole project or worktree (`rm -rf` of a member-writable tree) is still the root
  agent's, relying on Bun's recursive removal not following links.
- A credentialed push checks the push URL and the repository's transport settings, then runs git;
  a member who changes `.git/config` in the moment between the two can change where git connects.
  The token still goes only to the checked scheme and host (the scoped helper is on git's own
  command line), so what that race reaches is a proxy or CA set for the same host, not another host.
- The expected host of a push is trusted on first use for a project never cloned on this runner,
  and a clone URL that names a host a connection was never for is not the runner's to catch; both
  need the api to say which host a connection's token is for (a §7.6 change, left for when a
  connection carries its host).
- The runner image could not be built in the sandbox this was written in (Docker Hub refused the
  base images), so the Dockerfile is checked by `scripts/dockerfiles.test.ts` and the mechanisms by
  the tests above, not by a built image; the image build in CI is the first real run of the root
  agent, `setpriv` and `perch-as` together.

## ADR-0172: The request edge — tokens keep their scopes everywhere, cookies come from Perch's own pages, and nothing secret is logged

**Status:** accepted; amended by ADR-0197 (path-mode previews no longer share Perch's origin) and ADR-0206 (what an error quotes of a conversation) · **Task:** code review, batch api-edge-auth · **Spec:** §1.6, §6 (`api_tokens`), §7.1, §7.2, §7.8, §8, §9.1; amends ADR-0162, extends ADR-0045, ADR-0046, ADR-0057

The review found the HTTP and WebSocket edge trusting more than it should in eleven places. This
records what each check now is, and the few choices the spec did not make.

**Api tokens keep their scopes and binding on every route.** `authorize()` applied a token's
scopes and workspace binding, but only on routes that name a workspace. Everything else — the
profile, the token list, the workspace list, the inbox, push subscriptions, the admin pages, the
preview door — answered any token as the person. So a `chat:read` token bound to one workspace
could mint an unbound `admin` token, list every workspace, and change instance settings, and
ADR-0162's "a bound token cannot even list the other workspaces" was false. One helper,
`tokenGate(c, scope, workspaceId?)` in `apps/api/src/auth/token-gate.ts`, is now called by every
such handler: a missing scope is `forbidden` (reason `scope`); a bound token outside its workspace
gets the `not_found` a stranger gets; a bound token on an account- or instance-wide action is
`forbidden` (reason `token_bound`). The rules: `POST /api/me/tokens` takes a session only
(`requireSession`, reason `session_required`) — ADR-0045 said so, nothing enforced it, and a token
that mints could mint one wider, unbound or longer-lived than itself. Revoking tokens, changing the
profile, creating a workspace and the instance-admin pages take a session or an unbound `admin`
token. Listing tokens and devices takes `read`, subscribing a device or accepting an invite takes
`write`, all unbound. The workspace list and the inbox take `read` (`write` to resolve or snooze)
and are narrowed to the bound workspace in the query. `GET /api/me` stays open to every token: who
it acts as is the one thing any token may ask. `apps/api/test/authorized.test.ts` makes each
exempt route name its token rule, checks that a `gated` one really calls the gate, and now counts a
helper as a gate only in its own file or where it is imported (a `mine` in `bots.ts` had been
vouching for the inbox's own `mine`).

**A cookie-authenticated write or upgrade must come from Perch's own pages.** Previews are
recommended to sit on the same site as Perch, and a same-site page's requests carry the Lax
session cookie. Body-less POSTs (a deploy-key rotation) and WebSocket upgrades (`/api/ws`, a
project terminal) needed nothing else. Now, when the session cookie authenticated the request, a
POST/PUT/PATCH/DELETE on `/api/*` and those two upgrades are refused (`forbidden`, reason
`cross_origin`) unless `Origin` is the public URL's origin, the laptop Vite dev server's
(`localhost:5173`, as better-auth already trusts), or the origin the request was addressed to; with
no `Origin`, `Sec-Fetch-Site` must be `same-origin` or `none`; with neither, it was not a browser.
Bearer callers are untouched: a browser cannot send `Authorization` across origins without CORS
approval Perch never gives, and a bearer request never reads the cookie. The bot socket takes its
token on the query string and is left alone. **JSON bodies:** `@hono/zod-openapi` 1.6.3 already
refuses a JSON route's body in another media type, but with an `HTTPException(415)` that the error
handler turned into a 500; the handler now answers any router 4xx in the §7.8 shape (code
`validation`, the router's status). Path-mode previews share Perch's origin and are the
preview-inspector batch's to separate.

**Hosts (DNS rebinding).** A request whose `Host` is not one of the instance's names is refused
(403, reason `host_not_allowed`; §7.8 has no 421). Answered: the public URL's host, the preview
domain and names under it, the runner URL's host, `PERCH_ALLOWED_HOSTS` (new, comma-separated),
`localhost` and `*.localhost`, and any IP literal. IP literals and loopback names are never a
rebound name, because a rebinding page is served under a DNS name of its own, so allowing them costs
nothing and keeps LAN and health-check access working. A request with no `Host` did not come from
a browser and passes. The runner lane (`/api/runner`, `/api/runner/stream/…`) is exempt: runner
containers dial `api:3000` by service name with a connect token, which a rebinding page never has.

**Client addresses.** The audit log took the left-most `X-Forwarded-For` entry, which the client
writes, and better-auth keyed its per-address limits on the same header, from any peer —
including runner containers that reach `api:3000` directly. Now `X-Forwarded-For` (or `X-Real-IP`)
is believed only when the socket peer is a trusted proxy: loopback always, plus
`PERCH_TRUSTED_PROXIES` (new; IPs, CIDR ranges or hostnames, resolved at most every 30 s). The
chain is walked from the right past trusted proxies to the first address none of them is. Any
other peer is its own socket address. better-auth gets the request with `X-Forwarded-For`
replaced by that one address, so its limits follow the same answer (its own `trustedProxies`
cannot see the socket peer, so it is not used). The compose file sets
`PERCH_TRUSTED_PROXIES=caddy` for the api.

**Setup is claimed once.** Two wizards could both pass "is setup complete?" and the last to finish
took the admin seat. `completeSetup` now claims first with one conditional insert of
`setup.claimed` (`ON CONFLICT DO NOTHING`). The loser gets 409, and a failed attempt gives the claim
back. A claim older than ten minutes, left by a process that died mid-setup, can be taken over with
a compare-and-set, so the instance is never locked out and only one taker wins. No advisory lock:
the steps run through better-auth on the shared handle, which a held transaction would block on
PGlite.

**Logs.** Redaction was a pino path list two levels deep that missed camelCase names; nothing
tested it. Every log call's fields, every child logger's bindings and every serialized error are
now walked at any depth. A value is replaced when its key, lower-cased without separators, is
listed in `REDACTED_KEYS` or ends in `token`, `secret`, `key` or `password` (`input_tokens` and
other counts are kept). `createLogger` takes a destination so tests read the real line. The
request line records the route pattern (`/api/invites/:token`), not the concrete path, because
invite, reset-password and runner-stream tokens travel in paths. `PERCH_LOG_PRETTY=on` crashed
the published image, because `pino-pretty` was a devDependency loaded as a transport worker by
name. It is now a runtime dependency used as an in-thread stream, which also works in the compiled
binary, and a failure falls back to JSON with a warning. `.env.example` no longer claims laptop
mode turns it on.

**Mail.** `PERCH_SMTP_URL` was parsed and never used, and reset and invite links, tokens
included, were logged. `apps/api/src/mail.ts` sends invite and reset mail through `nodemailer`
10.0.10 (MIT-0, no dependencies, its own types; resolved from the npm registry and pinned), with
`PERCH_SMTP_FROM` (new) or `Perch <no-reply@<public host>>` as sender. It is built from the
environment where it is used, one transport per URL, because this batch does not own the
composition root. Without SMTP nothing is sent. The invite link still goes back to the inviter in
the response, and a password reset is recorded as requested but cannot be delivered. The links are
never logged. Deviation from ADR-0046, which logged links until SMTP existed: §1.6 does not allow
a token in a log line, and now SMTP exists.

**Runners.** Removing a runner through `/api/workspaces/{ws}/runners/{id}` now requires the
runner's workspace to be `{ws}`. The shared runner (workspace null) serves every workspace, so it
answers `not_found` there and stays the supervisor's to manage.

**Consequences.** Three new variables: `PERCH_TRUSTED_PROXIES`, `PERCH_ALLOWED_HOSTS` and
`PERCH_SMTP_FROM`. An operator who reaches the instance by a name other than the public URL's
must list it. A proxy other than the compose file's Caddy must be named, or every client is
recorded as the proxy. Scripts that used a narrow or bound token for account-wide calls now get
403, and should use a session or an unbound token with the scope the call needs.

## ADR-0173: One checked door for member-supplied URLs, OAuth bound to its starter, and previews only where the api can vouch

**Status:** accepted; amended by ADR-0206 (which headers a redirect drops) and ADR-0209 (a port bound to
loopback goes through the runner) · **Task:** code review, batch connections-outbound · **Spec:** §3.5,
§5.2, §5.6, §7.1, §7.6, §8, AGENTS.md §1.6

The review found the api fetching URLs members typed with nothing between them and the api's own
network (a connection's `api_base` and `mcp_url` and everything discovery finds from one, a brain's
base URL, a push endpoint), a local runner's self-reported `preview_host` used as a proxy target,
an OAuth callback not bound to the person who started it, the workspace's registered app secret
reachable from a member-typed MCP server, MCP-lane connections that never refreshed, refreshes
that raced each other into `invalid`, disconnects that never told the provider, a GitHub App card
advertising a webhook URL nothing answers, and a message post that waited on a push service.

**Decision.**

1. **One outbound guard**, `apps/api/src/net/`: resolve the host, refuse if *any* address it
   resolves to is loopback, private, link-local, CGN, multicast, reserved, or an IPv6 form of one
   (IPv4-mapped, NAT64, 6to4); follow redirects by hand, checking each hop and dropping credentials
   across origins; one deadline for the whole exchange (15 s default); a body cap (10 MiB default).
   It is the default inside each service rather than something boot wires, and every
   member-supplied URL goes through it — at the entry point as a `422` naming the field, and on
   every fetch. URLs the operator configured (a manifest's own endpoints, `PERCH_OLLAMA_URL`, a
   provider's built-in default) are exempt from the address check but keep the deadline and cap.
2. **`PERCH_OUTBOUND_ALLOW_PRIVATE`** (new; on in laptop mode, off in team mode) relaxes the address
   check. Laptop mode's whole point is local services, and a team instance next to a self-hosted
   provider on a private network needs a way in; a boolean mirrors `PERCH_ALLOW_LOOPBACK_REDIRECTS`.
   *Spec deviation:* §8's env list gains a variable.
3. **The OAuth callback** finishes only for the signed-in user who started the flow and only on
   its provider's path; the state is spent on refusal; the audit actor comes from the state. A flow
   started with a bearer token is finished in a browser signed in as the same person — binding the
   state to the user agent (RFC 6749 §10.12) is the point, so "no session" is refused rather than
   trusted. The route stays public (it redirects with the reason).
4. **Discovery**: a protected-resource document naming another resource, an authorization-server
   document naming another issuer, or one whose endpoints are plain http off-loopback is not used
   (RFC 9728 §3.3, RFC 8414 §3.3). The connection stores the typed (or manifest) MCP URL, the RFC
   8707 resource, and the revocation endpoint.
5. **The workspace's registered app** is used on the MCP lane only with the manifest's own MCP
   server; a typed server gets CIMD or DCR. Refreshes apply the same rule to the stored row (a
   legacy row whose MCP URL is not the manifest's never sends the registered secret). We chose
   "manifest's own URL" over "issuer matches one stored with the registration": oauth_clients has
   no issuer column, and the manifest is already the operator's statement of which server is real.
6. **MCP-lane refresh** uses the stored token endpoint, client id and resource; a DCR-issued client
   secret is sealed with the connection (in its vaulted pair, AAD = workspace). **Single-flight**
   per connection id in process, the row re-read before refreshing, and a refused refresh re-reads
   again: if the stored secret changed meanwhile (another process refreshed and spent the token),
   its token is used and the connection stays active. We chose this compare-after-refusal over a
   Postgres advisory lock because the lock would be held across an upstream HTTP call, pinning a
   pooled connection — and on PGlite serialising every query — for the length of a provider's
   answer.
7. **Disconnect revokes**: RFC 7009 at the endpoint an MCP lane's authorization server names
   (rediscovered for rows made before it was stored), GitHub's `DELETE /applications/{id}/grant`
   for the GitHub OAuth-app lane. Best effort, logged, deleted anyway. Other oauth2 manifests name
   no revocation endpoint; adding `oauth.revoke_url` to the manifest schema is left for a connector
   change rather than done here.
8. **Previews**: `preview_host` is honoured only for hosted runners (only the supervisor makes
   those rows, and the channel refuses a registration whose kind differs from its row's) and the
   in-process runner (never attached through the channel, so its id is not a runner uuid). Everyone
   else is tunnel-only. The direct lane requires the port to be one that runner reported.
9. **Push**: endpoints must be public https (relaxed by the setting above) at subscribe time and on
   delivery; delivery has a 10 s deadline; a person's devices are told concurrently; the subscriber
   runs detached from `message.created` with its own catch, and shutdown aborts what is still
   waiting and awaits the rest before the database closes.
10. **The GitHub App card** makes a real webhook endpoint (`POST .../webhooks {provider: "github"}`)
    and shows its URL and one-time secret; `webhook_url` is dropped from `connection-providers`.

**Consequences.** A team instance cannot be pointed at its own network by a member through any of
these fields; laptop mode behaves as before. What remains: the guard checks addresses before the
platform fetch resolves the name again, so DNS rebinding inside that window is narrowed, not
closed; the per-call MCP gateway, pull-request and deploy fetches and the AI SDK's model calls still
use the stored URL with the platform fetch (their URLs are checked when stored — the bots-runtime
batch reuses the guard for `http_fetch`, and those call sites should adopt it too).

## ADR-0174: Perch's cards are Perch's to post, a message is changed against the row, and a bookmark is read through today's access

**Status:** accepted; amended by ADR-0227 (what a deploy's card is refreshed through) and ADR-0228 (answers, and how long a message is) · **Task:** code review, batch chat-messages · **Spec:** §5.2, §5.3, §5.7, §6, §7.1, §7.3, §9.1

Eleven issues from the code review (fourteen finding ids) about messages. Four decisions cover them.

**The cards Perch posts about its own work are written only by the service that did it.**
`session_card`, `diff_card`, `race_card`, `deploy_card`, `queue_card`, `background_card`,
`preflight_card`, `plan_card` and `webhook_card` are records Perch vouches for: the transcript draws
them as trusted, a race card carries a Pick that decides the race, and several carry an "Open" link
into the app. Every one of them is inserted directly by its service (races, merge queue, deploys,
background runs, preflight, the bot runtime's agent and orchestrator paths, webhooks), and nothing
legitimate sends one through `parseBlocks`, which only the message routes and the Bot API call. So
`parseBlocks` now refuses them (422), for a person composing a message and for a bot over the Bot
API alike. Spec §5.2 lists `diff_card` and `session_card` among a message's blocks and §5.3 has agent
bots post them; that is still true of Perch's own agent bots, which post through the runtime, but
an external bot can no longer send one — a **spec deviation** for the Bot API, recorded here.
`tool_card` stays sendable: it links nowhere and acts on nothing. The transcript does not take a
card's word either: a race card reads its race from `GET /api/races/{id}` and draws the entrants the
api returns, Pick appears only once that answer is in, only on a system-authored card, and a
session, diff or background card's "Open" is drawn only for a path on this origin
(`apps/web/src/chat/cards.ts`). Author type alone could not be the client's rule, because deploy
and preflight cards are posted as the person who pressed the button.

**A message is changed against the row as it is, not as a request read it.** Two helpers in
`repos/messages.ts` carry this. `rewriteMessageBlocks(db, id, change, by)` locks the row
(`SELECT … FOR UPDATE` in a transaction), refuses a deleted one (null), hands `change` the current
row, files the current blocks as history when the change is an edit, and writes. Edits use it, so
two quick edits each file the version before their own; interactive answers use it, re-finding the
block in the locked row and refusing it if already answered, so two presses at once are one answer,
one 409 and one `interaction.received`, and answers to two blocks of one card are both kept.
`updateMessageBlocks` with `history: false` (a streaming reply, a card moving) is a single
`UPDATE … WHERE deleted_at IS NULL`; both return null for a deleted message, and the bot runtime's
stream stops writing there instead of putting a deleted reply's words back. `softDeleteMessage` is
conditional on `deleted_at IS NULL`, and in the same transaction deletes the message's
`message_edits` and takes one off its thread's `reply_count`; a delete that lost the race returns
null, decrements nothing, and publishes nothing. `…/edits` of a deleted message is empty.

**An edit names only whom it adds, and an archived channel is a record.** Editing counts only the
mentions the new blocks have and the replaced ones did not, so fixing a typo does not inflate
anybody's mention badge. In an archived channel nobody edits, and only a moderator
(`messages.moderate`) deletes; everybody else is answered 409, the same refusal `requireWriteable`
already gives a post, a pin or a reaction there.

**Ids in a body and in the Later list are resolved inside the workspace, through access as it is
now.** `GET /api/workspaces/{ws}/bookmarks` lists only messages in that workspace and in the
channels the caller can open now (`visibleChannelIds`, the scope search uses), newest save first, as
a page (`limit` ≤ 200, default 50; `before=<message id>`): a bookmark outlives a membership, but
reading through it does not. A channel's `project_id` must be one of the workspace's projects, and a
webhook's `connection_id` a connection the caller may use there (`connectionFor`); anything else is
404 rather than a foreign-key 500 or a cross-workspace link. Unfurls look a reference up as an id
only when it is shaped like a uuid, so a 36-character name is found by name and a 36-character
token that names nothing is no card rather than a 500. The reaction route no longer decodes its
path segment a second time: the router already has, and a literal `%` was a thrown `URIError`.

**Consequences.** Cards are trustworthy by construction, and a client cannot forge one. Concurrent
answers, edits and deletes are serialized per message by a row lock, which costs one short
transaction per edit or answer (streaming rewrites stay a single statement). The Later list is a
paged, workspace-scoped read. No migration: the change is in queries and services.

## ADR-0175: One backup format, a schema it carries, one Perch per data directory, and schedules that outlive a bad night

**Status:** accepted · **Task:** code review, batch jobs-backups-db · **Spec:** §2 (laptop mode, packages/jobs), §6 (`jobs`, `policies`, `repo_index`), §7.1 (`/api/admin/backup`), §8 (backups), §9.1

### Context
The review found the backup path, the queue under it and the laptop data directory each able to
lose data quietly. A second opener of a laptop data directory (the desktop app beside `perch dev`,
`perch backup` or `perch doctor` on a live instance) succeeded, and whichever PGlite closed last
overwrote the other's committed rows. `perch backup` and the api wrote two manifest formats that
could not read each other, so the documented laptop-to-team migration did not exist, and the CLI
always copied the vault key although the docs said a backup never carries it by default. A restore
did not know the schema its rows came from: a newer backup lost tables and columns silently, an
older one skipped data migrations. A cron job that failed five times in a row was never claimed
again, boot moved an overdue nightly run to the next night, and one database error in the worker
loop ended the process. Backups also lost every bot schedule, paged with OFFSET, hung on a full
disk, and deleted the fresh backup when pruning an old one failed. Policies could be saved twice
for the same key, and a reindex never dropped chunks of deleted files.

### Decision
**One Perch per data directory.** Laptop mode (`perch dev`, `perch demo`, the desktop app in both
layouts), `perch backup`, `perch restore` and `perch doctor`'s database check hold
`<dataDir>/perch.lock`, created with O_EXCL and holding pid, start time, command and the served
URL. A lock is a leftover, taken over, only when its pid no longer runs, or when it carries this
process's pid and this process never took it (a container restarted at pid 1). Doctor reports the
holder instead of opening the database; the desktop app prints the holder and exits. A pid reused
by an unrelated process after a crash makes the lock look held; the message names the file, and
removing it is the remedy.

**One backup format.** `perch backup` writes `perch-instance-backup` v1, the api's format, with
`mode: laptop`, `driver: pglite` and `pglite.tar.gz` as an extra exact copy. The api's reader
(Zod-validated, names confined to the backup directory) also maps the older `perch-backup` v2
manifest; `perch restore` reads all of them, including the pglite-only v1 and team backups (dump
only). The key is opt-in in laptop mode too (`--include-key` or `PERCH_BACKUP_INCLUDE_KEY=on`);
otherwise the manifest records its fingerprint and restore says whether the key present matches,
or that the backup does not say. Backup directories are 0700, their files 0600.

**A dump that carries its schema.** The dump header (backup version 2) records the applied
migration count; a version-1 header's schema is read off the tables it walked, capped at the forty
migrations every earlier build had. `restoreDatabase` takes the `DbHandle`, refuses a newer schema,
migrates a database no migration has reached the backup's schema on up to it
(`DbHandle.migrateTo`, one dedicated connection like `migrate`), loads the rows naming only the
columns they carry (values bound through the column encoders, ADR-0061), and migrates forward, so
data migrations apply as in an upgrade. A database already past the backup's schema is refused with
what to do. For that to work in team mode the api's `restore` entrypoint now runs before boot;
`BackupsService.restore` on a booted instance still loads same-schema backups (the tests, `force`).
Pages are walked by primary key, not OFFSET. The queue's schedules (`jobs` rows with a cron
expression) are backed up and restored unlocked with attempts at zero, keeping a schedule the
target already made; one-off jobs stay out and the queue does not count against "empty". Both
writers share `dumpGzipped`, which races the drain wait against the pipeline, and pruning runs after
a backup is complete, in its own try/catch.

**Schedules that outlive a bad night.** `fail()` on an exhausted cron row resets attempts and moves
`run_at` to the next occurrence, keeping `last_error`. `schedule()` with an unchanged expression and
zone keeps an earlier (due) `run_at`, so a night missed while the instance was off runs when it
comes back. The worker loop reports a queue error through `onLoopError`, sleeps a poll and carries
on; a `fail()` that cannot be written is reported the same way.

**Smaller ones.** Policies get two partial unique indexes (migration 0040, which first removes
duplicates keeping the newest) and `savePolicy` is one upsert that increments `version`. A reindex
replaces the project's rows in one transaction. A closing PGlite handle races its drain against
the deadline.

### Consequences
A restore of an older backup needs a database nothing has migrated; operators who started the api
against the empty database first are told to recreate it. A data migration must stay valid against
the rows of the schema before it, which is true of every migration today. Rows of a table a later
migration dropped are skipped on restore (none exist). Laptop backups no longer carry the key
unless asked, so restoring one elsewhere needs the original `master.key`, which restore says.
Backups written by this build (version-2 headers) are refused by earlier builds, which is the point.
The laptop's `projects/` directory is still not part of a laptop backup (unchanged; noted for a
later batch). The review's finding that `laptop.stop()` skipped `booted.close()` was not a defect:
`RunningServer.stop()` closes the instance.

## ADR-0176: The bot platform keeps its own rules on every road in, and a bot's code cannot outlive its run

**Status:** accepted; amended by ADR-0198 (`deliversTo` asks for the event's scope) · **Task:** code review, batch bot-platform · **Spec:** §5.3, §5.4, §7.3, §7.8, §9.1; ADR-0033, ADR-0096, ADR-0112

The review found the bot platform enforcing its rules on the main road and not on the side ones:
the Forge checked `bots.admin` and the Hub, a `bot.yaml` sync and the Nest did not all do the
same; the socket checked which bot an event was for and not which workspace; and a code bot's tool
that answered after the run had ended crashed the api. These are the decisions this batch made.

**A code bot's run owns everything it started.** The sandbox keeps a `disposed` flag set in the
run's `finally`; a host tool that settles after that is dropped rather than written into a freed
QuickJS context (which threw inside a voided promise callback and ended the process). Each tool is
handed an `AbortSignal` that fires when the run ends, and the promises nobody answered are freed
before the context, so the runtime is disposed whole instead of tripping QuickJS's leak assertion.
The 32-call ceiling is counted when a call is made, not when it settles, so a loop that fires calls
without awaiting them is held to it too.

**Tool output cannot close its own wrapper.** `untrusted()` escapes every `<` in the body instead of
stripping tags (a strip rejoins a tag split around another), and the `source` label is narrowed to
`[A-Za-z0-9_./-]`, because an upstream MCP tool's name lands in it.

**Keywords are phrases, and a bot's regex has a budget.** `match` is split on commas only, and each
trimmed phrase matches whole, with whitespace inside it as `\s+`; the shipped templates fired on
"this", "at", "show" and "notes" before. A `regex: true` pattern is refused where it is saved — the
Forge's create and patch, a Hub install, and a `bot.yaml` sync all go through `triggersProblem` —
when it is over 200 characters, does not compile, repeats a group that itself repeats or
alternates, or refers back to a group. The exponential shapes are refused; the polynomial ones
(`.*.*x` takes seconds on 2,000 characters in JavaScriptCore) cannot be recognized statically, so
every bot pattern runs in one small QuickJS runtime whose matcher honours the interrupt handler:
the first 4,000 characters of a message, 25 ms, and no match when time runs out. Until that runtime
has loaded (tens of milliseconds after boot) a regex trigger does not fire; failing closed there is
the choice, over running a user's pattern on the event loop.

**A bot hears its own workspace and nothing else.** Every transport asks one function,
`deliversTo(event, bot)`: an event from another workspace never; an addressed one only to the bot
it names; an unaddressed one only when it is the workspace's own news (`session.completed`,
`work_item.updated`) — a button pressed on a block a person posted belongs to no bot. `users.info`
answers only for members of the bot's workspace. Spec §7.3's HMAC-signed webhook transport is not
built; the socket is the one transport, and the docs that described a webhook now say so.

**`work.create` is on the Bot API** (closing the deferral in ADR-0112): `POST /api/bot/work.create`
behind `work:write`, the project resolved in the bot's workspace, `thread_ts` in a channel the bot is
in, the item made by `WorkService.create` with source `bot`. The SDK has it as `bot.work.create`.

**An outside bot is on the chain rails.** `app_mention` carries the chain state spec §5.4 keeps:
`BotsService.mentionRails` evaluates `mayHop` over the thread's `chainState`, as `offer()` does,
and returns the hop, the mode a bot tagged with and what is left of the thread's allowance; a hop
the rails refuse, or a mention in a stopped thread, is not delivered and trips the breaker. A
mention of a bot the native runtime does not answer is recorded as a hop at no cost, so two
outside bots tagging each other meet the hop limit and the repeat-pair breaker. Tag modes are kept
(bounded to the last thousand) rather than consumed, because two readers now look at them. The
Bot API's mention parser is the native one (`mentionsIn`), so a handle with a dot is heard by both.

**The Hub, a sync and the Nest keep the Forge's rules.** A Hub bot is one the whole workspace talks
to, so its install is authorized as `bots.admin`; its channel is resolved with `channelFor`, so a
private room the installer is not in is a 404; a Hub skill changes a bot only when its installer
owns it or is an admin, and somebody else's private bot is a 404. A `bot.yaml` sync resolves the
syncer's role itself (the Git panel's push route did not change): an admin's sync applies the file
as written and a file that does not say `visibility` is workspace-visible, as before; anybody
else's makes their bots private and non-orchestrator, says so in `failed`, and leaves bots somebody
else synced as they were, changed or removed in the repository or not. `parseSpecBot` now returns
`visibility: null` when the file does not say, and the sync decides. Installing the Nest checks a
roster handle against the workspace's people before anything is made and reports it in a new
`taken` list, so a conflict no longer aborts the install after tokens were minted.

**Smaller rules, written down.** Listing pending bot tool calls shows only calls asked in channels
the caller can read, as deciding one already required. A bot's `chat_post` and a deploy card
thread only under a message in their own channel (404 otherwise, as `chat.postMessage` already
did). The demo's bots are installed in #general and #the-nest. `conversations.history`'s `oldest`
is documented as a page cursor, not a tail (ids are made at insert, not commit), with socket mode as
the way to follow a channel. The SDK reports a throwing handler to `onError` (default
`console.error`) and keeps running the others, tells `onClose` when the socket drops after hello,
and puts the close code and reason into `connect()`'s rejection; it does not reconnect by itself.
The SDK's docs say it is not on npm until the repository has an `NPM_TOKEN`, and how to build and
install it from a checkout meanwhile.

**Spec deviations.** §7.3's HMAC-signed webhook transport remains unbuilt (socket only). Nothing
else here departs from the spec; the rest brings the code to it.

## ADR-0177: The queue holds every branch to its checks, and the api settles what a restart cut off

**Status:** accepted · **Task:** code review, batch merge-queue-work-restart · **Spec:** §5.7, §6, §7.1, §7.6, §8, §9.1, ADR-0069, ADR-0131, ADR-0133, ADR-0165

Findings X-spec-04, A-sm-08, A-sm-09, A-sm-15, X-data-13, A-sm-16, A-sm-24, X-data-18, X-data-03,
X-data-14, A-sm-12, A-co-16 and A-co-17. One rule under all of them: a promise Perch makes (a branch
lands behind its checks, an item has one agent, a race waits for its entrants) has to survive the
paths nobody drew — a failed runner call, a double click, a restart.

**The queue never lands a branch unchecked, never makes one, and runs as whoever queued it.** A
missing worktree used to mean "skip the checks": any `worktree.create` failure (the branch checked
out in the project directory, a timeout, a name the runner's schema refuses) landed the branch
unchecked. A project with a check command now fails the entry (`runner`, with the reason) when
there is nowhere to run them; a branch checked out in the project directory says so. Before any of
that the queue lists the project's branches (`git.branch`) and fails `no such branch` for a branch
or base that is not there, so a typo is no longer made from the base and reported "landed"; the
lookup no longer passes a base, so nothing on the queue's path creates a branch. `land()` runs as
`entry.requestedBy` (falling back to the project's creator) instead of the user whose `add()` started
the pump. The agent is asked to fix only what it can fix — a conflict or red checks; a runner
failure is the card's and the item's to say, not a turn telling the agent its checks failed.

**The queue picks itself up.** ADR-0165's lease was checked only when something new was queued, so
after a restart nothing moved. `MergeQueueService.start()` (called only by the process that owns
the work, below) resumes every project with waiting or landing entries on a timer — a minute by
default, the first tick a minute after boot so runners have reconnected — and from `start()` on, a
landing claimed before the process started is failed at once rather than after its lease: the
process that claimed it is gone. This assumes one api process lands branches, which is the
deployment spec §8 describes; a second api would have its in-flight landing failed by the other's
boot.

**A restart ends what it cut off.** Rounds, pending permissions and engine handles live in the
process; after a restart nothing finishes them, so races waited for ever, board items stayed
`running`, and agent presence listed ghosts. At boot the owning process marks `coding_sessions` in
`running`/`needs_you` as `error` with "interrupted by a restart", appends that error to the
transcript and publishes `session.error` and `session.status` (so the board moves the item to Needs
you, a race counts the entrant as failed, and background cards follow), marks `bot_runs` in
`running` as `error` and publishes `bot.run_failed` (the owner's inbox hears it), and marks
`bot_chains` hops in `running` as `error` (no event: the hop's run already has one, and
`bot.chain_breaker` means the rails paused a thread, which is not what happened). `error` rather
than `ended`: a person can send the session another turn and carry on. It runs after every
subscriber is listening, before the server serves.

**Only the owner settles.** `boot()` takes `recover` (default on: the api, laptop mode, tests). The
supervisor, a separate `worker`, `backup` and `restore` boot with it off, because they start beside
a running api and settling from there failed the api's own in-flight setups — and would now fail its
sessions and queue. The option name is `recover` rather than the `resetSetups` the review plan
suggested, because it now covers setups, sessions, bot runs and the queue.

**A worktree is not pulled out from under a round.** Deciding a race, or closing an item, removed
worktrees (`git worktree remove --force`) under sessions that were still running.
`releaseWorktrees()` (in `services/work.ts`, shared with races) groups sessions by worktree — an
item's sessions share its branch — drops a worktree nobody is in, and for one with a round going
cancels the round and leaves the directory; the board's and the races' `session.status` subscribers
drop it when that round reaches `ended` or `error`. A cancel now also clears the permission the round
was stopped on (the engine answers it no); left in place it held an unattended session at `idle`
for ever, because auto-settle waits until nobody owes an answer. That last change is in
`services/sessions.ts`.

**One agent per item.** `startSession` checked the snapshot its route loaded; two starts at once both
passed and put two agents in one worktree. The item is claimed in-process before the first await (a
second start is a 409), and the final write is conditional (`claimWorkItem`: `session_id` set only
where it is null), so a start from another process that loses finds nothing to take, ends its
unused session without a turn, and answers 409. The review suggested claiming first with a
placeholder; `work_items.session_id` references `coding_sessions`, so a placeholder would need a
schema change, and the conditional write plus the in-process claim give the same guarantee without one.

**A unique violation is recognised by its code.** drizzle wraps the driver's error, and its message
is the failed SQL, so the retries for `KEY-123` numbers and queue positions that read the message
never ran. `isUniqueViolation(error, constraint?)` in `src/errors.ts` reads SQLSTATE 23505 and the
constraint name (`constraint` on PGlite, `constraint_name` on postgres.js) from the error or its
`cause`. Mapping a leftover violation to a 409 in the error handler is left to the batch that owns
that mapping.

**The server stops first.** The api entrypoint discarded the server handle, so on SIGTERM requests
were served after the audit, inbox and bot subscribers were gone. `shutdown()` stops the server
(`stop(true)`: no new connections; handlers already running finish, for up to five seconds), then
the jobs worker or the supervisor, then `close()`.

## ADR-0178: Code mode's client keeps what it was told, and a change of person starts the tab over

**Status:** accepted · **Task:** code review, batch web-code-mode · **Spec:** §1.6, §1.7, §4, §5.1, §5.5, §7.2, §7.8, ADR-0167

Twenty review findings on Code mode's panes and the web client's plumbing, under five decisions.

**The transcript feed reads until it has caught up, and never folds a new ask into an old read.**
`TranscriptFeed.catchUp` fetched one page of 1,000 events and stopped, so a session with long
streamed replies opened without its later turns or its pending permission; it now reads page after
page until it reaches the `last_seq` the api answers with (a page that moves nothing ends the run,
so an odd answer cannot spin it). An ask that arrived while a read was on its way used to join that
read, and an event committed after it (a permission, the moment before `needs_you`) was never
fetched; a run now records the ask and reads once more from where it got to, one extra read however
many asks joined. Both are in `apps/web/test/transcript-feed.test.ts`.

**A permission is live only while the api can still take its answer.** Answers are not session
events (a person's answer reaches the engine, and only the live `session.permission_answered`
envelope says what it was), so a replay brought back every permission ever asked with active
Allow / Deny buttons, each of which answered 404. `reduceTranscript` now takes the session's status
and offers buttons only on the last permission, only while nothing that ends its round follows it,
and only when the session `needs_you` (or the moment before the status catches up: running or not
yet known, with the permission the very last record). Every other permission shows the answer the
pane saw live, or a neutral "Answered". The deviation: spec §5.1 describes the prompt with its three
answers and says nothing of replays; persisting the answer as a session event would let a replay say
which answer was given, and is left for a change to the §7.6 event set rather than made here. The
`TranscriptItem` permission's `answer` gains the `"answered"` value in `@perch/ui`.

**What the person typed or queued is not dropped on a refusal or a race.** A save that answers late
moves only the saved snapshot (`markSaved`), so typing done meanwhile stays, dirty. A turn the api
refuses keeps its context chips and gives the Composer its text back (the Composer now restores the
text when `onSend` rejects). A ⌘K prompt action waits on the action queue, not on a mount: the pane
subscribes to its project's entry, sends it once the session is loaded and neither running nor
waiting on a person, takes it off the queue only then, and puts it back when a round started in
between (409). A run action is typed into a connected terminal at once (the drawer subscribes to
the terminal queue), and Reconnect reattaches to the saved shell; only New shell forgets it. The
session pane is keyed by session, so a dialog, a rename form or accepted hunks never carry over to
another session. A branch switch invalidates the project's file queries under the key they really
have and reloads the open buffers from the new branch (an unsaved edit goes with the old branch's
text rather than being written onto the new one).

**A change of person starts the tab over.** Nothing in the web client was keyed by user: the query
cache (`["me"]`, `["workspaces"]`, the inbox), the editor's buffers, chips and queues all survived
sign-out, and `ensureQueryData` handed the next person the previous one's identity and workspaces.
Signing out, signing in and signing up now end in a full page load (`startFresh` in
`apps/web/src/lib/fresh-start.ts`): the one reset that cannot miss a store somebody adds later, at
the cost of one page load at a moment the person expects one. Sign-out first releases the device's
push subscription while the session still works (Perch deletes the row, then the browser
unsubscribes, bounded to five seconds and never blocking the sign-out), so the signed-out person's
previews stop arriving on a shared machine.

**The client reads what the api answered, and only that.** `unwrap` treats an ok response with no
body (a 204) as the success it is, and `RequestFailed` narrows the error body to the §7.8 shape
before reading it, so a proxy's HTML 502 is "request failed with 502", not a TypeError. The file
tree and its search say why a request failed instead of showing an empty tree or "No matches". The
Database panel draws tables and result rows a hundred at a time (`shownRows`) and is registered in
the perf net with the paging as its proof. `modeFromPath` matches `/settings` exactly, and the api
reserves the web app's top-level route names and the server's own prefixes as workspace slugs
(`RESERVED_SLUGS`: an explicit one is a 422, one derived from a name gets a suffix). Existing
workspaces with such a slug keep it; renaming one away is the owner's choice. The accessibility
sweep audits Code mode's Projects page too.

## ADR-0179: The supervisor joins the Docker socket's group when it starts

**Status:** accepted · **Task:** second audit, deployment · **Spec:** §1.6, §3.1, §8, ADR-0067, ADR-0171

**Context.** The api image runs as uid 1000 and so did the compose file's `supervisor`, but a stock
Docker Engine's socket is `root:docker`, mode 0660. The supervisor's first call, a ping, answered
`EACCES`, the process exited, and compose restarted it for ever: a team instance signed people in
and never started a runner. Nothing saw it, because the compose smoke starts `caddy`, `api` and
`postgres` only, and the supervisor's own Docker test runs as the CI user, who can open the socket.

**Decision.** The compose service starts as root and its entrypoint does one thing: `setpriv` to uid
and gid 1000 with the group the mounted socket has (`stat -c %g`) as the only supplementary one, then
the api image's usual command. The docker gid differs from host to host (999, 998, 0 on Docker
Desktop), so a number in the file or a variable to fill in would be a step every operator has to get
right. Perch's own code still runs as uid 1000, which is what the volume directories and the backups
are owned by (ADR-0171); only the supervisor has the group, so the api's side of §1.6 is unchanged.
The group is root on the host in all but name, as it always was for whoever holds the socket.
`Dockerfile.api` runs `setpriv --version` so an image without it fails to build, and the compose
smoke now starts the supervisor and waits for it to reach the Engine.

**Rejected.** Running the supervisor as root: what it writes to the volumes and the backups would be
root's, and the api, uid 1000, prunes those backups. `group_add` with a `DOCKER_GID` variable: right
only when somebody looked it up.

## ADR-0195: Perch in one container is laptop mode on the runner's toolchain

**Status:** accepted; amends ADR-0175; amended by ADR-0197 (a second port, 7373) and ADR-0226 (when images get their names) · **Task:** D.2 · **Spec:** §1.6, §2, §3.1, §8, ADR-0062, ADR-0170, ADR-0171

**Context.** The maintainer asked for Perch in a docker instance. Docker meant the four-container team
deployment; there was nothing to `docker run`. Laptop mode is already everything in one process, so
the question was what to put around it.

**Decision.**

- **One more target in `deploy/Dockerfile.runner`**, `one`, published as `ghcr.io/12burb/perch`. A
  coding session needs the agent CLIs, git, tmux and a browser, which is the runner image, and a
  second Dockerfile would verify the same downloads a second time (ADR-0170). What both images carry
  is now the `tools` stage. The runner stays the last stage, so a build that names no target is
  still the runner. The price is size: 1.5 GB to download.
- **uid 1000 under tini, Perch's code root's, one volume.** The runner's per-member uids (ADR-0171)
  need a root agent, and here the api, the vault and the agent are one process, so there is no
  boundary to draw between members: the image is for one person or a few who trust each other, and
  `docs/docker.md` says so. The Docker socket is never part of it.
- **`apps/cli/src/container.ts` is the entrypoint**: what follows the image's name is `perch dev`'s
  flags or a perch command, and `PERCH_PUBLIC_URL` becomes the flag `perch dev` reads. The image
  sets no `NODE_ENV`, `PORT` or `HOST`, which a project's own commands would inherit.
- **Port 7372, not 3000.** Two of the four starter stacks serve on 3000. With Perch there, Start found
  the port answering, started nothing, and the preview showed Perch.
- **The kernel decides who has a data directory.** ADR-0175's lock asks whether the holder's pid is
  running, and between two containers on one volume that says nothing: a one-off
  `docker run … backup` opened the live database beside `perch dev`. On Linux `flock(2)` on
  `perch.flock` now comes first, through `bun:ffi` as `identity.ts` does. It holds across pid
  namespaces and goes with its holder. The pid rule stays for macOS, Windows, musl, filesystems without
  locks, and an older Perch on the same machine. Where neither can tell, between the image and a Perch
  on the machine around it that has no such lock, the lock file is believed, and the message names it:
  after a crash, removing it is the operator's to do.
- **A stop during the first boot waits for it.** `perch dev` listened for signals only once it was up,
  so `docker stop` right after `docker run` left half a database.
- **The whole image is scanned.** CI had only ever scanned the runner's `agents` layer. Behind it,
  Hermes pins PyJWT, certifi and Pillow below their fixed versions; `uv --override` installs the
  fixed ones in both images. Node's files were uid 1000's, as its tarball packs them, and first on PATH,
  in front of everything the runner image's root agent starts; they are root's now.
- **Nothing in the volume runs as Perch.** Bun reads `bunfig.toml` and `.env` where it starts, so it
  starts in `/opt/perch` and is told to read neither. Starting in `/data` had a second fault: when its
  user could not read it, Bun gave the process no environment at all, and Perch came up healthy with
  its data in the container.
- **Agents are sent to Perch's own port.** The gateway URL a session gets was the public one, which
  inside the container is another port, or a proxy. For the in-process runner it is 127.0.0.1's.
- **Sign-in is limited in the image.** better-auth limits it by `NODE_ENV`, which the image leaves
  unset, so `PERCH_CONTAINER_IMAGE` turns it on.
- **ssh keys last.** ssh goes by the account's home, not `HOME`, so that home is `/data/home`. Members'
  own homes are not added to its configuration: Perch's deploy-key git would then offer their keys too.
- **The release builds each architecture on its own kind of machine.** It built arm64 under QEMU, where
  Node took so long over a TLS handshake that Playwright's servers hung up: twice in the first release
  with this image, which holds the same step the runner had been getting through by retries. Each
  build is pushed by digest, and a second job joins the two, names, signs and attests them once all
  the builds have succeeded, so a failed release leaves no names behind.
- **better-auth** moves to 1.7.32 for CVE-2026-141323, in a plugin Perch does
  not use.

**Rejected.** A small image without the CLIs: the first session would fail. Building on the published
runner image: a release would depend on the one before it. A heartbeat in the lock file: a killed
Perch would keep the volume for as long as the heartbeat is believed.

**Not done.** Signing up is open to whoever can reach the page, as in team mode, and in this image an
account is a shell beside `master.key`. The documented command publishes the port on 127.0.0.1 only.
A setup code and invite-only sign-ups for a Perch that listens wider are the next step if people run
it that way.

## ADR-0196: A session is its owner's, and what it may say, carry and run on is checked where it happens

**Status:** accepted; amends ADR-0074, ADR-0101, ADR-0103, ADR-0122; amended by ADR-0227 (every question is asked in layers) · **Task:** v0.4.0 review, sessions · **Spec:** §1.6, §3.2, §3.3, §5.3, §5.7, §7.6, ADR-0083, ADR-0171

**Context.** Four rules were written down and held only in the ordinary case. A session's engine runs with
its owner's uid, home, CLI logins, brain and connections, but every member could send it turns and
answer its prompts, and the bridge signed all of that as the owner, so a local runner's owner check
compared the owner with himself. A transcript was redacted event by event, while an agent's words
arrive a few characters at a time. A project variable could not stand in for a provider key and could
still say where the key was sent. And the policy's model lists were asked before a native bot's turn
and nowhere else.

**Decision.**

- **Only a session's owner makes its engine act**: a turn, a permission answer, a restore, a rejected
  hunk, the thinking level. Anybody else gets a 403 with `reason: "session_owner"`, from the service, so
  every door has it. Reading, renaming and Stop stay every member's: none of them does anything as the
  owner. The way to continue somebody else's session is to fork it, and a fork is the forker's in
  every way. One whose brain is on its owner's own key gets the workspace's default for code, else the
  engine's own, because a session cannot change its brain and that fork would never take a turn.
- **The acting person is on the wire.** `Engine.send` and `respondPermission` take a user id and the bridge
  sends it, so the runner's check is a second one behind the api's. `session.cancel` still goes as the
  session's own: any member may press Stop, on a machine that would refuse them everything else.
- **Turns Perch sends itself go as the owner, and only for the owner.** The testing loop follows the
  owner's own round. The merge queue hands a failed branch back to its agent only when the agent's
  owner queued it: the turn quotes what the branch's checks printed.
- **An agent bot's session runs as the bot on a hosted runner.** The runner gives any id a uid and a home
  (ADR-0171), so the bot's id is the identity: no person's files or logins are there. It has the
  workspace connections granted to the bot, read each time so that revoking one takes effect at once,
  and a brain on a workspace key; a brain on somebody's own key is refused with the reason. Which brain is the
  bot's to say, on either kind of runner and as it is for a native bot: what the room picked where the spec
  allows it, else the spec's, else the workspace's default for code. Its tests,
  its commit and its push run as it does. Because an answer there acts with nobody's logins, anybody
  who may write in the thread may still give it. The same goes for a session opened over the Bot API.
- **A bot's sessions end when it is deleted.** The delete takes the bot off their rows, which left the owner's name
  alone on them: the next round, the testing loop's included, would have run the thread's request in the owner's
  home. They are ended in the transaction that deletes the bot, wherever it ran, the round is stopped, and the
  transcript says why; forking is how somebody goes on as themselves. `ended` is final for every session: a turn or a
  round that was on its way does not bring one back.
- **On its owner's own machine it runs as the owner**, since that runner serves nobody else, and only the
  owner answers its prompts, in the thread as in the pane. An `approve_deny` block may say `only: {id, name}`;
  it is checked where a block is answered, before the card says it was. The in-process runner of
  laptop mode is such a machine.
- **The pane does not offer what would be refused.** On somebody else's session the composer gives way to whose
  it is and "Fork to continue", and a prompt says who it waits for. A bot's session is said to be the bot's
  (`bot_id` on the session), because on a hosted runner nobody's logins are in it. "Needs you" is said to the owner
  alone, in the lists too. A round has to end before a fork, and one that waits on somebody who is away ends when
  anybody stops it, so both refusals say that.
- **Text is redacted across the join.** `redactStream` holds back only the end that could still become a listed
  value; the rest goes out at once, and what is held is written before any other event and at the end
  of the round. `record` no longer takes a text event, so the compiler keeps other ways in shut. The list also
  covers the session's gateway bearer, the reason a round failed, and the round's trace. It is a list of values and
  not of names: a project's own `OPENAI_API_KEY` and the brain's are two secrets.
- **One list of names a project may not set** (`reservedEnv`): where a model provider is, an agent CLI's own
  settings, proxies and trust, and what a program loads as it starts. Writing one is a 422 that names it.
  Rows stored earlier are dropped for **sessions** and for **terminals**, which open in the home where people
  sign their CLIs in. **A dev server Perch starts keeps them**: it is the project's own code on the project's own
  command, so its environment decides nothing the project does not already. A command that needs a proxy
  or `NODE_OPTIONS` sets it for itself, in the repository, where it is reviewed. `*_API_KEY` stays allowed, and
  so does `ENV`, which half of all projects use for their stage and shells read only interactively in POSIX mode.
  The names were read off what they are for: the binaries and bundles of the CLIs in `deploy/agents.json` and
  `ACP_AGENTS` at their pinned versions, Hermes' source, Goose's documentation, the shells, pagers, editors, git and
  ssh of a terminal, and the lists glibc and sudo keep for the same reason. Where a prefix has no other use in a
  project, the prefix is the rule (`CODE_ASSIST_`, `BASH_`, `GIT_TRACE`, `XDG_`), so a name the next version adds is
  covered. Some names with an honest use are on it all the same, because an agent sends a sign-in there
  (`DATABRICKS_HOST`, `GITLAB_INSTANCE_URL`); the refusal says where to set it instead.
- **The policy is asked for a model wherever a session gets one**: when it is opened or forked, whatever opened it,
  and on every turn, inline rounds included. A refusal is the 451 and one `policy.violation`, and leaves an open
  session as it was. A channel's rules and a project's hold together. The workspace's document is asked
  first and the project's after it, not the two merged: any member may write a project's, and two lists of
  patterns compared as text can come out wider. A brain named beside a model has to be that model's, and
  an agent that is never told its model is on the brain only through the brain's key, so without one (no brain, a
  brain without a credential, an endpoint that takes no key) it is asked about as `engine/default` too, and the
  brain's name on a list does not vouch for that. That refusal is met by people who never wrote a policy, so it says
  what `engine/default` is and what to do. An embedding model reads a project's whole source, so it is held to the
  same rule; the index is built without it.

**Rejected.** Letting an owner share the driving of a session: it would lend out a uid, a home and
every login in it, for which nobody has asked. A uid per sender inside one session: an engine is one process.
Running a bot as itself on a local runner: that machine has one account, and it is its owner's. Dropping
reserved names from the dev server too: it would break projects that have one stored, and protect nothing.
Refusing every `*_BASE_URL`: most of them are a project's own.

**What remains.**

- On its owner's own machine an agent bot is still *prompted* by whoever is in the thread, as its owner. The
  owner answers what the engine asks, but an engine that does not ask, or a tool the project lists as
  `unattended` (ADR-0111), runs. Installing such a bot in a channel is trusting the channel that far; a hosted
  runner is the place for one that is not.
- On a hosted runner without isolation (ADR-0171), and in the shared mode, a home of one's own is a directory and not
  a uid.
- A session on the engine's own login is asked about as `engine/default`, because Perch cannot see what it runs. An
  allow-list refuses it unless it names it; a deny-list cannot see through it. OpenCode and Hermes are started on
  the session's model; the other agents choose among a provider's models by their own settings, and one that does not
  take that provider's key at all (Claude Code on an OpenAI brain) stays on its own sign-in unseen.
- A secret the agent transforms, or breaks up with something other than text, is still not found (ADR-0103).
- `OTEL_EXPORTER_OTLP_ENDPOINT` stays a project's: apps are pointed at their collector with it. An agent CLI whose
  telemetry somebody turned on, or OpenCode, reports there too. That is what a session did, which the workspace
  can read anyway, and not a credential.
- A build tool's own variables (`RUSTC_WRAPPER`, `MAVEN_OPTS`, `GOFLAGS`) stay a project's: running its build is
  running what the project says already.
- `mergePolicies` is unchanged for everything that is not a model.

## ADR-0197: Previews never run on Perch's own origin, and end with the right they were opened by

**Status:** accepted; amends ADR-0036, ADR-0048, ADR-0084, ADR-0172 and ADR-0195; amended by ADR-0209 · **Task:** code review, previews · **Spec:** §1.6, §5.6, §7.1, §8

**Context.** Path mode, the default, served previews at `/p/<workspace>/<port>/` on Perch's own
origin. A previewed page is somebody's program running in the browser of whoever looks at it, and there
it had that person's Perch: ADR-0172 left this open. Who may open a preview was also asked only when it
was opened, so a share outlived its maker's membership and a socket outlived anybody's.

**Decision.**

- **A second listener in the same process.** Path mode keeps its paths and moves to a port of its own.
  An origin includes its port, so the page is cross-origin to Perch; the site is the same, so cookies
  keep working inside the frame in every browser. The listener has the two preview routes and nothing
  else (`apps/api/src/preview-app.ts`), behind the same host, client-address and logging rules.
- **Perch's own listener serves no path preview.** Opening an old address redirects to the new one, so
  links already sent out work; anything but a navigation is refused. The update check of a service worker
  that an earlier preview left on Perch's origin is answered with one that unregisters itself.
- **`PERCH_PREVIEW_PORT`** is 7373 in every mode, and the desktop app uses its own port plus one. A port
  nobody named gives way to a free one with a warning: in laptop mode the addresses follow, and a team
  instance without a `PERCH_PREVIEW_URL` gives out none that could lead to the wrong program. A named
  one that is taken is an error, and so is the default one behind a `PERCH_PREVIEW_URL`, which would
  otherwise go on leading to whatever has the port. The container names its port, since a free one is not
  published. `perch doctor` tells the two apart as the start does.
- **`PERCH_PREVIEW_URL`** is the origin browsers use. Laptop mode works it out from the public URL and
  the port. A team instance has no default in code, because only its operator knows what stands in
  front: compose gives it the public host on 8443, both Caddyfiles serve that, and `perch init` writes
  it. With neither it nor a preview domain, previews are refused on both listeners with the setting's
  name, and the listing's `url` is null.
- **Taking the new files cannot cost a deployment its data.** Every compose deployment without a preview
  domain runs `perch init --force` for this once, and it is run where the deployment is. There the
  command is about that deployment and not about a `./perch` inside it: the compose file fixes its
  project's name, so on one host a second set of files takes over the first one's containers and volumes.
  The two secrets are written back as they were written, and a deployment whose `.env` lacks one is left
  alone, with nothing written. An address the api would refuse is refused here too.
- **It cannot be Perch's origin by mistake.** The same origin in both settings stops the start, and so
  does the port of Perch's own web dev server in laptop mode. `previewUrl` makes no such
  address. The preview listener refuses a request whose Host is Perch's own, which is what a proxy that
  leads `/p/` there would send; the price is that a proxy has to keep the port in `Host`.
- **What a dev server answers stays with its preview**, on both lanes: no `Set-Cookie` by a name Perch
  uses, no `Domain`, no `Clear-Site-Data`, and in path mode no `Service-Worker-Allowed`. In path mode
  nothing is served at `/p/<workspace>/<port>` either, only under it: that address is in the directory
  which the workspace's previews share, and how far a service worker reaches goes by the directory its
  script is in. It is a 308 to the same address with the slash, and a browser takes no worker from a
  redirect. Cookies and authorization still never go upstream. Redirects through the tunnel are moved
  under the prefix, as they were on the direct lane.
- **Admission** is the ticket, a share, or Perch's session cookie where it arrives, which lets a member
  look and does nothing more. In path mode the ticket's and the share's cookies have the preview's path,
  so two previews keep out of each other's way. On a hostname of its own over https they are
  `SameSite=None; Secure; Partitioned`, because two names under a tunnel provider's domain are two sites.
- **An open Preview tab renews the ticket; nothing else does.** On another hostname than Perch's, which is
  a `PERCH_PREVIEW_URL` of its own as well as every preview domain, a ticket is all a member has, and it
  lasts a quarter of an hour. The tab hands over a newer one every five minutes, behind another window
  too, at `/__perch/ticket` on the preview's origin, which sets the cookie and asks no dev server. The
  page under preview has none to bring, so access ends once the tab is closed and the last ticket runs
  out, and sooner with the session or the membership. Of the ticket on the address and the one in the cookie
  the longer-lasting counts, because a page that reloads itself brings the one it was opened with.
- **What was opened ends with what let it in.** Sockets, and answers of no stated length such as event
  streams, are kept by whose right opened them and closed on `member.removed` and
  `preview.share_revoked`. They also close when a share's time is up, and when the session or api token
  that opened them ends, through the `CredentialWatch` that Perch's own sockets use (ADR-0199). A ticket
  carries the session or token it was minted for, and is worth what that is: a sign-out ends the ticket
  and what it opened. A preview asks for the credential's own row on every request, not only for a
  socket, because the door cannot tell which answer will be a stream until the dev server gives it; that
  is one indexed read beside the ones it already makes. A share needs its maker to be a member, on use
  and in the list; it is not revoked, so it works again if they come back before it expires.
- **The Preview tab says when it cannot reach the origin**, and what to look at: the port when previews
  are on Perch's own host, since a container started with only its first port published is the ordinary
  case, and the name, with its DNS and its certificate, when they are on another. It asks for anything at
  that origin and takes any answer for yes. A yes stands until somebody reloads the preview, so that one
  failed request does not take a page away with what was typed in it.
- **The inspector** already named the pane's origin to the page. The pane now also checks that a message
  comes from the preview's.

- **Pages on port 5173 are not Perch's.** ADR-0172 let laptop mode take them for its own, because
  Vite serves Perch's web app there while Perch is being developed. It is also where most projects'
  dev servers are, on the same host and so with the same cookie. Only an api that `bun run dev` started
  (`PERCH_WEB_DEV`) trusts it now.

**What is left.** Cookies know hosts and not ports. A page's script can set a cookie on the host, or on a
parent domain it shares with Perch, that Perch is then sent. A browser sends the longer path first, and
better-auth takes the first of two by one name (checked, on http and on https). Its cookies are signed and `HttpOnly`, so nobody else's
session can be made, read or overwritten, but a page could put its author's own session in front of the
viewer's. The `__Secure-` prefix over https only keeps out pages on http. A preview origin on a domain
Perch is not under closes this. Path previews also share one origin with each other, and only a preview
domain separates them. `docs/security.md` says both. Perch's own cookies keep their scope: narrowing
them is a change to sign-in, not to previews.

Path mode never carried Vite's hot reload with `base` or `server.hmr.path` alone, as ADR-0084 said it
would: Vite expects the prefix that the proxy takes off. `docs/previews.md` has a configuration that
works, and an end-to-end test runs it.

**Rejected.** `<port>--<slug>.localhost` names, and `localhost` against `127.0.0.1`: Safari and WKWebView
do not resolve the first, and drop the cookies of the second in a frame. A CSP `sandbox` without
`allow-same-origin` on Perch's origin: module scripts, storage and the cookies of every subresource
break. Trying the listener's port before the boot, to know it earlier: something else can take it in
between.

**Evidence.** `apps/api/test/preview-origin.test.ts`, `apps/api/test/preview-listener.test.ts`,
`apps/api/test/preview-rights.test.ts`, `packages/preview/test/preview.test.ts`,
`apps/web/test/preview-pane.test.tsx`, `apps/cli/test/init.test.ts`, and in a browser
`e2e/preview-origin.e2e.ts` and `e2e/preview.e2e.ts`, at a desktop and a phone viewport. The shipped
`Caddyfile` was run with Caddy 2.11.4 over TLS in front of `perch dev`.

## ADR-0198: A bot acts for the person who asked, a card asks nothing, and a socket reads what its token may

**Status:** accepted; amends ADR-0096, ADR-0112, ADR-0119 and ADR-0176 · **Task:** code review, step 1 · **Spec:** §1.6, §5.3, §5.4, §7.1, §7.3, §9.1

**Context.** Spec §5.3 says bots see only the channels they are in. It does not say whom they see them
for, and a shared bot is in more rooms than any one person who talks to it: private channels, and a chat
with everybody who ever opened one. Two neighbours of the same question were open too. A webhook's card
was read by the triggers as if a member had typed it. And the Bot API's scopes were checked on every call
and not on the socket.

**Decision.**

- **Every run knows who it acts for.** `RunInput.askedBy` is the author of the message, or whoever put
  the reaction there, or the person at the Forge's test chat. A tag by a bot hands that person on, by the
  `mention` and `fan_out` tools, in a reply and in a `chat_post` elsewhere, so the end of a chain can do no
  more than its beginning could. The person is remembered beside the message the tag travels on, in
  process, as a tag's mode is (ADR-0097). A restart forgets them, and then there is nobody.
- **Outside its own room a run reaches what that person could.** One function, `channelNamed`, answers
  for `chat_read` and `chat_post`, for native and code bots alike: the bot is installed there, and the
  person may open the channel (`visibleTo`) or write in it (`requireWriteable`, so a public channel has to
  be joined first, as it does for them). A DM or a group is never a target from another room, not even its
  own person's: what is said in one is said to the bot there. The refusal does not say which rule it was,
  since that would say a private room exists.
- **With nobody behind a run, there is its own room and the public ones.** That is a schedule, a webhook,
  the bot's own arrival, and a tag by a bot outside Perch. The last is stricter than handing on the person
  whose message started the thread: a program with a token may post in a thread at any time, and nothing
  shows which ask it is answering, so Perch does not lend it anybody's access.
- **A schedule runs in no chat its bot's owner is not in**, named or fallen back to. The prompt is the
  owner's, and people open a chat with a bot without anybody having decided to schedule something in it. A
  private channel stays allowed: somebody who could open it put the bot there.
- **What a bot is told in a room not everybody can open is recalled only there.** `remember` files a
  `global` memory under the channel unless the channel is public. `global` memories written before this
  are recalled outside a private room only if the message they came from was in a public one.
- **`GET /bots` lists the rooms the caller can open.** So does everything else that answers with a bot,
  and `…/runs` leaves out `trigger_ref` for a run in any other room. The bot's owner and admins are no
  exception.
- **A card is nobody's word.** `mention` and `keyword` do not fire on a `system` message, as `dm` never
  did: the `webhook` trigger is how a bot opts in. In a conversation shown to a model a card is wrapped by
  `untrusted()`, and the session an agent bot opens for one gets the same wrapping, with a line that says
  what it is. That makes ADR-0119's last sentence true. A card puts nothing in a person's inbox or on
  their phone either. A tool's answer, which a bot posts into the thread as it came once somebody approves
  the call, was a second way in, and so was the reason a call failed: both go inside an `<untrusted>` span,
  where handles and keywords are not heard. A bot's own cards are the third: the permission it asks for and how
  its session ended are Perch's sentences around an agent's words, so of what a bot posts only its `text` blocks name
  anybody.
- **The Bot API has a `system` actor**, `{type: "system", name: "Perch"}`. It has no id. The row's author
  id is the admin who made the endpoint, or whoever started the race, and neither said what is on the card.
  `conversations.history` answers `author_id: null` for the same reason.
- **The socket keeps the token's scopes.** `BOT_EVENT_SCOPES` says what each event takes, and
  `deliversTo`, which every transport asks, checks it. The rule is the scope of the call that would answer
  with the same thing: `chat:read` for `message.created`, `app_mention`, `reaction.added` and
  `interaction.received` (a block's answer is in `conversations.history`), and `channels:read` for
  `channel.joined`. No call reads a session or a board, so `session.completed` takes `sessions:open` and
  `work_item.updated` takes `work:write`. An event without its scope is left out, not refused: there is no
  call to answer.

**Rejected.** Letting the bot's owner's access decide: a shared bot would then read the owner's private
rooms to anybody. Keeping the person on `bot_chains`: a hop says who tagged whom, but not which of a bot's
messages it was that tagged, and two people asking the same bot in one thread would be confused with each
other. Moving old `global` memories in a migration: the message they came from answers it at recall, and
nothing has to be rewritten.

**Spec deviations.** §7.3 lists no scopes for events and no `system` actor; both are additions. A token
minted without the scope an event now takes stops hearing it, and needs to be minted again.

**Not done.** What a bot does with what it hears is still its owner's to write: a persona may say to repeat
a room's messages elsewhere, so putting a bot in a private channel trusts its owner, and `docs/bots.md`
says so. A run acts with the person's access in the thread they asked in, and other people may have
written there too, so what it was asked to read lands where all of them see it. Whom an agent bot's
session runs as is ADR-0196's: the bot on a hosted runner, its owner on the owner's own machine. `global`
memories with no message behind them (a schedule, the test chat) cannot be placed and are still recalled
anywhere.

## ADR-0199: What a membership gave ends when it does, and a socket ends with what opened it

**Status:** accepted; amends ADR-0046, ADR-0054, ADR-0066, ADR-0073, ADR-0112 and ADR-0147, extends ADR-0162 · **Task:** code review, batch members · **Spec:** §1.6, §3.2, §3.4, §5.1, §5.2, §5.7, §6 (`invites`, `channel_members`), §7.1, §7.2, §7.3, §7.6, §7.7

**Context.** Removing somebody from a workspace deleted one row. Whatever they had been given on the
strength of that row stayed: their places in its channels, invites, connected computers, keys and
tokens, and the terminals they had open. ADR-0162 had already said that leaving a workspace ends an
api token bound to it; nothing said it of the rest. In the same way a socket was let in once, and
nothing closed it when the session or token that let it in was over.

**Decision.**

- **One transaction, then one event.** `removeMember` takes the membership, the person's
  `channel_members` rows, the unused invites to them and from them, and the runners they own in that
  workspace (tokens cascade), under the workspace's row lock. `member.removed` follows, and whatever is
  open closes on hearing it: subscriptions, terminals, the machines' links and data streams.
  `channel.updated {changes: ["members"]}` goes out for each channel they were in. Leaving is the same
  path. There is no way to disable or delete an account today; one that is added has to go through
  `removeMember` for each of the person's workspaces first.
- **What a credential is worth is asked when it is used**, as ADR-0162 does, rather than revoked by a
  sweep: a virtual key while its person, bot or runner is in the workspace, a connect token while the
  machine's owner is, a bot token while whoever minted it is, a provider sign-in while whoever started
  it is. Nobody has to remember anything, and coming back brings a key back with them.
- **A bot token is its maker's.** Any member can make a bot, private by default, and mint it a token,
  and an admin cannot see a private bot to revoke one. The price is that a bot an admin set up stops
  answering when that admin leaves, until somebody mints it another token. The list on the bot's card names who
  made each token and says which ended and why, because that is where somebody looks. A virtual key for a bot is
  different: only admins mint them, every admin can see and revoke them, and it buys model calls, not
  the channels. It lives as long as the bot.
- **The inbox and push ask the workspace, not only the channel**, before they tell anybody anything, and
  so does a background session's notification to its owner. The inbox list and its single items leave
  out workspaces the person is not in. The rows are kept: a removal is often undone.
- **An invite is somebody's word.** `invites.invited_by` (migration 0041) records whose. It goes with
  them, and with a role that can no longer give it, and accepting asks once more what the sender may
  give today. Accepting, cancelling and removing take the same row lock, so they take turns and an
  invite that was cancelled let nobody in; marking an invite used is refused when it is not there to be
  used. Accepting ends the other invites for that address. An invite for a member is a 409: changing
  their role is what was meant.
  The list and the cancel route are under `members.invite`; the link is shown once, as before. Invites
  from before the column have no sender to ask about and run out within their week.
- **`invite.created` and `invite.cancelled`** are additive to §7.7, with ids and the role. The address is
  left out, because every member hears the workspace's topic.
- **The migration does it for people who left before.** It takes their channel places and machines, and
  unused invites older than the one that address joined with. A newer one may be a real invitation back.
- **A shell ends for good on removal, and only then.** `pty.end` is additive to §7.6: every shell one
  person has in one workspace, with its descendants, and their tmux servers, found by name in every
  project directory because they outlive the runner's process. The kill is made as the person's own
  uid: which processes those are is something their programs have a say in, and the agent is root.
  `pty.close` keeps its meaning, and is what an older runner is asked. Signing out or revoking a token
  closes the terminal and leaves the shell its grace period, since the person is still a member.
- **A runner that is away then does it when it is back.** The transaction that removes somebody also
  writes down, for each runner that may have shells of theirs, that it has them to end, and that is
  crossed off when the runner says it has. A call that failed or was cut off is still there, and so is
  one an older runner did not know. Whatever is left is asked for when the runner registers. Somebody
  who is a member again by then is asked about first and keeps what they have, and a shell of theirs is
  not opened while the end of the old ones is under way. The note is a one-off row of the job queue
  with a key of its own: the queue is what already holds work across a restart of the api, a backup
  leaves its one-off jobs out, and no table is added. No worker polls for it, since only the runner's
  registering says there is somebody to ask. A runner that is removed takes its notes with it. The
  in-process runner has none: it is away only when the api is.
- **A socket holds on to its credential** (`CredentialWatch`). better-auth's own hook on a session's
  deletion and the token route end it at once, and a token's expiry is a timer. better-auth names at
  most a hundred of the sessions it ends together, old ones included, so the hook also has every open
  socket looked at, once for however many it is called for. Otherwise the row is
  looked at before a client's op is acted on, and for all open sockets once a minute in one query a
  kind. Delivering an event asks nothing. It is the row and never the cookie, which better-auth keeps
  readable as signed in for five minutes, so an upgrade is refused on that basis too. A terminal
  accepts a look up to a second old, because its ops are keystrokes. **A look that could not be made is
  "not known", which is not "no".** No socket closes for it. Any other op is answered with an error; a
  key goes through, because one left out of the middle of a line leaves the shell another command to
  run, and the next look that answers still closes the terminal. The watch is in the process and not on
  the bus: sessions and tokens belong to no workspace, and the minute's look covers a second process.
  What a preview keeps open holds on in the same way (ADR-0197).
- **Checked on both sides of a wait.** Where an answer from the database or a runner stands between
  letting somebody in and being on the list that a removal looks through, the question is asked again
  once on the list: subscribing, opening a terminal, registering a runner.

**Rejected.** Deleting a private channel nobody is left in: it would delete what was said there. It
stays, unreachable, and who may open one is a decision of its own. Revoking keys and tokens in the
transaction: more writes for the same answer, and a removal made by mistake could not be undone. A bus
event for the end of a session: §7.7 is workspace events, and every member would hear it. Ending the
person's coding sessions: a run may be the team's work, its tools already stop answering without the
membership, and nobody outside can steer it. Working out what a runner still has to end from the audit
log's removals since it was last seen: the log is pruned where somebody asked for that, a runner's last
heartbeat says nothing of a call that failed before it, and what has been done would not be recorded.

**Not done.** A program somebody detached from its shell on purpose is not found by its shell;
restarting the runner's container ends it, and `docs/security.md` says when to.

## ADR-0200: What Perch hands on, it hands to the one it is for

**Status:** accepted; amends ADR-0106, ADR-0122, ADR-0171 · **Task:** review, first step (code) · **Spec:** §1.6, §3.2, §3.5, §5.1, §5.5, §7.6, ADR-0069, ADR-0070, ADR-0195

**Context.** A review of v0.4.0 found four places where something trusted acted on a name somebody else
chose: a repository's URL, a path in a shared directory, a statement's first word, the folder a
program is started in. ADR-0171 had written the first one down as the api's to do.

**A connection's token goes to the hosts the connection is for.**

- **The connection says where, never the project.** Every member may use a workspace connection and
  name any repository, and `repo_url` is any member's to change. So a manifest has `git_hosts`
  (checked by its schema), and a connection with an `api_base` of its own is for that host, scheme and
  port instead. GitHub Enterprise with data residency has its API on `api.` in front of the forge's
  name, so the name without it counts too: whoever answers for a host answers for the names below it.
- **One helper, before the mint.** `ConnectionsService.gitCredential` serves clones, pushes, Open PR and
  an agent bot's shipping, `repositoryToken` the calls about pull requests. A wrong host, or a provider
  with no `git_hosts`, is a 422 naming both sides. A clone gets it before there is a project.
  `perch connectors check` notes a manifest that names none: a note, not a warning, as most providers host
  no repositories.
- **A clone goes to the project's address, and a push does not.** So a clone wants the https one, and for a
  push or Open PR the project may be known by its ssh address, as after a clone with the deploy key: the right
  host is enough, and the runner looks at the URL git really pushes to. A name out of somebody's ssh config
  (`github.com-work`) is a host like any other to Perch, and stays refused; the message says so.
- **The address can be changed where it is shown**, in the Git panel, by everybody who may update the project
  (`projects.update`, as `PATCH …/projects/{p}` has it). It moves no push: that is still the checkout's
  remote, and the form says so.
- **The runner holds the push to it.** A push reaches the checkout's remote, which a member changes in
  a terminal. `git.push` takes `auth: {kind: "connection", token, origins}` (additive to §7.6) and every
  push URL has to be on one of the origins, which ends ADR-0171's trust on first use. It is a kind of
  its own because a field would be dropped in silence by a runner from before it; an unknown kind is
  refused, and the api says the runner is out of date: a 409, `runner_outdated`. The API document lists
  it and the 422 for pushing and for Open PR.
- **One reading of a URL on both ends** (`packages/events/src/git-remote.ts`). Case, the default port and
  the root dot make no difference; what two programs could take for two hosts is read as none.
- **A member's own machine is another host.** Any member may connect one, and what it is sent is its
  owner's to read. It gets the tokens of its owner's connections and nobody else's. A clone with the
  workspace's connection or deploy key runs on a runner of the workspace's; Open PR there pushes with
  the machine's git sign-in while the token stays in the api.
- **An agent bot's guess** takes a connection that is for the repository's host and whose token the runner
  may hold, so on its owner's machine a connection of the owner's goes before a workspace one somebody else
  made. A provider's name in its spec is a guess of the same kind. "The only one" counts among git
  providers, and is never for the host by then: it is what lets the card say which host it is for.

**The database panel calls only functions that read.** The rule was the first word and a list of words
that write, and a `select` runs whatever it calls. `read-only-sql.ts` takes a statement apart as
PostgreSQL's scanner does and refuses, by name and as a 451, a call to anything but a list of
PostgreSQL's own functions that read. A list of the harmful ones would miss every function a project
wrote itself. Row locks are refused; strings and quoted names no longer count as words that write. A
manifest's `db.read_only_params` ask the provider for a read-only mode of its own as well (Supabase's
`read_only=true`), for the panel's calls alone. ADR-0106 was right not to trust that mode by itself; as
a second layer it sees what the text does not say, such as a view that calls a function.

- **How the list was made.** From the chapter "Functions and Operators" of PostgreSQL 18's manual, section
  by section, with the types that are written as a function. A function is on it when the manual says that it
  only computes from its arguments or reads what the server knows. It is left out when it changes
  something, a session's settings and transaction numbers included, waits or takes a lock, signals, reads
  the server's files, or runs text as SQL. The list goes by names, so one form like that keeps out the
  whole name (`ts_rewrite`). What other chapters document, `pg_stat_get_…` for one, has a view that says the
  same, and an extension's functions are never on it.
- **How to extend it.** `apps/api/test/fixtures/postgres-functions.ts` holds every documented name by
  section, how they were taken out of the manual's source, and the ones left out with the reason. A test in
  `deploys.test.ts` fails on a documented function that is in neither list, and on one that is let through
  while PostgreSQL itself (PGlite's catalog) calls it volatile, unless somebody looked at it and wrote it
  down. Bring the fixture up to a new manual, and the test names what is left to decide.
- **`log` and `broadcast` go by their full name.** They only compute, and they are the two built-ins a
  project is most likely to have a sibling of that writes or sends; PostgreSQL would pick the sibling for a
  text. `pg_catalog.log(total)` can be nobody else's, and the refusal says to write that.
- **What only looks like a call is let through by its place.** SQL's own forms (`json_value`, `json_table`,
  `xmlelement`) are words PostgreSQL takes for nothing else when they are not quoted. A name with brackets
  straight after the bracket that ends a table in a FROM clause (`unnest(tags) t(tag)`,
  `(values (1)) v(id)`) names that table and its columns: the grammar has no call there. After
  `distinct on (…)` and `operator(…)` it has one, so those stay refused, and so does a name after a plain
  table (`orders o(id)`), where `as` settles it.
- **EXPLAIN ANALYZE is allowed for what is allowed without it.** It runs the statement and nothing else, so
  the same checks hold, and what it runs has to begin with a read of its own. The spelling `analyse`
  stays refused, and the answer names the other one.
- **A refusal says what to write in its place.** For a call it says that the name is not on the list, which
  is true of a harmless one too. For a name after a table it begins with the `as`. For a statement that
  cannot be read for certain it says which part cannot, such as a backslash before a quote.

**The root agent makes its directories, and enters a member's as the member.**

- A project's directory is made without `recursive`, which takes a link for the directory it was asked to
  make, and anything already there is refused. `<project>.worktrees` is root's like the project's own,
  taken over with `lchown` where git had made it for a member; a worktree is created, removed or worked
  in only where both names are real directories. `worktree.create` answers an existing one only when
  git lists it, and what git will not remove is removed with the member's rights.
- Whoever starts a process enters its directory first, and that was root, past the 0700 of a home a link
  led into. `asUser`, `asUserGit` and `perch-as` take the directory, and a shell enters it after the drop.
  `apps/runner/test/env.test.ts` fails on a spawn with a directory the helper was not told.
- `.perch/project.json` and `devcontainer.json` end up in a record the whole workspace reads, so "the
  member could open it" is not enough: they are read from inside the project, as files of 256 KB at the
  most, with the reason in `config_error` or `status_message`. The record keeps a devcontainer's `name` and
  `postCreateCommand`; rows from before are narrowed when they are read, so no migration is needed.
- Every file read or written for somebody goes through `apps/runner/src/files.ts`: opened without waiting
  and judged by the descriptor. A pipe in a project stopped the event loop, and with it the workspace.

**The binaries read nothing where they are started.** A program from `bun build --compile` runs the
current folder's `bunfig.toml` preload and loads its `.env`. ADR-0195 turned both off in the image;
`scripts/compile-flags.ts` does it for `perch` and `perch-desktop`, and names `tsconfig.json` and
`package.json`, which are off by default. Running from a checkout still reads `.env`. Whoever had
`PERCH_DATA_DIR` in one gets an empty Perch in `~/.perch`, so the commands that go by such settings say on
stderr which `PERCH_*` names the file has that they were not given (`apps/cli/src/dotenv.ts`): names only,
never a value, and only from a plain file.

**Rejected.** Comparing with `project.repoUrl` alone: it is not where a push goes. An `origins` field on the
existing `token` kind: an older runner would push without looking. A capability flag for it: the
capabilities' schema is strict, so a newer runner could not register with an older api. Wrapping the
panel's statement in a read-only transaction: it takes several statements, and does not hold back a
function that reaches the network. The sticky bit on `<project>.worktrees`: a member could no longer
close a worktree another one opened.

**Not done here.**

- A view, an operator or a column computed by a function of the project's own (`orders.total` for
  `total(orders)`) looks like a plain read. Only the provider's own read-only mode stops one that writes, and a
  connector without `read_only_params` has none.
- The list is PostgreSQL 18's, and an older server lets a project take a name that came later:
  `array_sort` on 17 or `json_value` on 16 is the project's own. The names say what they compute, and
  only the provider's read-only mode stops one that does something else.
- `npx perch-dev` runs under the machine's Bun, which reads the current folder before any of Perch's code.
  The package is not published yet; it needs a launcher before it is.
- Between the runner's look at the push URL and the push, `.git/config` can still change (ADR-0171). Perch's
  credential helper answers for the checked origin only, so the token does not follow.
- `git_hosts` has no answer for a forge whose API and repositories are on two unrelated hosts when it is
  reached through `api_base`; a manifest of its own in `PERCH_CONNECTORS_DIR` names both.

## ADR-0201: The runner reads a command's output through a pipe of its own

**Status:** accepted · **Task:** code review, runner · **Spec:** §7.6

**Context.** `exec` drops what a command writes past its limit, so that one that never stops does not
fill the runner's memory. The test of that failed on GitHub now and then, by 600 to 800 MB, and a first
answer blamed garbage that had not been collected yet. It was not that. Bun's reader empties a pipe
before it hands anything over, and a pipe that a fast writer keeps filling is never empty: single pieces
of 158 MB were measured, all of it in memory before there was anything to drop. Reads that find bytes
waiting also settle without the event loop turning, so for as long as the command went on nothing else
had a turn, the command's own time limit included.

**Decision.** On Linux with glibc the runner makes the pipe itself (`pipe2` through `bun:ffi`, as
`identity.ts` and `flock.ts` already reach libc), gives the command the writing end, and reads the other
end without waiting, 64 KB at a time, with a turn for everything else after each piece
(`apps/runner/src/output.ts`). An empty pipe is looked at again after 10 ms. `exec` and a project's
`postCreateCommand` use it. The bytes that are kept, the text that says there was more and what happens
at the time limit are as they were.

**What is left.** macOS, Windows and musl keep Bun's reader. Making the reading end not wait takes
`fcntl`, whose variadic argument `bun:ffi` cannot pass on Apple silicon, and Windows has no such pipe.

**Evidence.** `apps/runner/test/exec.test.ts`: memory under a flood, everything else having its turn, and
output arriving whole with no descriptor left open. Under the same flood on one machine: 4 MB held in
place of about 20, and 6 to 14 ms between turns in place of 50 to 100.

## ADR-0202: What an agent wrote is on its branch before anything is taken away, and only what is there lands

**Status:** accepted; amends ADR-0130, ADR-0131, ADR-0177 and ADR-0196; amended by ADR-0227 (what is read) · **Task:** code review, work queue · **Spec:** §1.6, §4, §5.7, §6 (`work_items`, `merge_queue_entries`), §7.1, §7.6, §7.7

**Context.** ADR-0130 gives an item's worktree back when the item closes, because "a checkout is a place
to work, not the work". That holds for what is committed, and an agent edits files and stops: nothing asks
it to commit, and nobody else could, since the Git panel works in the project's own directory. So Done
on a card removed the only copy. The merge queue ran the checks on those files and then landed the
branch, which had none of them, and said so was landed. It landed by checking the base out in the
directory people have open. And the turn it promised the agent went to a session that had always ended.

**Decision.**

- **A round's end commits what the round wrote**, for the sessions of a work item, however the round
  ended: in the item's worktree, on the branch that is checked out there, as the session's owner, with the
  session's title as the message. Before the project's tests run, so that what they leave behind is not
  in it, and before the session says it has ended, which is what moves the card and measures a race.
- **Through the gate shipping has.** `keepWork` (`apps/api/src/services/keep-work.ts`) scans before it
  commits, and a finding is one `policy.violation`. The runner answers with the tree a commit would have
  and its diff, and commits only that tree, so what is written between the look and the commit is not
  committed unread. The tree comes from a copy of the worktree's own index: a file staged past
  `.gitignore` would be committed, so it is read. The project's own git hooks run. A change of more than
  4 MB is refused: the answer is one message on the runner's socket, which closes on one of 16 MB with
  everybody's terminals on it, and an agent that installed its dependencies where no `.gitignore` names
  them has more than that.
- **What cannot be committed stays, and the item says so.** `work_items.uncommitted` (migration 0042) has
  the branch, the directory, a reason (`secret`, `refused`, `runner`) and the detail. The next look that finds
  the work on a branch clears it. It is a column and not a message, because most items have no thread.
- **Nothing gives a worktree back without looking first.** `dropWorktree` is the one door, for items and
  for races, and it calls `keepWork`. Behind it the runner refuses `worktree.remove` while something there
  is uncommitted, or committed where no branch, tag or remote has it, unless the call says `discard`. Only
  the queue says that, of a directory it has just made itself and nobody has been given since. A directory
  whose branch is landing is not given back until the landing is over.
- **A repository inside the worktree is looked into.** Git commits which commit of it is checked out and
  nothing of what is in it, and then calls the worktree clean. One that an agent made there, or worked in
  without pushing, is refused by name; a submodule or a clone as its remote has it is not in the way.
- **One thing at a time in each worktree**: a look, a removal, and a session being opened in it. An item
  that is opened again and handed on while its directory is going gets it once it is gone, made anew.
- **Closing an item stops its agent for good.** A round that is stopped while the project's tests run is not
  sent their failure as its next turn. A session with no round to end it is ended: one that is still being
  started, and one the testing loop had given up on, which the queue does not take for an agent at work. A
  start that read the item before it was closed does not take it.
- **Two new runner methods, not a `worktree` field on `git.status` and `git.commit`.** A runner from
  before the field would drop it and commit the project's own directory, which is other people's. It answers
  that it has no such method, the item says that the runner is to be updated, and nothing is removed.
- **A landing has a directory of its own.** The rebase runs in a worktree made for it and removed again,
  and only when the base has moved. Then the base moves: with `git merge --ff-only` where it is checked
  out, else by its ref. The project's directory is never switched. A branch is moved to what landed, in
  its own worktree too, but not under somebody who has it open in the project's directory.
- **A project directory on the base follows, with uncommitted edits in it too.** The rule was going to be
  "only when it is clean". But a base that moves under a directory that stays makes `git status` there
  show the landed work as deleted, and the next `git commit -a` would take it out again; and not landing
  at all while somebody has one line they have not committed is the fault this started from. Git's fast-forward leaves edits in
  other files alone and refuses when they are in the way. Then nothing lands, and the entry names the files.
- **`conflict` means that the two sides disagree**: git left unmerged files. Every other refusal is `runner`,
  which no agent is asked about.
- **An entry with nothing to land fails and says so**, and one with uncommitted work in the branch's
  checkout fails before the checks and names the files. So does one whose agent has a round going; the
  item stays where that agent has it. One whose item was cancelled ends as `cancelled`, and that is
  asked again after the checks, which may have taken a quarter of an hour.
- **`DELETE …/merge-queue/{entry}`** takes a waiting branch out, and `merge.cancelled` is additive to §7.7.
  A partial unique index gives a branch one place in the queue; the migration takes spare ones out first.
- **Asking the agent is a new session when the old one has ended**, which is every session of an item: on
  the same item, branch and engine, told what broke and what the item is. The rule that only the owner
  queueing it asks for that stands (ADR-0196). `queue_card` says `asked`, and the entry's `session_id`
  becomes the session that was asked.
- **An item lets go of a session that is over**: when the item is closed too, and when the session failed
  and somebody hands the item to an agent again, which ends the failed one. A restart marks an unattended
  session that was between rounds as interrupted, since what was about to send its next turn is gone.
- **Whoever moves an item says so.** `WorkService.moveTo` publishes what every other move does, for the queue
  and for `race.decided`, and closing or removing a cycle or a module publishes `work_item.updated` for each
  item that was in it. An agent that fails while it is asking leaves its item in **Needs you**, so the board
  listens for the session's own word too.

**Rejected.** Telling the agent to commit: a prompt is a request, and the ones that forget are the point.
Committing only when the item closes: by then the queue has run the checks on files that would not land.
`git stash` for what cannot be committed: it is out of sight in a list all worktrees share. Keeping a
branch waiting while its agent works: a queue that waits on one agent is what ADR-0131 set out to avoid.
Running the checks in the landing's own directory: it has none of the dependencies the agent installed.

**What is left.**

- A check, or a test of the testing loop, that leaves files `.gitignore` does not name makes the worktree
  dirty, and the branch is refused the next time it is queued. Perch cannot tell those from somebody's work.
- A session in the project's own directory (a repository with no commit yet) has nothing committed for
  it. Other people's changes are in that directory.
- What `.gitignore` names goes with the directory, as it does for `git worktree remove`.
- A worktree that was kept goes when its item is next closed; there is no button that discards it.
- An api that stops while the checks of a branch queued by name are running leaves the worktree it made for
  them. `git worktree remove` in the project's terminal takes it away.
- The queue has no screen of its own. Its card is in the item's thread, and `DELETE` is for the API.

**Spec deviations.** `worktree.status`, `worktree.commit` and `discard` on `worktree.remove` are additive to
§7.6, `merge.cancelled` to §7.7, `uncommitted` to §6.

**Evidence.** `apps/runner/test/git.test.ts` (landing, and what is in a worktree and nowhere else) and
`identity.test.ts` (one member commits and removes what another left), `apps/api/test/worktrees.test.ts`,
`apps/api/test/merge-queue.test.ts`, `apps/api/test/work.test.ts`, `apps/api/test/planning.test.ts`,
`apps/api/test/restart.test.ts`, `packages/db/test/merge-queue-unique.test.ts`,
`apps/web/test/item-panel.test.tsx`. On Postgres 16, one branch queued by two presses at once had two
places in 18 of 20 tries without the index, and in none of 20 with it.

## ADR-0203: What an agent did is on its own branch before anybody else touches it

**Status:** accepted; amends ADR-0087, ADR-0122, ADR-0130, ADR-0132, ADR-0137, ADR-0140; amended by ADR-0227 (what is read) · **Task:** code review, shipping and races · **Spec:** §1.6, §5.1, §5.3, §5.5, §5.6, §5.7, §7.6, §7.7

**Context.** §5.7 says that every session runs in its own git worktree. Three things that end in a commit or a
push did not go by it. An agent bot worked in the project's shared directory and shipped whatever was in it. A
race measured commits that no engine makes, landed an empty branch and threw the losers' work away. And the
answer to a review stayed uncommitted in a directory no panel shows. The push itself had gates at one of its
four doors.

**Decision.**

- **An agent bot's session works in a worktree of its own**, on hosted and local runners alike: a branch
  `<handle>/<what was asked>-<eight random characters>` from the project's default branch. Shipping reads,
  commits and pushes that worktree. The shared directory is never committed whole and never switched for a bot.
  One exception, and it ships nothing: a repository without a commit has no branch to start one from, so there
  the bot writes where a work item's agent does (ADR-0130), and the card leaves the commit to a person. A
  session opened before this is treated the same.
- **`git.commit_branch` is a method of its own** (additive to §7.6): everything in a branch's worktree,
  committed on that branch. A `worktree` field on `git.commit` would be dropped in silence by a runner from
  before it, and that runner would then commit the shared directory. An unknown method is refused, and the api
  says to update the runner. It is refused too when the agent moved the worktree to another branch, which could
  be anybody's, or left a conflict in it. `git.status` takes a `worktree`, and its answer names the branch, so
  an old runner is found out; `git.diff` can compare with where two branches parted (`merge_base`), and refuse
  to answer above a size (`max_bytes`).
- **What is not read is not committed.** Everything a branch would bring since the remote last had it is read
  for secrets in one diff, untracked files and the agent's own commits included. Above 4 MB of text the diff is
  refused, and so is the commit. That stops an agent's `node_modules`, too.
- **A commit of ticked files is `git commit --only`** with each path taken literally. The scan covers what a
  path names, a folder included.
- **`pullRequest: false` means "on its branch, not pushed"**. It used to mean "in the shared directory,
  uncommitted", and in a worktree nobody would have found it.
- **A bot's directory is given back when its session ends**, if everything in it is committed and nobody has
  forked the session.
- **An entrant's work is committed before it is measured**, by the engine that wrote it, scanned like any
  commit. A finding fails the entrant, with the reason on the card. Its directory goes only once its work is on
  its branch. What the project's checks leave behind in it, ignored files apart, is cleared when they are done:
  a branch does not land around a rewritten lock file, and the winner would have been the one not to land.
- **A race's decision can be cut short and taken up again**: claim it, queue the winner, then give up the
  others. When the queue does not take the branch, the race is open again. Only a finished entrant can be
  picked. The checks never pick one that changed nothing. A race ends as `cancelled` when every entrant failed
  or a person calls it off (`POST /api/races/{id}/cancel`; the event `race.cancelled`, additive to §7.7). At
  boot and once a minute, races that nothing is moving are looked at.
- **The push is the answer to a review, and Perch makes it**, when the round ends and after the testing loop:
  committed as whoever pressed the button, to the pull request's own branch, with no new pull request. When it
  does not go, the session is in `error` with the reason, because that is a state its owner can send a turn in.
  A round somebody stopped, or that went silent, is not an answer and pushes nothing; neither does the testing
  loop send it back to work. The directory goes once the push has gone, because git checks a branch out in one
  place and this one is somebody's. A pull request from a fork is a 422: the provider names the repository on
  both ends, and those names are compared, not the project's URL, which outlives a rename.
- **One gate before every push.** Preflight runs for the Push button, Open PR, an agent bot and a review's
  answer, on the files of the branch that is pushed: in its worktree, or not at all when it is checked out
  nowhere, which fails. The preview serves the shared directory, so for a branch in a worktree the routes are a
  row that says they were not looked at, and that row does not fail. Failing it would mean that a project with
  routes and `block` could never have an agent's pull request.
- **A push tries what it has in order**: the connection somebody chose, the workspace's deploy key for a project
  known by its ssh address, then git's own sign-in when no connection was chosen. The runner refuses a
  credential that does not belong where `origin` leads before anything is sent (ADR-0171, ADR-0200), so the api
  does not have to know which it is. The key is not given to a member's own machine, and a bot never pushes with
  a machine's sign-in.

**Rejected.** Falling back to the shared directory whenever a worktree cannot be made: it brings back what this
ends, on the one runner where it is hardest to see. An empty first commit made by Perch for a repository that
has none: it would be in the way of the history somebody is about to pull. Scanning on the runner, in the same
step as the commit: it is the better place, and it needs the policy package in the runner's image. Asking the
engines to commit: some do, and nothing could rely on it.

**What remains.**

- A review's connection and pull request number are kept in memory, not on the session. A restart while its
  answer is being pushed leaves the work in the worktree; columns on `coding_sessions` would let it be taken up
  again.
- The scan reads what a branch comes to, not each commit an agent made on the way there.
- A branch starts from the project's default branch as the runner has it. Nothing fetches first.
- An idle session of a bot keeps its directory until it ends, its bot is deleted, or the project is removed.
  While it does, git will not check that branch out in the project's own directory.
- A commit of everything in the Git panel reads new files up to a size and a number, so that it does not take
  minutes. Ticked files are all read.

## ADR-0204: An engine is held to what a session was given, and its adapter to what the real program says

**Status:** accepted; amends ADR-0076, ADR-0077, ADR-0081, ADR-0083, ADR-0139 and ADR-0196 · **Task:** code review, engines · **Spec:** §1.6, §3.3, §3.4, §3.5, §5.6, §7.6

**Context.** The adapters were written against stand-ins that were written with them, and the two agreed
with each other. The programs Perch ships do not agree with either: OpenCode 1.18.30 asks for a
permission under another name, sends the person's own words back as part of the conversation, and keeps a
turn's changes under the message that asked for them. Beside that, a session's model, its brain's
address and its connections were dropped by the engines that had no code for them, without a word.

**Decision.**

- **A session runs on the model it names, or is refused.** An ACP agent is put on it through the option
  agents give the category `model`, and the id is asked for as it is when the agent does not list it,
  since the agent knows which of its names an id belongs to. An agent's list is its maker's short one,
  so Claude's and Codex' are also started on the model where the provider is one they speak to. An agent
  that offers no such option is told by a variable (`modelEnv` in the agent table, `GEMINI_MODEL` for
  Gemini) or refuses. Claude's, Codex' and Gemini's agents and CLIs are held to their maker's brains
  (`providers` in the agent table): Claude's takes `anthropic/claude-opus-5` for its own Opus, and on an
  OpenRouter brain of that name would answer on the person's own login. The refusal comes before the
  first turn and says what the agent has. *The engine's own choice* in the new-session form is the way to
  ask for nothing.
- **What an engine cannot do is said**, in the new-session form where it is known there, and otherwise as
  a line of the transcript. The spec's events have no kind for such a line, so it is a tool card whose
  one line is the text; as `text` it would be read as the agent's answer, by the commit message too.
- **Brains on Ollama and on an endpoint of one's own run on OpenCode.** The server is started with the
  provider, the address, the model, and the name of the variable the key is in. Every model is named that
  way: for one OpenCode knows, the entry adds nothing.
- **A base URL goes where the provider's own agents read it**, without the version for those that add
  it. In `OPENAI_BASE_URL` whatever the provider, a proxy's key went to the provider's public address. An
  OpenAI key always comes with its address: a project may have an `OPENAI_API_KEY` of its own, and
  not an `OPENAI_BASE_URL` (ADR-0196), so that is how a runner knows the key is the brain's.
- **Codex gets a brain's endpoint and key over ACP** (`providers/set`), and its CLI as a provider of its
  configuration that names the key's variable. It reads neither from its environment, and signing it in
  with a key writes that into the person's home, over the login that was there.
- **A session's MCP servers are on an OpenCode server of its own.** OpenCode offers what a server knows to
  every session on it, and these act through one session's grants. They are added over its API: in the
  configuration they would be in the environment of everything the agent starts. It costs a process of
  some 600 MB per session with connections, twice what Claude's ACP agent takes. A server the
  operator runs (`PERCH_OPENCODE_URL`) is shared, so it is given none.
- **The servers are asked for on every turn**, as ADR-0139 said they were, and an open session is told when
  they have changed, by their addresses and not their names, since two connections to one provider share
  its name; and every six hours, because a bearer lasts twelve. OpenCode moves to a server
  of its own with the conversation, an ACP agent is resumed with the new list, and one that cannot resume
  goes on without. The inline lane gets none.
- **The CLIs get no connections and no browser.** Headless there is nobody to ask before a tool acts with
  somebody's sign-in. Claude Code refuses every such call then, so the tools would be there and never
  work; letting it make them all is not Perch's to decide for the person.
- **The servers the runner starts have a password.** `opencode serve` listens on the loopback of a machine
  other members have shells on, and answers anybody as the member it runs as. It is killed when it does
  not leave on SIGTERM, because one with a round in flight does not.
- **OpenCode is started with npm's audit off** (`npm_config_audit=false`), as a server and over ACP. At
  its start it installs `@opencode-ai/plugin` beside the person's configuration and beside a project's
  `.opencode`, and that install's audit computes on the thread that answers everything else. Where the
  registry can be reached, a person's first server went silent some seconds in, for minutes, and an install
  that is cut off starts over with the next one. OpenCode has no setting of its own for the install.
- **OpenCode's question tool is off.** It waits for an answer to a list of questions, for which there is
  no event, no card and no way to reply. The agent asks in words.
- **A provider that does not answer ends the round at OpenCode's fourth try**, some fifteen seconds in, or
  at once when it says to come back in more than a minute.
- **Tokens and cost are read as each program counts them.** Over ACP a prompt's tokens are its own and the
  cost is the session's so far; `codex exec` counts the thread; OpenCode counts a step.
- **A credential that brains still name is emptied and kept as `revoked`** when it is removed, a status
  the table already had. A brain without one means the engine's own login, so taking the reference away
  changed what the brain was. The row holds no key, no hint and no address, is in no list, and goes with
  the last brain that names it.
- **The stand-ins do as the programs do**, and the OpenCode adapter's tests also run against the pinned
  binary, with a stand-in for the model alone and nothing leaving the machine.

**Rejected.** Running on the agent's own model with a line in the transcript about it: it is the price
and the provider somebody did not choose, and the policy was asked about another one. Session-unique
server names and a rule per prompt that hides the others, on a shared OpenCode: it keeps one process, and
hangs somebody's connections on how OpenCode merges rules. `session/load` for agents that cannot
resume: it plays the conversation again. A new event kind for notes: every reader of a transcript would
have to learn it.

**What remains.**

- A question of the agent's is text, on every engine.
- Which of a person's connections an agent uses unasked is the engine's own rule. OpenCode's default is to
  ask nothing; `"github_*": "ask"` in `opencode.json` changes that.
- goose, Cline and Qwen Code are held to the same rule, and were not run on a chosen model here. What
  Codex' CLI does with a connection's tools was not seen either.
- An agent's side jobs, such as a title, may use a smaller model of the same provider.
- Gemini and the CLIs take any model name; one that does not exist is refused by its provider on the
  first turn.
- A credential that goes because its owner's account is deleted from the database takes its row along,
  and a brain on it is on the engine's own login again. Perch itself deletes no account that way.
- `apps/runner/test/opencode.test.ts` skips the pinned binary on Windows.

**Evidence.** `apps/runner/test/opencode.test.ts`, `acp.test.ts`, `cli-harness.test.ts`, `diff.test.ts`,
`apps/api/test/brains.test.ts`, `agent-eyes.test.ts`, and `apps/web/test/live-sessions.test.tsx`,
`refused-form.test.tsx`. Claude's and Codex' ACP agents, Gemini CLI and both CLIs, at the versions in
`deploy/agents.json`, were run by hand against stand-in providers on one machine: the model asked for
was the model called, with the brain's key and at the brain's address.

## ADR-0205: A runner is there when it is needed and left alone while it is used, and a project stays on the one it is on

**Status:** accepted; amends ADR-0066, ADR-0067, ADR-0069 · **Task:** v0.4.0 review, hosted runners · **Spec:** §3.1, §3.2, §5.1, §7.1, §7.6, §7.7

**Context.** The hosted runner's life was decided in pieces that did not meet. The idle stop trusted a
heartbeat that always said there were no sessions, so a container went half an hour after it had started,
whatever it was doing; and only a new project asked for another, so the projects that were there were
offline from then on. A project whose runner was away had its calls sent to whichever runner the caller
could reach, where the files were not. A supervisor took every runner container on the Docker host for
its own. The runner image was fetched when somebody was already waiting, and never again. A machine's
token ended after a month however much it was used.

**Decision.**

- **Idle is when nothing is going on.** A heartbeat names the sessions open on the runner and counts
  terminals, listening servers and calls (`activity`, additive to §7.6). A tmux session counts while
  something runs in it, whoever has a tab open, and so does whatever listens on a port, whoever
  started it: work left running on purpose is why somebody has a hosted runner. A session counts until the
  runner closes it, half an hour after its last round, so a container goes about an hour after somebody
  stops. A call counts too, and one that comes after nothing is said at once: the 15 s between two
  heartbeats would be long enough to stop a container in the middle of it. A round that an earlier api
  left is work for nobody (ADR-0177), and one waiting for an answer would hold its container for good, so a
  runner that registers is told to stop the rounds this api does not have. A runner that was busy when
  last heard of and is silent keeps its container for a day; it may be the api that is away.
- **Whoever needs a runner starts it, and waits.** `projectRunnerLink`, the one place every caller gets a
  runner from, asks the supervisor and waits, 90 s at the most. That is a start (seconds), and 45 s
  for one that runs and is only reconnecting before it is replaced, and short of the 255 s that the
  server can hold a request. The alternative was a 409 that every caller, the SDKs' users
  included, would have had to try again. How far a start is stands in `runners.status`
  (`starting`, `pulling`, `failed`), which the supervisor writes and the api reads: the two share the
  database and nothing else. A download longer than the wait answers 409 with the reason, except for a
  new project, which nobody holds a request open for and which waits it out, for an hour at the most.
  `runner.starting` is additive to §7.7. Looking at what is there (whose answer a session waits for)
  starts nothing.
- **A project is bound to its runner.** Nothing is asked of another one. Where the row cannot say which it
  is (its runner was removed and made again, or the mode was changed from `docker` to `shared`), a hosted
  runner is asked whether it has the directory, and the project is bound to it when it does. A deletion
  with the runner away is written down with the row's own, as ADR-0199 does for a leaver's shells, and is
  carried out when that runner registers. What is on a hosted runner is on its volume, which outlives the
  runner's row, so it is the workspace's next hosted runner that is asked. A project deleted while it is
  being set up is removed once more when the setup ends.
- **A new project goes to the workspace's runner**, and to a member's own machine only when they name it
  (`runner_id`, additive to §7.1). A machine that happens to be connected is no choice: nobody else can
  open what is on it.
- **A container belongs to an instance.** The label is the instance's id and the name of its projects
  volume. The id alone would not do: a staging instance restored from production's backup has the same
  id and the same rows, and the volume is what the two cannot share.
- **The image is the supervisor's to fetch**, at its start, and again at every start for a name that
  moves. Containers are compared by image id and replaced when idle, never under somebody's work. A new
  one is not started in its place: whoever needs it does that.
- **A connect token is renewed by use** and is for one machine. The month stays, as the time after which a
  machine nobody uses can no longer connect; the Environments page names the day while the machine is away.
  It is counted from when the machine was last connected also where the token's own date is earlier, so a
  machine that was connected for longer than that before this is not turned away by the upgrade.
  Runners say which process they are (`instance`), and the older of two machines is closed with code 4409,
  which a runner does not come back from. ADR-0163's rule that the newer registration wins is unchanged.
- **Capability tokens are held to the api's clock**, sent in the answer to `runner.register` and carried on
  with a clock that does not jump. The alternative, some minutes of grace, would have made every token
  worth that much longer.
- **The supervisor is well when its last look at the containers was**, five minutes ago at the most. It
  serves nothing to ask, and a port only for that would be one more in the container with the Docker
  socket.

**What is left.** There are a few milliseconds between the supervisor's last look at a runner and its
stopping it in which a call can still arrive; that call fails, and the next one starts a runner. A machine
that was away for a month gets a new token by being removed and connected again, as a new machine, and
the projects on it do not follow. A runner from before this says that nothing is going on in it, whatever
is. Images that `latest` has moved on from stay on the Docker host until somebody prunes them.

**Evidence.** `apps/api/test/supervisor.test.ts` and, against a real Engine, `supervisor.docker.test.ts`;
`projects-api.test.ts` with an instance whose runners are containers; `runner-channel.test.ts`; and
`client.test.ts`, `pty.test.ts` and `ports.test.ts` in `apps/runner`. With the runner image itself: a
stopped container was back, and the call that needed it answered, in 0.7 s.

## ADR-0206: What was used is what is charged, and half an answer is an error

**Status:** accepted; amends ADR-0110, ADR-0147, ADR-0148, ADR-0172 and ADR-0173 · **Task:** code review, gateway · **Spec:** §1.6, §3.4, §5.3, §5.7, §6 (`usage_events`, `budgets`), §7.1, §7.4, §7.7

**Context.** ADR-0148 made one ledger, and three things kept it from being true. A provider reports the
usage of a stream only when it is asked to, and Perch did not ask, so a bot on an aggregator or on vLLM
cost nothing on paper. The AI SDK's text stream ends, rather than throws, when the provider fails, so
half an answer was a finished one. And only a call that finished was written down at all, which left out
the ones somebody stopped because of what they cost.

**Decision.**

- **One rule: whatever was used is recorded, however the call ended**: finished, failed, stopped by a
  person, or given up for the next brain in a chain. It holds for `/v1`, for bots and for embeddings,
  and embedding a repository now has rows and budgets like any other call. A call the provider refused,
  or that broke before the model had written anything, used nothing and has no row.
- **The provider's count where there is one, an estimate where there is not.** Four characters to a token,
  per step of a run, over what was sent and what had been written. A zero from a provider counts as
  nobody counting: no prompt is empty. An estimate says so in the answer (`Perch-Usage: estimated`, and
  `usage.estimated` in the body) and on the bus (`usage.recorded` has `estimated`).
- **One reader for a stream** (`streamCompletion` in `packages/gateway`), which `/v1` and the bot runtime
  share. It throws on an error event, on a stream that ends without its provider having said that the
  answer is over, and when its caller stops it, and it can say at any point what has been used. On `/v1`
  a stream that broke ends with an error and has neither `finish_reason` nor `[DONE]`, because either is
  how a client tells that it has everything. In a room, what a bot had written stays and says under itself
  that it was cut off or stopped; the run is an error. An answer that is not streamed is held to the same:
  one its provider ended with an error goes to the next brain, not to the caller.
- **A streamed request walks the chain until the first words arrive.** The response waits for them, which
  is what makes a `502`, and `Perch-Provider`, true. After that a failure is the caller's to see:
  starting again at another provider would put two beginnings in one answer.
- **A key lends nobody's account.** A key for a person reaches that person's own credentials only if they
  minted it. One an admin mints in their name is theirs in the ledger and the budgets, and uses the
  workspace's credentials. What a key cannot use is left out where models are looked up, so a list names
  only brains that answer and an id finds the brain that can. A key for nobody who is here, or for a
  brain that is not, is refused when it is minted, while somebody is there to read why.
- **A person's budget counts their bots**, for a bot's key on `/v1` too. A bot that is deleted leaves what
  it spent to its owner: its rows in the ledger become theirs, in the transaction that deletes it, because
  the bot's id is then nobody's and a budget must not be emptied by deleting what filled it.
- **A budget speaks once.** `budget.warning` and `budget.exceeded` go out the first time in a budget's
  window, and again when it is changed. A bot's daily cap in its own spec is said the same way, once a day.
  The process remembers, and the audit log does across a restart.
- **A model on the workspace's own hardware is free by its provider, not by its name**, and cached input is
  charged at the provider's rate for it.
- **`/v1` refuses what it would have to leave out** when the answer would be a different one: parts that
  are not text, `response_format`, `n` above 1. A `stop` goes over `chat/completions` for OpenAI and xAI,
  whose Responses API has none.
- **A log line about a failed call has the reason and not the conversation.** The AI SDK's errors carry
  the request, the answer and what was parsed of it. Those fields are replaced in every error that is
  logged, and so is their text where a message quotes it, as the one about an answer that could not be
  read does. The SDK no longer prints an error of its own beside the log.
- **A redirect to another origin drops every header that is named like a secret**, by the rule the log is
  kept clean by, since providers name theirs as they like.

**Rejected.** Reading a broken stream on for the count that may still come: most providers send none
then, and the caller would wait for it. Starting over at the next brain after some of the answer was
sent. Taking half an answer out of the room when it breaks: people were already reading it. Revoking the
keys admins have minted for others: they keep working for everything but the personal credentials, which
nobody was told they had.

**Spec deviations.** §7.4 lists five headers; `Perch-Usage` is a sixth. `estimated` is additive to
§7.7's `usage.recorded`, and `truncated` to §7.1's usage answer.

**Not done.**

- The ledger's rows do not say which are estimates, and neither does the Spending screen: that takes a
  column, `usage_events.estimated`.
- What a run spends after its bot was deleted under it is in the workspace's total and on nobody's budget.
- Images and JSON mode through `/v1`, and tools, as before.
- A run cut off by a restart of the api is ended by the next boot (ADR-0177) with nothing recorded for
  it, because what it had used was in the process.
- Anthropic charges more for writing to its cache than for reading a prompt; the table charges it as
  input. It is a floor, as it always was.

**Evidence.** `apps/api/test/gateway-v1.test.ts`, `apps/api/test/budgets.test.ts`,
`apps/api/test/agents.test.ts`, `apps/api/test/repo-index.test.ts`, `apps/api/test/logging.test.ts`,
`apps/api/test/outbound.test.ts`, `apps/web/test/usage-section.test.tsx`,
`packages/bots/test/runtime.test.ts`, `packages/gateway/test/catalog.test.ts` and
`packages/gateway/test/embeddings.test.ts`. The stand-in providers there report the usage of a stream only
when the request asks for it, as the real ones do.

## ADR-0207: A save says what it was made from, and nothing takes unsaved typing unasked

**Status:** accepted · **Task:** code review, editor · **Spec:** §4, §5.1, §5.6, §5.7, §7.2, §7.6, §7.8 · **Amends:** ADR-0069, ADR-0071, ADR-0087, ADR-0178

**Context.** People and agents work in one checkout, and the editor wrote as if it were alone there.
`fs.write` replaced whatever was at the path; a tab opened before an agent's round, or before a
checkout in the terminal, wrote the old text back with its next save. The api tells the tabs about
writes it knows of (ADR-0178), which leaves out commands in a terminal, a tab with unsaved changes, and
a project whose page is not open. Panels that write files threw away what was typed in a tab of them. A
file with Windows line endings was changed by being opened.

**Decision.** *Two additive fields on the runner's methods, one new error.* `fs.read` takes
`version: true` and answers with a hash of the file's bytes; `fs.write` takes it back as `if_match`,
compares in the turn that writes, and answers `conflict` (-32409) with nothing written when the file is
anything else by now. `null` means there is no file yet. The api passes both through on `fs/read` and
`fs/write`; the refusal is a 409 with `details.reason: "file_changed"`, since a project that is not
ready and a runner that is offline are 409s too.

- A hash and not a time: a build or a checkout that writes the same bytes again has changed nothing.
- The version is asked for because the answer's schema is strict: a newer runner still serves an older
  api. A runner older than this gives none, and then a save goes as it did.
- Without `if_match` a write replaces what is there. Uploads, templates and scripts are as they were. An
  element edit writes a whole file back for one element, so it sends the version it read.

*The person chooses.* A refused save asks which one stays: theirs, the other one, or the difference
first. Closing the question decides nothing. Saves of a project go one after the other, so that a second
⌘S goes by the version the first one made.

*Whatever else writes a file asks first* where a tab of it holds unsaved changes: a rejected hunk,
Apply, an element edit, a drafted AGENTS.md, a branch switch (ADR-0178 dropped those). What somebody
agrees to lose is the text as it was then; typing that began later stays. Restore keeps its own dialog,
which says the same. A session in a worktree changes the files there, so its rejects and restores leave
the tabs alone. `agents-draft` writes over an AGENTS.md only with `replace: true`.

*A file is saved as it was opened.* The editor holds every line break as one character, so the file's
text is kept beside its document and every edit is carried over to it: untouched lines keep their
endings, in a mixed file too, and a new one gets the ending most lines have. A code block that is applied
takes the endings of the file it replaces. The byte-order mark is the
runner's: a read leaves it out, since whoever parses the text would trip over it, and a write of text
puts it back where there was one.

*Where a link in a rendered file leads is decided in one place.* A web or mail address goes outside in a
tab of its own, a path is resolved in the project and opens in the editor, `#heading` stays on the page,
and everything else is words.

*Smaller ones.* In the Git panel ticking nothing still commits everything, but only while nothing was
ever ticked (ADR-0087): what is left of a choice can be nothing, and then Commit waits. An uploaded
folder becomes the project, so its own name is left off, where ADR-0069 kept it; `.git` is left out by
the form and refused by the api. The form sends a folder in requests of 32 MB, since one takes 128 at
most.

**What is left.** A tab with unsaved changes is not told that its file has changed until it is saved.
Between the runner's comparison and its rename there is a moment in which another process can write, and
an agent's own writes compare nothing. A file over 2 MiB has no version; it is read-only in the editor.

**Evidence.** `apps/runner/test/fs.test.ts`, `apps/api/test/project-fs.test.ts`,
`apps/api/test/element-edit.test.ts`, `apps/api/test/repo-index.test.ts`, `apps/web/test/` (editor-store,
disk-refresh, session-pane, unsaved, git-refresh, markdown) and `e2e/editor.e2e.ts` on both viewports.

## ADR-0208: A message is sent once and seen until it has arrived, and an open channel is a window that is kept

**Status:** accepted · **Task:** code review, chat · **Spec:** §4, §5.2, §7.1, §7.2

**Context.** The web client left a message to one request, read a channel as its newest 200 messages,
and read all of them again for every message event in the workspace. What was written without a
connection was lost, or arrived in another order; an answer that was lost made two messages of one;
history ended at the 200th; and a bot that wrote faster than the network answered was never seen
writing. The spec asks for persistent drafts, virtualized lists, a stable URL for every object and
Markdown in messages, and leaves how to the client.

**Decision.**

1. **A message carries an id its client made** (`client_id`, a UUIDv7), and the same id from the same
   person in the same channel is the same message. There is no column for it: the stored id is the
   api's own time followed by the client id's last two groups, 62 random bits. A request looks for it
   among its author's messages in the channel, no further back than a day before the client id was made
   (`messages_channel_created_idx`), under an advisory lock for the length of the transaction. Ids go
   on sorting by when the api stored them (ADR-0025), and a client knows its own message in the flow
   without having heard an answer. The rest of `POST` (the row, the reply count, the mention counts) is
   that same transaction.
2. **The client has an outbox**, in the browser's storage and under the person's id. One message of a
   channel is on its way at a time. No answer holds the channel and is tried again; a refusal is given
   back to its author. After an hour a page that is opened sends nothing unasked: that late, sending is
   a decision and not a retry.
3. **A conversation is a window**: a run without a gap, widened a page at a time at either end, kept by
   message id. A thread shows the message it answers only once it has been read back to it, since above
   replies that are not the first it would say that nothing is missing. The list is anchored to its end
   (`@tanstack/react-virtual`), and the first message of a window has no date line while there is more
   before it: a line that goes away when that arrives would move the page.
4. **Events are read for what they name.** They carry ids and not text, since everybody in a workspace
   listens to the same topic and not everybody may read every channel. So the client reads the messages
   by id, one request at a time and a burst in one; `GET …/messages` takes `ids` for that. Above a
   hundred it reads what is on screen. So whatever writes a message has to say so, Perch's own cards
   included: `apps/api/src/services/cards.ts` is the one way to post or redraw one.
5. **Read is seen**: the end of the conversation in view, in a visible tab (ADR-0092 point 9).
6. **Messages go through the renderer that files do.** Images are links, headings are not headings of
   the page, and links are `http`, `https`, `mailto` or a path here.
7. **`?message=` and `?thread=`** are a message's and a thread's address. The page finds a reply's
   thread from the reply, so whoever writes a link needs only the message.

**Spec deviations.** §7.1's list of query parameters gains `ids` on a channel's messages and
`before`, `after` and `limit` on a thread; the body of a `POST` gains `client_id`. All are optional,
and a call without them answers as it did.

**Not built.**

- §4's swipe to reply and long-press actions. Each message has a button for its actions on a phone
  instead. A long press is how a phone selects text to copy, which a message is for as well.
- Open in IDE on a block that names no file, or in a channel that belongs to no project: there is
  nothing to open. Editing an uploaded file that waits in the outbox, and keeping an upload that was
  cut off, are not there either; the file is still on the person's device.
- A bot's `chat.postMessage` takes no client id. A bot that sends twice says it twice.

**Consequences.** A client whose clock is more than a day ahead can store a message twice, when the
answer was lost and it is sent again more than a day later. Two tabs that open with the same unsent message may both send it,
which is one message. The initial bundle grew by about 1 KB, for the first-subscription reading and the
outbox's start; the outbox and the window are in the channel's chunk, and the parser in its own.

**Evidence.** `apps/api/test/messages.test.ts` (one row for three requests, two of them at once),
`apps/web/test/outbox.test.ts`, `message-window.test.ts`, `channel.test.tsx` and `ws.test.ts`, and
`e2e/messages.e2e.ts` at both viewports: 250 messages of different heights read back to the first with
nothing on screen moving by itself, and three messages written offline arriving once and in order.

## ADR-0209: A preview shows its own project, sends the app what is the app's, and goes at the browser's pace

**Status:** accepted; amends ADR-0084, ADR-0086, ADR-0154, ADR-0173 and ADR-0197 · **Task:** code review, previews · **Spec:** §1.6, §5.1, §5.6, §7.1, §7.6

**Context.** Previews have an origin of their own since ADR-0197, and three rules from before that did not
fit any more. No cookie and no `Authorization` went to the dev server, because they might have been
Perch's; so no app that signs people in worked inside a preview. Any process on a project's port counted
as the project's, so a second project showed the first one's app, and the demo project on port 3000 showed
Perch. And the proxy was thin because `fetch` and `Response` stream, which in Bun 1.3.11 they do without
ever waiting: what a slow browser had not taken was in the api's memory, all of it.

**Decision.**

- **What is the app's goes both ways, and what is Perch's stays.** Every cookie goes up but those by a name
  Perch uses, and every `Authorization` but one of Perch's own tokens. The ticket and the share token come
  off the query and the `Referer`. A bearer that is not Perch's says nothing about who is looking, so the
  viewer's session beside it still counts, on preview addresses only. In path mode a `Set-Cookie` path is
  moved under the preview's prefix.
- **The dev server is asked as `127.0.0.1:<port>` on both lanes**, wherever the api dials it, and told the
  browser's address in `X-Forwarded-Proto` and `X-Forwarded-Host`. These come from a proxy that
  `PERCH_TRUSTED_PROXIES` trusts, and an address Perch itself gives out as https is https. A redirect to
  any of the dev server's own names is one on the preview. `Strict-Transport-Security` is dropped: it is
  for every port of the host and, if it says so, the names under it, for as long as a year.
- **For a member, a page that refuses frames may be framed by Perch.** `X-Frame-Options` goes, and
  `frame-ancestors` gains Perch's origin next to whatever it allowed. The Preview tab is a frame, and
  Rails, Django and Helmet refuse one by default. A share is left as it is.
- **A preview hostname is the preview's before it is anything of Perch's**, `/api/auth` included.
- **The runner says whose a port is.** `ports.changed`, and `ports.list` when asked, carry the address a port
  is bound to and its owner: the project whose dev server Perch started there (that process or one below
  it), else the one in whose directory, or worktree, the process or one above it runs; `null` for anything
  else; and nothing where it cannot tell. That is Windows, a process of another user's, and one in a
  container, which the container engine holds: those are let through as before. On a hosted runner a
  member's process is looked at as that member (ADR-0171), because root in a container may not, and there
  every dev server is a member's. The api lists, opens,
  shares and photographs what is the project's, a workspace's address opens any of its projects', and the
  runner asks the same of itself in `http.open`, since its table is newer than the api's. Perch's own
  listeners are nobody's in laptop mode, and an engine's own server is nobody's page.
- **Start refuses a port that is taken** and says by what. A project made from a starter gets the first port
  from the starter's own that no project of the workspace names and nothing on the machine has.
- **A port goes to the runner that has it, for the person who asks.** A connected machine serves its owner
  alone, so it is in nobody else's list. A hosted runner's port that is bound to loopback is reached through
  the runner, as every laptop's is.
- **A share is for the project it was made from**, and one that is not `public` is for members: a browser that
  is not known to be one's is sent to `GET /api/preview-shares/{id}/open` on Perch's address, which has the
  session or asks for it, and goes back with a ticket. The API always said that is what `public` means.
- **Somebody who is not let in gets the 404 of a workspace that does not exist.** Whoever holds a link of
  that workspace's is told that it is over.
- **Bodies go at the pace of whoever takes them.** The api and the runner ask dev servers over a socket of
  their own (`packages/preview/src/ask.ts`), read only when there is somebody to read for. On a stream each
  side acknowledges what has been taken, and no more than 2 MB is on the way; `http.open` and its answer
  name that window, so either side may be older. The limit of 30 seconds counts from the last of the
  request that was sent, and a request that is let in may then be quiet for as long as it likes, as may
  one to a model at `/v1`. A browser that leaves lets go of the dev server, whether its answer has begun
  or not.
- **Bun's server does not say when a browser is slow**, and on Linux the kernel does: after each megabyte the
  api reads how much of the connection is undelivered, from `/proc/net/tcp`, and waits while it is full
  (`apps/api/src/outflow.ts`). To stop a socket Bun is reading, the kernel is told to hold less than one of
  Bun's reads. Both can go once the pinned Bun waits by itself, which 1.4 was seen to do.

**What is left.** Bun takes an upload off the browser without waiting too, and nothing says how to stop it:
one is held in memory as far as the dev server is behind, up to the 128 MB Bun allows a request. On macOS
and Windows the part of an answer a browser has not taken is in memory, as it was. A browser sends every
cookie it has for a host, and Perch cannot tell the app's from other software's there; a domain of their own
settles that (`docs/security.md`). An app that uses better-auth needs a cookie prefix of its own in a
preview, and one with `__Host-` cookies a preview domain. macOS's side of whose a port is was run against
Linux's `ps` and `lsof`, and not yet on a Mac.

**Rejected.** Raising the pinned Bun for this: every image, the lockfile and the binaries go with it, and it
is a change of its own. Renaming the app's cookies in path mode so that each says whose it is: a page's
script reads them by name. Refusing `public: false` with a 422: the API promises members-only links, and
they were a redirect away. Letting previews of ports outside any project stay on a laptop: a tab that shows
whatever is on the machine cannot tell somebody which of it is theirs.

**Evidence.** `packages/preview/test/preview.test.ts`, `packages/events/test/http-tunnel.test.ts`,
`apps/runner/test/ports.test.ts`, `apps/runner/test/identity.test.ts`,
`apps/runner/test/http-tunnel.test.ts`, `apps/api/test/preview.test.ts`,
`apps/api/test/preview-origin.test.ts`, `apps/api/test/preview-reach.test.ts`,
`apps/api/test/preview-tunnel.test.ts`, `apps/api/test/templates.test.ts`,
`apps/api/test/gateway-v1.test.ts`. With a browser that reads the
beginning of a 200 MB answer and stops, a dev server had handed over about 6 MB, most of it in the
kernel's buffers, where it had been all 200.

## ADR-0210: A new password ends the sessions, and not being told is not being told no

**Status:** accepted · **Task:** code review, sign-in and settings · **Spec:** §1.6, §3.2, §4, §5.3, §7.1, §8 · **Amends:** ADR-0056, ADR-0098, ADR-0172, ADR-0199

**Context.** The api could reset and change a password, and no page did. A reset left every session as
it was. The pages took any failure of the session check for "signed out" and any failure of a sign-in
for a wrong password, so an upgrade looked like both. Several settings read "it did not load" or "I
cannot read that" as an empty value, where empty means no limit.

**Decision.**

- **Two public pages.** `/forgot-password` asks better-auth for the mail, and `/reset-password` is where
  the mailed link leads. The first never says whether there is such an account. `/api/instance` has
  `mail`, additive to §7.1, so that a Perch without a mail server says so and promises nothing.
- **A reset ends every session, a change every other one**, and the api sees to it whatever the caller
  asked. Sockets close by ADR-0199's hook. Api tokens stay: they are made on purpose, listed, and used by
  programs that nobody is there to sign in again. So do passkeys, which are listed beside them.
- **The cookie does not outlive the session.** better-auth's cookie answers for its session for five
  minutes without asking anybody, which is long enough to make an api token. It now carries a version
  that moves when any session of that person ends, so an older one is checked against the row. The
  versions are in the process: a second process still believes a cookie for up to five minutes, and a
  restart makes every browser ask once.
- **Only an answer is an answer.** An error from the session check keeps a tab that knows who it belongs
  to on its page. A tab that knows nothing yet shows an error with a "Try again". That error page is in
  the first download, since there may be nobody to ask for it later.
  A part of the app that is missing after an upgrade loads the page again, and only once Perch answers:
  before that there is no page to load, and the tab would be gone.
- **The address after signing in is resolved as a browser would**, and given back as it was written.
  A parsed path is not used, because it can begin with the two slashes the value did not have.
- **An amount that cannot be read is an error.** One mark with three digits after it (`1,234`) is the only
  text with two readings, and the person's language decides there.
- **Bots are edited on their card in the settings**, with the Forge's form, which ADR-0098 had left out.
  Bots mode lists them and leads there, so there is one place a bot is changed. The api takes a spec
  whole, so the form sends back what it does not show. A bot from a repository is changed there.
- **Notifications are on for whoever is signed in**, which their own list of devices says. The browser's
  subscription alone may be one that never arrived, was given up, or was made for somebody else.
- **A provider's callback says which workspace it was for**, and only to the person who started it.

**Rejected.** Turning the cookie cache off: a query for every request, for something that happens rarely.
Revoking api tokens with a reset: it stops people's automations over a password they only forgot.
Formatting every time in the zone from the profile: the browser knows where the person is.

**Not built.** There is no way to set somebody else's password without mail, neither for an admin nor on
the command line, and no list of one's sessions. The profile's `tz` and `locale` columns (§6) are kept and
checked by the api, and nothing reads them, so the form no longer offers them. A bot's skills, schedules
and MCP servers are not in its form.

**Evidence.** `apps/api/test/` (auth, mail, ws, connections-oauth), `apps/web/test/` (redirect, signed-in,
settings-forms, amount, audit-days, kept-saying-so, bot-form, connect-outcome, push) and `e2e/` (auth,
forge, work, connections, a11y) on both viewports.

## ADR-0211: A list is asked for a page at a time, a description is one thing, and what arrives waits to be accepted

**Status:** accepted; amends ADR-0129, ADR-0144 and ADR-0145 · **Task:** code review, work · **Spec:** §4 (Work), §5.5, §5.7, §6 (`cycles`), §7.1, §7.3, §7.5, §7.7

**Context.** ADR-0129 capped the board at 200 rows and said that past it the answer is a filter. But what is
finished counted, new items came last, and the browser did the filtering, on the 200 it had: after a few
months what somebody had just added was in no layout and in no filter. ADR-0144 counts a burndown from the
items, which holds until a cycle closes and hands the unfinished ones on; then every past cycle looked
perfect. A description was two fields: an agent changed the words, people saw the document, and the
next Save put the old one back. Intake, quick-add, the merge queue and race mode were described as part
of Work mode, and nothing in Work mode led to them.

**Decision.**

- **Every list of items is a page**, with `total` and `next_cursor`, and only the api narrows and orders it.
  The cursor holds the last row's sort key and is a place in one order: with another order it is a 422.
  Each order ends in the item's number, so no two rows share a place. A board is one list per column. A
  finished item sorts after every open one, by the day it was finished. No list has descriptions.
- **A description is one thing with two forms.** Words written alone remove the document, and a document alone
  brings its words; when both come and disagree, the document's words are kept. The app shows a document
  it cannot draw, one with a table in it, as its words. `description_version` is a hash of what is stored; a patch that sends one is refused
  with 409 `description_changed` when it is another by then, compared in the update itself. Without one the
  last writer wins, as ADR-0145 had it: agents and scripts write as they did. In the panel ADR-0207's rule
  holds: what is typed is kept per item in the tab's memory, counts for the page's leave question, and
  somebody else's change is asked about.
- **A cycle keeps the chart it closed on**, in `cycles.closing` (migration 0043). A snapshot is right exactly there:
  the day is over, and the items go elsewhere. An open cycle is still counted from its items. Closing is
  one transaction, happens once, and nothing is carried into a closed cycle. Setting a closed one back to
  `active` drops the chart. The ideal line runs from the cycle's first day to its last; a cycle without
  dates starts when it was made, and a long one shows its last ninety days.
- **What a bot raises waits in intake.** `/api/bot/work.create` is how something outside asks for work, and a
  person decides whether it is any. Until then the item is on no list but intake's, nobody moves it, and
  no agent or race takes it. `/mcp/perch` stays on the board: it acts for the person whose token it has.
- **Where an item is planned is checked before it is written**, for a new one too: a refusal makes nothing.
- **Quick-add takes what it knows and says what it does not.** `@name`, `p1` to `p4` and `cycle:` count
  once each; a word that names nothing here stays in the title and is named under the box. Refusing the line
  would refuse titles like "bump @types/node".
- **The queue and races are reached from the item**, over the routes that exist: queueing its branch, where that
  branch is, and a race with its comparison, which until now was only in the thread of an item that had one.

**Rejected.** Reading a project's items whole and filtering in the browser: it is quick until it is not. Offsets
in place of a cursor: a board moves while it is read, and rows would be skipped. Refusing every description
patch that says no version: it would break each agent and script that writes one. A live document that
two people type in at once: a merge engine, for a field most items never fill.

**What is left.**

- Spec §5.7's other ways in, `/task`, a reaction, webhooks, issues and schedules, make no items, and intake
  puts nothing in the approval inbox. Its count is in Work's sidebar.
- On a phone Work opens on the board, and spec §4 has it open on the list: a card is where an item is handed
  to an agent, and a line of the list has no room for that yet. The single keys of §4 are not built.
- Of spec §4's detail page, the activity tabs and comments on an item are not built, nor is an engine and a
  model as an assignee; and a list has no choice of columns or grouping in the app, only what a saved view
  was given over the API.
- A cycle that closed before this has no kept chart and shows what is still in it.
- A search matches titles, not descriptions.
- What is typed and not saved is in one tab's memory. Closing the tab asks first, and then it is gone.

**Spec deviations.** `cycles.closing` is additive to §6; `cursor`, `q`, `due_from`, `due_to`, `order`,
`direction`, `total`, `next_cursor` and `description_version` to §7.1, where a list's items have no
description any more; `work_item_id` on the list of races.

**Evidence.** `apps/api/test/planning.test.ts`, `apps/api/test/bot-api.test.ts`, `apps/api/test/races.test.ts`,
`apps/web/test/item-panel.test.tsx`, `apps/web/test/work-project.test.ts`, `apps/web/test/unsaved.test.ts`, and
`e2e/work.e2e.ts` at both widths. The paging and the guarded updates were also run on Postgres 16.

## ADR-0212: What a sync or an index pass has not read, it does not change, and what people gave a bot stays theirs

**Status:** accepted · **Task:** code review, repository bots and the index · **Spec:** §5.3, §5.7, §6 (`bots`), §7.1 · **Amends:** ADR-0110, ADR-0116, ADR-0158, ADR-0175, ADR-0176

**Context.** ADR-0116 made the repository the source of truth for the bots in it: a directory that is gone
takes its bot with it. What stood in for "gone" was any answer that was not a file: a runner that had
dropped, a branch from before the bot, a folder with a new name. Each deleted the bot, and with it what
is nowhere in the repository: its channels, tokens, memories and runs. The index had the same fault with less to lose. And
a sync wrote every column, so a bot somebody had switched off answered again after the next push.

**Decision.** *A read that failed is not an answer.* What is there is what a directory's listing says. A
listed file that cannot be read is an error, and an error never becomes a smaller result:

- A sync reads everything before it writes anything. Without the list of directories it fails; a directory
  that could not be read leaves its bot alone and is in `failed`, and while there is one, no other bot is
  switched off for being gone, since it may be that bot under a new name.
- An index pass asks about whatever it could not read. Deleted meanwhile, it is gone; there and unreadable,
  its rows stay and the answer names it; and when the runner cannot say, the pass fails with the index as it
  was. More than a hundred such files is a failing runner and not a hundred odd files.

*Only the default branch says that a bot is gone.* A push of another branch syncs nothing, since nobody
asked for it. Reload bots is somebody asking, and also how a bot is tried before it is merged, so on
another branch it makes and changes what is there, and names in `failed` what is not there and was left.
The branch is looked at before the read and after.

*A bot is its directory, or its handle where the directory is gone.* Without a `handle:` in the file a
renamed folder is another handle, and so another bot; the old one is there, switched off.

*A repository switches a bot off, and only a person deletes one.* The card says why it is off and has a
Delete button, which the page did not have.

*What people decided here outlives a push*: that a bot is off, which rooms it is in, which brain it is on.
`source_error` is how a sync knows its own switch: it turns on only what it turned off, and a status set
by a person clears it. A brain that differs from the file's is kept in `own_brain` (nullable, migration
0043) until it is taken out of the spec. The rest of the spec stays the file's: a second place to edit a
persona would leave nobody knowing which one is true.

*A file is honoured or refused.* An unknown key, a value of the wrong kind and two answers to one question
are errors with their line, and pause the bot like any other error. That is stricter than before, so a
file with a leftover key pauses its bot at the first sync after an upgrade, and says so.

*A template's provider is where its bot starts*, when the workspace has a brain on it that the installer
may use. One on the installer's own key is passed over, because everybody talks to the bot: that is theirs
to choose, by hand. Local Llama is only made on Ollama, and an old one on another brain is not put in a
channel, because its own words are a promise about where a conversation goes. The other templates are made
on the default brain, and the card says which that is. An installation looks up everything that can refuse
before it makes anything.

*Index passes have a worker of their own*, in the same process: a job runs to its end before the worker
takes the next one, and a pass takes minutes. One waits for each person who asked about a project, since a
pass runs as them; one that is running does not count.

**Rejected.** Reading the default branch from git's objects whatever is checked out: the runner has no call
for it, and Reload bots is also how somebody tries an edit before it is committed. Refusing Reload bots on
another branch: that is where a new bot is written. Telling "no such file" from other errors by the
runner's message: the listing says it without one. Keeping a bot whose folder and handle both changed by
comparing what is in the files: a guess, with somebody's tokens on it.

**What is left.** Two requests for a pass in the same instant can still queue two. An index that is over
the limit of files is its first 3,000, whichever were in it before. Whether an Ollama endpoint is on the
team's own hardware is for whoever adds the brain to know. The Forge's own form offers Local Llama with
the brain the person picks, the default included.

**Evidence.** `apps/api/test/spec-bots.test.ts`, `apps/api/test/repo-index.test.ts`,
`apps/api/test/hub.test.ts`, `packages/bots/test/spec.test.ts`, `packages/repo/test/chunk.test.ts`,
`apps/web/test/bot-tokens.test.tsx` and `apps/web/test/git-refresh.test.ts`.

## ADR-0213: A session's state has one owner, and whatever waits has an end

**Status:** accepted · **Task:** code review, sessions and engines · **Spec:** §3.3, §5.1, §5.7, §6 (`coding_sessions`), §7.6, §7.7 · **Amends:** ADR-0074, ADR-0075, ADR-0133, ADR-0134, ADR-0135, ADR-0156, ADR-0177, ADR-0202, ADR-0203

**Context.** A session's state was written from a dozen places in the api, each right for the case it was
written for. The engine, its runner and the api each remember the session, and each can lose it while the
others go on. An agent closed for being idle, one that had died and one whose runner had reconnected were three
ways to a session that refused every later turn. Stop asked the engine to stop and believed it: one that did
not react left the session where it was, and one that did answered `done`, which was taken for finished, so
that tests were run, reviews answered and branches pushed for work somebody had just called off.

**Decision.**

*The states and their moves are one table* (`apps/api/src/session-state.ts`), and `moveSession` is what writes
one: a single UPDATE that holds only from the states the table names. Whichever of two gets there first is the
one that counts, and an ended session is not brought back.

*`stopped` is a state of its own.* Somebody ended the round before it was done, and the next turn goes on from
there. An unattended session goes on to `ended`, as from any round; `stopped_at` is what still says it was
stopped, to the race, the board, the bot's thread and the background card. None of them takes it for finished.

*A round ends in one place*, whoever ends it: the engine, a person, the watchdog, a runner that is gone. What
the engine was told to stop for is what the round ends as, whatever the engine says then. An engine has five
seconds to stop; after that the round ends without it, and its agent is ended.

*Whatever waits has an end*, and the end has a reason somebody can read: ten minutes for silence, two for a
runner that has gone, three days for a permission, three minutes for an agent to start, and for the inline
editor one minute without a word and two in all.

*A round is the runner's, and a connection only carries it.* The runner numbers a round's events and keeps up to
8 MB of them. An api whose connection dropped hands its rounds to the next one and asks for what it missed;
what is no longer kept is said to be missing. An api that was restarted has lost its rounds, as before
(ADR-0177): it does not read them back, and the runner is told to stop them.

*An engine that turns out not to have the session is opened again and gets the turn*, once, with the
conversation it had where it can take that up. Where it cannot, the transcript says so, because an agent that
has forgotten does not say it has.

*What an agent started ends with it.* A process group does not hold it: tools start groups of their own. So
an agent's environment carries a mark, which its children inherit and `/proc` shows. Stop ends what the
round's tools had started and leaves the agent and its own helpers. Off Linux the group and its descendants
have to do, and on Windows the process tree. An agent in a group of its own is not told when the terminal of
`perch dev` or `perch runner connect` is closed, so those listen for that themselves and stop as for Ctrl-C.

*One claim per session.* A turn, a restore, a rejected hunk and a fork take it before they wait for anything,
and the inline editor's lane is claimed by project and person, before its session is looked up.

*What follows a round is part of it.* While Perch commits it or runs the tests the session says `running` and
what it is at, and Stop reaches that too, down to the test command on the runner (`exec.cancel`).

*Where a review's answer goes is on the session's row* (`review_pr_number`, `review_connection_id`), so the
round that ends it pushes it, also after a restart.

*A turn's attachments reach the engine or are refused.* Text goes in with the words and a picture as itself, to
an engine that says it takes it. Anything else is a 422 that names the file, before the turn is stored.

*One method commits a worktree.* `worktree.status` and `worktree.commit` (ADR-0202) do it for bots, races and
review answers too: `since` asks for everything the branch would bring, and only the tree that was read is
committed. `git.commit_branch` of ADR-0203, and the fields of `git.diff` it needed, are gone before any release
had them.

**Rejected.** Reading an interrupted round back after an api restart: what follows a round (a push, the tests, a
decision) would have to be known to have happened or not, and none of that is on disk. Keeping a permission
open for ever, because it is only a row: it is an agent's process and its runner's container too. Calling a
stopped round `idle` with a note beside it: everything that acts on `idle` would have to read the note.
Finding an agent's programs by process group or session alone: a program put in the background with
`setsid` is in neither.

**What is left.**

- A CLI's conversation is known by the runner's process: when that is started again too, the CLI starts afresh,
  and says so.
- The composer has no way to attach a file. The API does.
- Stop leaves what an OpenCode session put in the background until its server ends: other sessions can be on
  the same server, and what they started has the same mark.
- A session that somebody else's tool has marked off (an agent that clears its children's environment) can
  still leave a program behind. The container's end takes it.
- A runner from before this has none of the new methods: its agents end after half an hour, a round that was
  going when its connection dropped may miss lines, and it takes no attachments.

**Spec deviations.** `stopped` is additive to §6's states and to `session.status`; `stopped_at`,
`review_pr_number` and `review_connection_id` to `coding_sessions`; `stopped` to `done` and `session.done`;
`session.close`, `session.events`, `exec.cancel`, `resume`, `files`, `n`, `since`, `id` on `exec` and the error
-32404 to §7.6.

**Evidence.** `apps/api/test/session-life.test.ts` (on a runner with a socket of its own), `sessions.test.ts`,
`testing-loop.test.ts`, `background.test.ts`, `races.test.ts`, `agent-bots.test.ts` and `pull-requests.test.ts`
beside it; `apps/runner/test/acp.test.ts`, `exec.test.ts`, `git.test.ts`, and `opencode.test.ts` against the
pinned OpenCode; `packages/engines/test/runner-engine.test.ts`.

## ADR-0214: A chain's rules are the server's, a budget is set aside before it is spent, and a run can always be stopped

**Status:** accepted; amends ADR-0096, ADR-0097, ADR-0124, ADR-0177 and ADR-0206 · **Task:** code review, bots · **Spec:** §5.3, §5.4, §5.7, §6 (`bot_runs`, `bot_chains`, `usage_events`), §7.3, §7.7

**Context.** The rails of a chain were read at one moment and used at another, and nothing held in between.
Runs that began together all found the budget unspent. A bot was told that it had tagged somebody before
anybody had looked whether that one could answer. `/stop` wrote down that a thread was stopped and stopped
nothing that was going on. Continue cleared the pause and left the rule that had caused it as broken as
before. And bots could write the thread facts the rails are kept in.

**Decision.**

- **An external bot is answered by its own process alone.** No trigger, arrival, schedule or test chat runs
  it on a brain of the workspace. Its hops are still counted.
- **What begins with `chain.` in a thread's facts is the server's.** A bot's `thread_facts` reads it and is
  refused when it would write it.
- **A run is one signal, from before its row until its last write**, and everything it waits for listens to
  it: `/stop` and Stop end it with "stopped by a person", ten minutes with "this took longer than a bot
  may", and a closing Perch, after four seconds, with "interrupted by a restart". `/stop` also ends the
  coding sessions agent bots opened from the thread. The jobs worker begins a schedule's run and does not
  wait for it.
- **A budget is set aside when a run begins and settled when it ends**: in the bot's day, in the thread, and
  under every ceiling of the workspace above it. The amount is `perRunUsd`, else the average of the bot's
  last twenty finished runs, else $0.10. What reads one of these and takes from it does so one at a time
  in a workspace, in memory, because one process owns a database (ADR-0177). A run that finds the rest set
  aside is refused with that reason; the thread is not paused for it. A refused run costs nothing and
  counts neither towards the hour nor as a hop. A bot that tags others while it is answering keeps at most
  half of what the thread has left aside for itself: with all of it they would be refused until it was
  done, and it may be waiting for them.
- **The hop limit is for a request**, as spec §5.4 has it: bot-to-bot hops since somebody who is not a bot
  last asked for something in the thread.
- **Continue and `/resume` are one thing**, and are a way on for every reason: the hops and the pair are
  counted from there, shares are given up, and a thread whose money ran out gets as much again as the bot
  that began it may spend on one. Where that would change nothing, because the policy's own ceiling is
  reached or nothing may be spent or tagged at all, the card asks nothing and says what would help.
- **A tag takes its hop when it is made.** Who can answer is checked first (installed, active, in scope,
  and with a trigger that fires for that message), and so are the rails, with the tags made before it already
  counted. An outside bot can be tagged wherever it is installed. One that is named in an answer a bot
  here writes gets its `app_mention` when the answer is written: its message was empty when it was posted.
- **A bot waits for what is said after it was asked itself**, or after its own tag: one named beside it in a
  message answers that message, and has begun before the wait does.
- **A run that no message set off begins a thread** with its answer, or with its first tag when it is code and tags somebody first.
  Its own hop, `system` to the bot, is the first, so the chain runs on its budget and its limits.
- **The `dm` trigger is for what a person says.** Bots in one group reach each other by name.
- **Three columns.** `usage_events.owner_id` is whose bot spent it, so a deleted bot's rows stay as they
  were and still count for its owner; ADR-0206 rewrote them, which missed what its last run spent
  afterwards. `usage_events.estimated` is for the Spending screen. `bot_runs.message_id` lets the boot after
  a crash write under half an answer that it is one.

**Rejected.** Setting money aside in the database: a second process would need it and there is none, and a
crash would leave it set aside. Setting aside nothing for a bot without `perRunUsd`: most have none. Taking
up the tag that was refused when somebody presses Continue: it may be hours old, and the person can name the
bot again. Pausing a thread whose money is only set aside: it will be there in a moment. A separate limit
for runs at once: the budget says how many may.

**Spec deviations.** None in the contracts. `estimated_calls` is additive to §7.1's usage answer, and the
`mention` tool can say no for more reasons.

**Not done.**

- An estimate of what a run will cost can be too low, and then the runs that were let in together overrun
  the budget by the difference. Every one of them says so under its answer.
- Whether an outside bot's process is connected is not checked before it is tagged, so waiting for one that
  is not takes the minute a wait may last.
- What was set aside is for bots' runs. Calls that arrive together through `/v1` are each checked against
  what had been spent when they came.
- The cost of a run that is killed with its process is still in no ledger (ADR-0206).

**Evidence.** `apps/api/test/chains.test.ts`, `apps/api/test/orchestrator.test.ts`,
`apps/api/test/budgets.test.ts`, `apps/api/test/shutdown.test.ts`, `apps/api/test/restart.test.ts`,
`apps/api/test/agents.test.ts`, `apps/api/test/agent-bots.test.ts`, `apps/api/test/nest.test.ts`,
`apps/api/test/repo-index.test.ts`, `packages/bots/test/chains.test.ts`,
`packages/bots/test/triggers.test.ts`, `apps/web/test/bot-tokens.test.tsx`,
`apps/web/test/channel.test.tsx` and `apps/web/test/usage-section.test.tsx`.

## ADR-0215: What waits is one number the server keeps, and a room is called by who is in it

**Status:** accepted; amends ADR-0092 (point 4) and ADR-0090; amended by ADR-0220 (a private channel nobody is left in, mentions, the inbox's counts) · **Task:** code review, chat and the shell · **Spec:** §4, §5.2, §5.7, §7.1, §7.7

**Context.** Two people could not write to each other from the web app: nothing started a DM, nobody could
be added to a private channel, and every room without a name was drawn as the same word. The counts beside
the rooms were read when a channel was open and at no other time, a reply in one's thread and a bot's
answer in its own chat counted nowhere, and what was saved or pinned could not be found again. A request
that failed looked like a place with nothing in it. The spec asks for all of these and leaves open what
counts as unread, what a DM is called, and who may be in it.

**Decision.**

1. **A DM and a group are called by the other people in them**, a bot's chat by the bot. The api sends the
   names with the room, up to eight, so no client asks for the members of every row it draws. The same
   people have one such room, found under a lock whoever asks for it. A DM is between two people and takes
   in nobody else: what they said was said to each other. More people are a group.
2. **Whoever is in a private channel adds people to it and takes them out**, in the list that opens from
   its header. Leaving a room that only somebody inside could let one back into is asked about first.
3. **Unread is one number for each channel, kept by the api.** A reply counts for whoever started its
   thread or said something in it, and in a DM for both, which is how a bot's answer counts. A thread has a
   read mark of its own (`thread_reads`), and a channel read to its end is read with its threads, so every
   count can be cleared from what is on screen. The room says as well which thread is the oldest with
   something unread in it (`unread_thread_id`), because a bot's room can have hundreds of chats: it opens
   at that one, and a button leads to the next. Marks go forward only. Clients read the number again when
   something is said, taken down, or read by the same person elsewhere; they do not count.
4. **The Inbox has one line for a thread that was answered** (kind `reply`), from people and not from bots,
   and it goes when the thread is read. Every way out of the queue is told on the owner's topic; putting
   something off has an event of its own, `inbox.snoozed`.
5. **Push is for what is said to somebody**: a mention, a DM, an answer in their thread. A bot's answer is
   posted before it is written, so it is in the unread count and not on the phone. With a page of Perch in
   view the page says it, and the notification that browsers insist on is silent and closed at once.
6. **"Also send to channel" is one message in two places** (`messages.in_channel`), not a copy: a reaction,
   an edit and a delete are the same in both.
7. **A failure is said, with Try again.** A read that got no answer, or a 5xx, is asked for twice more
   first; a refusal is an answer. A list that was read stays up through a later failure.
8. **What is half written belongs to a person.** A draft's key has their id, and signing out removes theirs
   and those from before drafts had an owner. Signing out that Perch did not confirm says so on the sign-in
   page, because the session still opens everything.
9. **Links inside the app are the router's**, so another channel or project is a change of page and not a
   new start. On a phone the sidebar goes whenever something was opened from it.
10. **The first paint has less in it**: the palette, the editor's tabs, the drawer and every dialog of chat
    come when they are needed.

**Spec deviations.** A form in a message (§5.2 "form (modal)") is still answered where it stands. Its
answers are kept while its message is out of sight, which is what a dialog would have been for. §7.7's list
of events gains `inbox.snoozed`; §7.1's channel gains `people` and `unread_thread_id`, a message
`in_channel`, and the inbox's `kind` may name several.

**Not built.** `@group` and `@channel` mentions, `/` commands, `[[` links, and muting a channel (§4, §5.2):
each is a feature of its own, and nothing in the app offers them. Typing in a chat with a bot, where nobody
would see it. A file that was picked and not sent is lost with the page. A one-line form of a message, in
Later and in the pins, shows Markdown's marks as they were typed.

**Consequences.** Counts go up after the upgrade for whoever has unread replies in their threads; reading
the channel clears them. Whoever leaves a private channel as its last member still leaves it to nobody, and
the question says so. Migration 0044 adds a table, a column with a default and one more allowed kind, and
makes the index a channel is paged by again, now with the replies that were sent to the channel; the
version before it runs with all four.

**Evidence.** `apps/api/test/channels.test.ts`, `messages.test.ts`, `bot-dm.test.ts`, `inbox.test.ts`,
`push.test.ts` and `agents.test.ts`; `apps/web/test/home.test.tsx`, `channel.test.tsx`, `composer.test.tsx`,
`sign-out.test.ts` and `sw.test.ts`; `packages/ui/test/colours.test.ts`; and `e2e/home.e2e.ts` and
`e2e/inbox.e2e.ts` at both viewports, two people in two browsers.

## ADR-0216: What goes wrong on a runner is one call's, and what Perch knows about a runner is asked for again

**Status:** accepted; amends ADR-0070, ADR-0073, ADR-0111, ADR-0163 and ADR-0171 · **Task:** code review, runner agent · **Spec:** §1.6, §5.1, §7.6

**Context.** Everybody who works on a runner shares its one control socket. One answer over the 16 MB that
a message may have closed it, and every other call and session failed with that one. Calls were numbered
from 1 on every connection, so what was asked before a reconnect could be answered to somebody else after
it. A terminal said that its shell had ended whenever a connection had, a second tab took the shell from
the first, and the api did not hear of ports that were open before it came back. `.perch/project.json` was
read once, at setup; what a private clone brought was not the member's; and a deleted project left what ran
in it running.

**Decision.**

- **Every message is measured before it is sent.** An answer over 15 MB is an error (`-32413`) for the call
  that asked; an engine's event over it goes without its content, so that the round goes on.
- **What is large as a matter of course is cut, for whoever asks for that.** `fs.list`, `git.status` and
  `git.diff` take `cut` and answer with `truncated`, and the screens say so. A caller that does not ask gets
  all of it or the error: the change that is read for secrets before a commit is never a part of one. Of a
  long line a search answers with the 500 characters around the match, and a pattern that cannot be read is
  an error, not an empty list.
- **An answer belongs to the call of the connection it was asked on.** Ids are unique across connections,
  and the runner answers on the socket a request came on or not at all.
- **A shell has ended when the runner says so**, by closing its stream with 1000. Any other end is a lost
  connection: the browser's socket closes with 1012 and Reconnect finds the shell. Several streams may be
  attached to one shell; only the last of them is shown what a program asks the terminal itself, or it
  would be answered twice. A shell that none ever reached is let go after the usual ten minutes.
- **A registration is a new beginning.** The ports are reported again, as the sessions are, and so are the
  files below.
- **The files Perch reads in a project are read again when they change, whoever changed them.** What a
  person writes through the api is read before the request is answered. For the rest the runner looks at
  these three files every two seconds, in the projects it has been asked about, and says `fs.changed`.
- **What runs with nobody asked is widened by a person.** An agent can write `.perch/project.json`, and a
  tool it adds to `background.unattended` would be one it no longer has to ask for. Names that are new
  there, and a `testLoop` that was not on, wait until somebody saves the file through the api or has it read
  again. `config_error` names them, the project's page shows it with a button, and the rest of the file, and
  whatever makes the list shorter, holds at once.
- **An uploaded project's `postCreateCommand` runs after the upload that brings the devcontainer.** Its
  setup runs before there is a file in it. Which request of several is the last, the api cannot know, so
  Code mode sends that file in it.
- **What a clone with a credential brings is the member's.** Git that holds a credential keeps an account of
  its own (ADR-0171), in a directory that is closed to everybody else until it is done. Then root gives the
  files to the member who asked and opens the directory.
- **Deleting a project ends what runs in it**: its dev server, everybody's shells there with their tmux
  sessions, its agents and its MCP servers. On Linux any other process in the directory goes too, on a
  hosted runner as the member it belongs to, on somebody's own machine only what the runner started.

**Rejected.** Raising the limit of a message: there is always a larger diff, and it is everybody's memory.
Compression, for the same reason. Cutting for every caller: a part that looks like the whole is worse than
an error. A file watcher from the system in place of looking: three files do not need one, and it differs
on each platform and for each kind of volume. Asking about the whole `background` block: most of it is
harmless, and a question nobody needs is one people learn to wave through.

**What is left.** A clone made before this keeps its files' owner until it is cloned again. On macOS and Windows a command that Perch itself runs in a
project (its checks) ends with its own time limit when the project is deleted, not at once. A runner from
before this version does not say when a file changes, and what is saved or uploaded through the api is
still read.

**Evidence.** `apps/api/test/runner-channel.test.ts`, `terminal.test.ts`, `project-config.test.ts`,
`git-panel.test.ts` and `project-fs.test.ts`; `apps/runner/test/client.test.ts`, `pty.test.ts`,
`fs.test.ts`, `git.test.ts`, `identity.test.ts`, `projects.test.ts` and `project-watch.test.ts`;
`apps/web/test/terminal.test.tsx`, `file-tree.test.tsx`, `session-pane.test.tsx` and
`config-notice.test.tsx`.

## ADR-0217: A parser finds the elements, the pane holds what was typed, and the plugin is a package nobody has published

**Status:** accepted; amends ADR-0107 and ADR-0140 · **Task:** code review, inspector · **Spec:** §5.6, §7.7

**Context.** ADR-0107 tags JSX with a scanner, because a missed tag costs a link and a wrong one a build, and
because a parser would be a second toolchain in every project. In TSX the scanner was wrong all the time:
`useRef<HTMLDivElement>(null)` has the shape of an element, and only a grammar says that it is none.
Direct tweaks (task 3.21) had never worked in a browser. And parts of spec §5.6 were neither built nor
written down as left out.

**Decision.**

- **`@babel/parser` finds the elements.** It is what reads JSX nearly everywhere, it takes TypeScript, and it is
  one file of JavaScript without a native part. A file it refuses is left alone, which keeps ADR-0107's
  bargain. It is bundled into the built package, so a project still takes in one package, and Perch itself
  does not load it. Fragments get no tag, nor do elements that are not the DOM's: React and three.js
  report the attribute as a mistake.
- **The package is `perch-inspector`**, unscoped like `perch-dev` and `perch-bot-sdk`. `bun run
  build:inspector` stages it, a test installs it in an empty project, and nothing publishes it. That is
  the maintainer's to do, and so is its licence: it is AGPL-3.0-only like the rest (ADR-0007), and it is
  meant to be loaded by other people's dev servers. The docs and the panel say that it is not on npm.
- **The pane holds the state of a conversation, and the page only reports.** Whether the inspector is on, what
  is picked, and what has been typed about it are the pane's. The page asks for the shortcut's sake, is
  told on every load, and sends nothing back for a tweak. The text to edit is a field of its own, whole, and
  only there when it is the element's one text node: more than one belong to React separately, and
  putting one in their place would take them away from it. A write first asks the page where the element is
  now, because its file may have changed above it, and is given up when the page has another one there.
- **The page's policy is widened by one script and by nothing else.** By the response's nonce, or by the
  script's address where the policy allows inline scripts, because a nonce would take those away.
- **A page the browser could not load, and a request that nobody answered, are failures** in a visit, with
  the browser's reason and with status 0. The profile goes when the browser has.
- **Start waits for a port or for the end of the process**, whichever comes first, and without a
  `preview.port` for neither. A command that puts its server in the background and ends (`docker compose
  up -d`) is reported as ended; the tab shows the port once it is up, as it does for any other.
- **`preview.port_detected` is a toast** in Code mode. It goes to the whole workspace, and the project's own
  list decides whether to say anything, so nobody is told of a port they could not open. In laptop mode it
  goes to the workspace that owns the port, without a `runnerId`.

**Not built**, of what §5.6 names:

- *Device pixel ratio, dark or light, and reduced motion.* A page cannot set them for a frame inside it; they
  belong to the browser. The runner's own browser could, for a screenshot, and that is where to put them
  if they are wanted.
- *Reading `Local: http://localhost:5173` in the terminal.* The runner sees the port itself within two
  seconds, whatever printed it and whether anything did.
- *A share link as a card in a thread.* The link can be pasted. A card would have to know when the link has
  ended.
- *Selecting the element again after a reload.* After a hot update it is still selected. A full reload runs
  the client before the app has drawn anything, so there is nothing to select yet, and the wait for it
  would be a guess.
- *Tags in `.vue`, `.svelte` and `.astro` files*, for which the plugin has no parser, and *Turbopack*, which
  takes loaders in a configuration of its own.

**Rejected.** Teaching the scanner which token may come before an element: that is a parser with holes.
TypeScript's own parser: a project in JavaScript has none, and it is many times the size. Declaring the
parser as a dependency of the package: then the empty project of the test needs a registry, and somebody
else's version of the parser decides what is tagged.

**Evidence.** `packages/inspector/test/tag.test.ts`, `client.test.ts` and `edit.test.ts`,
`packages/preview/test/inject.test.ts`, `apps/web/test/inspector-panel.test.tsx`,
`inspector-reload.test.tsx`, `preview-pane.test.tsx` and `port-toast.test.tsx`,
`apps/runner/test/screenshot.test.ts`, `apps/api/test/preflight.test.ts`, `templates.test.ts` and
`runner-ports.test.ts`, `scripts/build-inspector.test.ts`, and `e2e/inspector.e2e.ts`, which goes from the
shortcut in the page to the changed file in the editor, on a desktop and on a phone.

## ADR-0218: A bot is shown the whole of what set it off, and a person the whole of what it asks

**Status:** accepted; amends ADR-0096, ADR-0121, ADR-0198 and ADR-0214 · **Task:** code review, bots · **Spec:** §3.5, §5.3, §5.4, §5.7, §6 (`bot_memories`), §7.1

**Context.** A bot worked from less than there was: a tool from an attached server without its parameters, a
delivery without its contents, a reaction without a word about it. So did the person asked to approve what
it wanted to do: the card gave the tool's name and not the arguments, went to the bot's owner whoever had
asked, and stayed open over an answer given somewhere else. The spec asks for a card, an inbox item and
wrapped output, and says neither how much they show nor where a schedule goes that has lost its channel.

**Decision.**

- **What a bot is shown is whole, cut only for size, and marked for what it is.** An attached tool comes with
  the schema its server published, without a choice between schemas at its top: model providers refuse the whole
  request over one, and the server holds the call to it anyway. A card is shown with everything on it, and the bot a delivery set off gets the
  body as well, to 12,000 characters; a bot that is code gets it as an object up to 256 KB. A reaction is told in
  words. Another bot's message is wrapped as untrusted wherever one is read. Spec §5.4 excepts a trusted
  orchestrator; there is no exception here, because what an orchestrator passes on is as often a page it
  read. The prompt says instead that another bot's question may be answered and is no order. A session opened
  because a bot asked for it is told to take that as a description of work.
- **A reaction is from whoever put it there**, for the chain as well.
- **A permission is asked of the person the bot acts for** (ADR-0198), and of its owner when there is nobody.
  In a channel anybody who may write there can still answer, as before, except for a tool of somebody's own
  connection: that takes its owner's yes (ADR-0222).
- **The question is the arguments, exactly**: JSON, with line breaks and characters that show nothing written
  out, on the card (`detail`, a field of its own that is never drawn as Markdown) and in the inbox. Past 20,000
  characters nobody is asked, and the bot is told to ask for less: a card that shows a part asks for a yes
  to the rest unseen. A session cannot be told that, so its card is cut there and says how much is in the
  session. Whoever cannot read the channel it was asked in is not shown the arguments.
- **An answer is written into the card wherever it was given**, by the api, and the first one counts. A round
  that ends takes its open question with it, and a bot that is deleted denies what it was still asking. What
  a project lets run unattended (ADR-0111) is said to have been allowed by its settings:
  `session.permission_answered` goes out for it without a `userId`.
  The card is found by the question's id in its thread, so nothing had to be stored to find it.
- **A schedule posts in the channel it names or nowhere.** The run is `refused`, no model is asked, and the
  owner's inbox has the reason once, until it has worked again or the reason changes. Without a name it is the first channel the bot was put
  in and is still in; the owner's own chat (ADR-0198) is last.
- **What a code bot says is cut inside its sandbox**, with built-ins taken before its file runs: 40,000
  characters for an answer, as much as the Bot API takes, and 32,000 for a log.
- **Facts are embedded** where there is a brain for it (`embedModel` by name, else the workspace's), as the channel's
  policy allows, and compared with vectors of the same model only. The words are always asked too, taken apart as
  their script does it and without the short ones, which are in most of what is kept.
- **A handle at the end of a sentence is read with and without its full stop**, because a handle may end in one.
  `@scope/package` is code and names nobody.

**Rejected.** Keeping the message's id on `bot_tool_calls`: a column to say what the block's own id says.
Asking the owner as well as the asker: two people would each think the other had it. Moving a
schedule to another channel and saying so there: what it says was meant for the people in the first. Refusing
a tool whose schema a model provider might not take: which ones do changes too often to keep a list.

**Spec deviations.** §5.4's trusted orchestrator, as above. An inbox item and an `approve_deny` block have
one more field, `detail`.

**Not done.**

- What a fact costs to embed is on the workspace's ledger with the run, and not in the run's own cost, so a
  bot's daily budget does not see it.
- Facts kept before there was an embedding brain, or with another one, are not embedded again.
- Runner-local servers have no permission to ask (ADR-0142), and an owner who is asked for a private
  channel they are not in still cannot answer there.

**Evidence.** `packages/bots/test/mcp.test.ts`, `runtime.test.ts`, `sandbox.test.ts` and `triggers.test.ts`;
`apps/api/test/bots-mcp.test.ts`, `chains.test.ts`, `webhooks.test.ts`, `agent-bots.test.ts`,
`schedules.test.ts`, `bots-asker.test.ts` and `bots.test.ts`; `apps/runner/test/acp.test.ts`;
`packages/db/test/leavers.test.ts`; and the component tests of the blocks and the inbox at both widths.

## ADR-0219: The MCP gateway passes on all a provider offers, waits as long as it takes, and says what came of it

**Status:** accepted; amends ADR-0083, ADR-0142 and ADR-0204, extends ADR-0199 · **Task:** code review, MCP gateway · **Spec:** §1.6, §3.5, §7.1, §7.5, §7.7

**Context.** The gateway was built as a skeleton (ADR-0083), and it held up on stand-ins that answer at
once, on one page and with a yes. Real providers page their lists, take minutes over a deploy, keep a
session per client, and say no inside an answer that is otherwise fine. What came of a call was lost in each
case: to the agent, to the audit log, or to both.

**Decision.**

- **A call has the provider's time, and one limit**, which whoever runs the instance sets:
  `PERCH_TOOL_CALL_MINUTES`, 10 by default and a day at most. The limits underneath stay out of its way
  (the MCP SDK's minute, Bun's five minutes for a quiet request). When it is reached, the provider is sent
  MCP's cancellation, and the connection is held until that is out. Perch cannot know whether the
  thing was done, so the answer says that it may have been, and to look before asking again. A provider
  that ends or breaks off its answer before the result is not waited for: that is `unreachable`, with
  the same warning.
- **`tools.called` says what happened** (§7.7, additive): `ok`, `refused` for the provider's no,
  `unreachable`, `timed_out`, and `denied` for Perch's own no. An answer marked `isError` is a no and
  reaches the caller as it came. `error` stays in the schema for rows that have it.
- **The error names the provider**, and for a key that is no longer taken it says where to connect again.
- **The gateway keeps no session and still lets a client listen.** The stream a client opens with GET
  stays open and hears `tools/list_changed` when a grant on the connection changes. It ends with the
  session, the membership, the connection or the token, and is asked about on both sides of the wait
  (ADR-0199). `/mcp/perch` and a project's own server have nothing to announce and answer 405, which
  a client takes for "no stream" and does not ask again.
- **A session's token is worth what the session is.** The row is looked at with every request, as the
  membership is, so an ended or deleted session's token is a 401. Its grants are removed on
  `session.status: ended` and, for what nobody heard, at start. They came with the session and have no
  `grant_added`, so they have no `grant_removed` either: the session's own event stands for both. A
  session a person opened is there to go back to and may never end, so Settings lists what somebody
  granted and gives the sessions as a number.
- **A server's name is given once** and kept in the connection's `metadata.serverName`: the provider's id
  for the first, the account's name with it for one after that. It is given when a list of servers is first
  made, to the workspace's connections before people's own and the oldest first: bots have only the
  workspace's, and go on finding their tools where they were. The first does not lose the plain name when a
  second comes, and the second does not get it when the first goes, because a name in somebody's
  `opencode.json` or a bot's spec would then mean another account. Bots' tools are named the same way, and
  one whose name is over the 64 characters every model takes ends in a digest, so that no two become one.
- **What a project's own server is called is one server's** in a workspace, checked under the
  workspace's row lock.
- **Perch's own tools have a schema each**, which the agent is shown and the arguments are held to. Their
  limits are the REST routes' (`services/limits.ts`). An unknown argument is refused as an unknown value
  is: both used to be dropped, and the answer read as if they had been followed.
- **MCP servers take a bearer unless the manifest says not**: `mcp_token_header` and `mcp_token_scheme`,
  beside the REST API's own two. MCP prescribes `Authorization: Bearer`, and a provider can want that
  there and a bare key on its REST API, so taking the REST fields for both would break the ones we ship.
  `perch connectors check` notes a manifest where this may have been overlooked.
- **An api token bound to no workspace** works on a project's own server wherever its owner is a member,
  as it does on `/mcp/perch` and over REST.

**Rejected.** 405 for every GET: the agent would find out about a grant that was taken away by being
refused. Restarting the limit with every progress message: a tool that reports for ever would never end.
Working a name out from the connections there are at the moment: it changes with them. Removing a
session's grants and leaving its token the twelve hours: a bot's session acts on the bot's grant and has
none of its own to remove.

**Not done.**

- The limit is the instance's, in its environment. There is no setting for one workspace or connection.
- Perch does not listen to providers: a tool one adds is there with the next list.
- An agent that gives up on its own does not stop the call at the provider. Its cancellation is a request
  of its own, and the gateway keeps nothing to match it with.
- A provider whose stream can be picked up again (its events have ids) and that never comes back is waited
  for until the limit.
- Which names are given out has no unique index behind it, nor do names of a project's own servers:
  `mcp_servers (workspace_id, lower(name))` would let the second go without the lock.
- `requires_permission` has no card for a session yet, and there are no rate limits at `/mcp`.

**Evidence.** `packages/connect/test/mcp.test.ts`, `manifests.test.ts`; `apps/api/test/mcp-gateway.test.ts`,
`local-mcp.test.ts`, `perch-mcp.test.ts`, `bots-mcp.test.ts`, `work.test.ts`; `packages/bots/test/mcp.test.ts`;
`apps/web/test/connection-grants.test.tsx`. By hand, a tool that took 320
seconds against a stand-in over HTTP, which came back with its result.

## ADR-0220: Who may read a thing hears of it, a client can tell what it missed, and a name is one person's or one bot's

**Status:** accepted; amends ADR-0054, ADR-0100, ADR-0199 and ADR-0215 · **Task:** code review, realtime and the inbox · **Spec:** §3.4, §5.2, §5.3, §5.7, §6, §7.1, §7.2, §7.3, §7.7

**Context.** Every event that named no topic went to its workspace's, so each member's socket was told what
REST would have refused them: that a private channel or a DM exists, who writes in it and when, who has read
what, and each line of the audit log. A client believed it was up to date after a restart it had slept
through, and when frames had been dropped because it read too slowly. The inbox and the mention count were
kept by several hands, and disagreed. Four things that have to be unique were looked for and then written.

**Decision.**

1. **One function says who hears an event** (`apps/api/src/ws/audience.ts`), for whatever is published
   without a topic. An event with a channel in it, or a thread, goes to those who may read that channel; what
   somebody has read, to them; `audit.logged`, to whoever may read the log; the rest, to the workspace. It is
   not up to each place that publishes, so a new event cannot forget. What cannot be looked up
   is told to nobody. Subscribers in the process (inbox, push, bots, webhooks, audit) hear everything, as
   before.
2. **On the wire it is still `ws:<id>`.** On the bus each person has a topic of their own beside the
   workspace's, and a client hears both as one stream. Its seqs are the sum of the two: one more for each
   event this person hears, the same on all their devices, and a listener who may not hear a room cannot see
   from the count that something was said in one. Every screen, a page that was open before the upgrade and
   somebody's script go on as they were, a replay after a reconnect included.
3. **A count that begins again begins past the one before.** A topic counts from the time in milliseconds.
   After a restart, or when a topic was forgotten (ADR-0165), whatever a client comes back with is older than
   anything kept, and it is told to read again. A seq that was never given out is the same gap. A `subscribed`
   says `quiet` when nothing was published yet, which a seq of 0 used to say.
4. **A client that reads too slowly is hung up on.** Past what a socket may have waiting, Bun drops the frame
   and says so. The client is back in a moment and asks for the rest. The web client also asks as soon as an
   event skips a seq.
5. **A mention is a row** (`message_mentions`, migration 0045), written wherever a message is, by a person or
   a bot, in an edit or in a bot's finished answer. The count beside a channel is the unread ones that are
   still there. `message.updated` carries `named`, the people it names who were not named before, and the
   inbox and push take them from there; and `unnamed`, those it names no more, whose count is one less.
6. **The inbox says everything that happens to an item.** An item that was put off comes back when its time
   does, by a timer in the api's process that sleeps until the next one, at the top and with
   `inbox.returned`. Deleting a message takes its words out of every item that quotes it and resolves them:
   ADR-0100 keeps what was true when an item arrived, and ADR-0174 says that what a message said goes with
   it, which is the stronger promise. Deleting a bot resolves what it had put there. `open` and `total` are
   counted, and `before` is the next page.
7. **A private channel that nobody is left in belongs to whoever may archive channels.** They find it in the
   list, read it, archive it or join it. While one person is in it nobody else is told that it exists, and a
   DM or a group is never opened this way. Leaving stays everybody's to do (ADR-0090). It does let an owner
   read an abandoned private room, and the question before leaving says so.
8. **A handle is one person's or one bot's in a workspace.** They are in two tables, so triggers hold it, with
   a lock for each name, and refuse as a unique index would. Somebody who joins where a bot has their handle
   gets the next free one when it is their first workspace, since nobody knows them by it yet. Anybody else
   is known by theirs, so they are asked to change it and accept again.
9. **What was looked for first is still decided by the index.** The loser of two is told of the conflict, or
   gets the next free name where Perch picks it. An account without a profile gets one at its next request.
10. **`allowedModels` is gone from a workspace's settings.** It was stored and limited nothing; policy.yaml is
    what limits models (ADR-0101). A PATCH changes the settings it names.

**Rejected.** Publishing on `channel:<id>` for rooms that are not public, with clients subscribing to each:
a page from before the upgrade would have gone deaf in every DM, a new room could only be heard of on another
topic first, and every screen would have had to know which rooms are which. Leaving out what a listener may
not hear as it is sent, with the workspace's own seqs: the holes in the count would say how much is said
elsewhere, and a client could not tell a hole from a loss. Refusing to let the last person leave: a member
cannot archive, so they would be kept in. A gap told by an id of the process in `hello`: it does not cover a
topic that was forgotten, nor a client that does not know of it. Renaming one of a bot and a person who share
a handle already: files, chains and people's habits name them.

**Spec deviations.** §7.7's list gains `inbox.returned`, and `message.updated` an optional `named` and `unnamed`. §7.1's
inbox gains `before` and `total`, and `open` no longer depends on what was asked for.

**Consequences.** Mentions that an edit or a bot had made before the upgrade and that are still unread are not
counted after it: the inbox, which the migration reads, never had them. A bot and a person who share a handle
from before keep it until one of them is changed, and a mention means both. `read_state.mention_count` stays
in the schema for the version before this one, and nothing uses it. A resolved line about a deleted message
keeps its title, which says who named whom and where. A bot's runs and a session's steps name no channel, so
that they happened is still the workspace's, as the Agents list needs. A notification that is on a phone already cannot be
taken back.

**Evidence.** `apps/api/test/ws.test.ts`, `messages.test.ts`, `inbox.test.ts`, `push.test.ts`,
`channels.test.ts`, `workspaces.test.ts`, `invites.test.ts`, `auth.test.ts`, `bots.test.ts`, `bot-api.test.ts`
and `unfurls.test.ts`; `packages/bus/test/bus.test.ts`; `packages/db/test/names-and-mentions.test.ts`, on
Postgres too; `apps/web/test/ws.test.ts` and `home.test.tsx`.

## ADR-0221: A provider's secret goes in as it is, an event goes out signed, and a file is there while a message has it

**Status:** accepted; amends ADR-0093, ADR-0094, ADR-0119 and ADR-0143; amended by ADR-0228 (which changes have an event) · **Task:** review, webhooks and files · **Spec:** §1, §3.5, §5.2, §5.4, §6 (`outbound_webhooks`, `files`), §7.1, §7.3, §7.7, §7.8, ADR-0112, ADR-0133, ADR-0173

**Context.** ADR-0143 took every provider without a key pair for one that accepts a secret of Perch's.
Most make their own and only show it, so endpoints for Stripe, Slack, Clerk, Vercel, Linear, Sentry and
HeyGen could be made and never verified a delivery. Spec §6, §7.1 and §7.7 have outbound webhooks, and
nothing had built them or said so. A file was as private as its message to read, and anybody's to post
again; nothing ever took one away.

**Who makes the secret is in the manifest.** `webhook.secret_from` is `perch` or `provider`, an Ed25519
key always being the provider's, and `secret_hint` says where the provider shows it. A `key` is required for the one
and refused for the other. `secret_encoding` and `secret_prefix` say how the text becomes the key: Svix's is
base64 behind `whsec_`, Stripe's `whsec_` is part of it. `hmac_sha1` is Vercel's. Only a secret that could never
verify is refused when it is pasted; a wrong one looks like a right one until a delivery arrives.

**The event and the id are read from the body where the provider has them there** (`event_path`,
`id_path`), after the signature. An id in the body is signed, and one in a header mostly is not. Slack's
`url_verification` is answered with its `challenge`, once signed. X wants a signature over a value of its choosing
before it registers a URL, and gets none: a signature Perch would give over anything asked for vouches for
nothing. The manifest keeps X's scheme, and docs/connections.md says it cannot be registered.

**An endpoint is found, and a signature offered, before a body is read**, and then no more than a megabyte
of it. The rest of the api follows: a caller nobody knows has a megabyte read, and the Bot API looks at the
token first. An archived channel is a 409 to the provider, not a 200 for a card nobody will see.

**Outbound webhooks are small.** An admin names an address and events, over REST.

- *What can be asked for* is a list of events that go to the workspace's own topic, so nothing an
  endpoint is sent is news to any member. Messages are not on it: a private channel is not the admin's to
  forward, and the Bot API hears the channels a bot was put in.
- *A delivery is a job*, with a worker of its own beside the index's: retried under one id for about an hour
  and then given up on. Five in a row given up on, a thousand waiting, a `410` or a refused address switch
  the endpoint off, which the list and the audit log say, and an admin switches it on again.
- *Signed as Standard Webhooks says*, because receivers have libraries for that. The secret is kept
  encrypted: §6's `secret_hash` can check a secret, not sign with one.
- *`connection.failed`* is one of the workspace's connections that turned `invalid` or `expired` (ADR-0222),
  said once by whoever noticed first. A provider that is only down is not one, and what becomes of somebody's
  own is on that person's topic, so no endpoint is sent it.
- *A secret that no longer opens*, because the master key was lost, switches the endpoint off at its next event.
- *Addresses are ADR-0173's*: public and https, or private where the operator says so; checked when entered
  and at each delivery. Redirects are not followed. Events and logs have the origin only.

**A file is there while a message has it.** Naming one in a message takes the right to read it, for people
and Bot API bots; what a message has already it keeps. Whatever removes the last message that has a file,
or edits it out, lets go of the file in the same transaction, with the row locked so that a message being
written at that moment counts. A daily job removes the bytes, half an hour before the default backup, and
uploads no message had within a week. A preflight card has its pictures as a message has what is attached
to it, so whoever sees the card sees them. It also forgets webhook deliveries after thirty days, and laptop
mode runs it.

**A part of a session's id is good only when it fits one.** UUIDv7s begin with the time, so either end
counts and two candidates mean no card. Work items unfurl, by `KEY-n`, and links in §7.8's form are
resolved in the workspace they name. The grammar is one file, `@perch/events/identifiers`.

**Additive events** to §7.7: `webhook.created|updated|deleted`, `bot.token_created|token_revoked`. Ids
only: the whole workspace hears them. `webhook.failed` is also a delivery refused on its way in, with the
`provider` for the `url`, at most every ten minutes an endpoint, because strangers can cause it.

**Paths that differ from §7.1.** `apps/api/test/api.test.ts` holds the list against the OpenAPI document,
and these are what it lets through:

| §7.1 | Here | |
|---|---|---|
| `/api/messages/{m}` and what is under it | `/api/workspaces/{ws}/messages/{m}` | every route of a workspace's own names it, and the check is on the name |
| `.../webhooks/inbound` | `.../webhooks` | where it has been since task 3.4, and clients have it |
| `/api/sessions/{s}/share` | not built | see below |

`.../webhooks/outbound` is where §7.1 has it, with a `PATCH` to switch one on again.
`GET /api/threads/{root}/facts` is new, read-only, and leaves out what Perch keeps there about the chain.

**Rejected.** Letting a pasted secret be tried in every encoding: a manifest that does not say which is a
manifest nobody can check. Removing a file's bytes with the message: a transaction that fails afterwards
would have a message without its file. Sending outbound events from the bus directly: a restart would lose
what was waiting. Following redirects: the event would go where nobody sent it.

**Not built.**

- Sharing a session (§7.1 `share`). Preview links and a session's own URL are what there is.
- A page for outbound webhooks, and one for a thread's facts, which only bots write.
- §7.3's webhook transport for bots, still (ADR-0176). Outbound webhooks carry the workspace's events, not a
  bot's.
- A card for a pull request (`pr:42`): Perch has no copy of one to answer from.
- Vercel's, Sentry's and HeyGen's schemes are written from their documentation as known, without a published
  example to test against; Svix's, Slack's, GitHub's and Stripe's are tested with theirs, and Linear's
  headers were read in its SDK.

**Evidence.** `packages/connect/test/webhooks.test.ts`; `apps/api/test/webhooks.test.ts`, `edge.test.ts`,
`files.test.ts`, `bot-api.test.ts`, `unfurls.test.ts`, `messages.test.ts`, `api.test.ts`;
`packages/events/test/identifiers.test.ts`; `e2e/connections.e2e.ts`.

## ADR-0222: A connection's state is what the provider said, its owner's is theirs alone, and a key that opens nothing starts nothing

**Status:** accepted; amends ADR-0009, ADR-0082, ADR-0105, ADR-0127, ADR-0150 and ADR-0173, extends ADR-0198 and ADR-0199; amended by ADR-0228 (the inbox says when to connect again) · **Task:** code review, connections and vault · **Spec:** §1.6, §3.5, §5.3, §5.5, §6 (`connections`), §7.1, §7.7, §8

**Context.** A connection had two states that matter, and any trouble at all led to the second: a provider
that was down for a minute, a test that asked the wrong server, a GitHub App whose tokens speak as no user.
New sessions leave a refused connection out, so a wrong word there took tools away. In the same way the
parts of the on-behalf-of rule had each been built, and no path led through them. And nothing compared the
master key with what it is for.

**Decision.**

- **The state is the provider's last word.** `invalid` only for a no to the credential: 400, 401 or 403
  from a token endpoint or a test call (a 403 that says "too often" is not one), 401, 403 or 404 when an
  installation token is asked for, and 401 from the MCP server a sign-in was made at. `unreachable`, a new
  value of `connections.status`, is everything else that is not an answer; it never replaces a refusal, and
  such a connection is used and granted to sessions as before. `expired` is a sign-in that ran out with
  nothing to renew it: Perch says so instead of sending a dead token. What works makes it `active`.
- **Test asks whoever the credential is for.** An app is asked for a token, and GitHub, as the app, whose
  installation it is. A sign-in's MCP server is asked for its tools. Everything else goes to the manifest's
  `test_path`; without one nothing is called and the row is not `testable`.
- **A token signed in for at a typed server is that server's alone** (RFC 8707). `apiToken` is the door for
  the provider's REST API and refuses one, so a deploy, a push and a pull request do too, and no bot picks
  such a connection to push with. The provider's own
  server with parameters behind it is still the provider's: they ask the same server for less.
- **`token_scheme` is about pasted tokens**, and has `bot` for Discord. What a sign-in gets goes behind
  `Bearer`, unless the manifest names a header of the provider's own. `ok_field` is for a provider that says
  no with a 200. `oauth.refresh` is for the reader: a refresh token that is sent is kept.
- **A token is looked at before there is a request.** Visible ASCII, or it is a 422 that does not repeat it.
  Bun's error for a header it cannot send quotes the header, so no such request is made; one stored before is
  refused with a fixed sentence. Of a token endpoint's refusal only the protocol's error code is repeated.
- **What is done with somebody's own connection is told on `inbox:<owner>`**, which is that person's topic
  already, and not on the workspace's: `connection.*`, `tools.called`, and the two events of somebody's own
  model key. A topic of its own kind would have been the same people. The page that shows the inbox passes
  over them.
- **It goes when its owner does.** `member.removed` takes the rows at once; handing the tokens back to the
  provider follows and nobody waits for it. At start Perch looks for any that are left, which is also how
  those of people who left before this version go. `connectionFor` asks for the membership in between.
- **Removing a GitHub sign-in ends its own token** (`DELETE /applications/{id}/token`) while another one to
  the same account is kept, and the whole grant with the last. An account that is not known counts as the same.
- **Whose turn it is decides, not the flag alone.** Somebody's own connection is good in a bot for the
  person the run acts for (ADR-0198, handed on by a tag as there). `obo: false` is only for the owner's own
  private bot, and adds its schedules and webhooks; it is asked at each use, so a bot that was shared since is out until the grant is given again. A tool
  of such a connection that needs a yes takes it from the owner only.
- **A grant given again keeps what it is not told about**; `null` takes a limit away. `connection.grant_added`
  has the limits that came of it. `channels` for anything but a bot is a 422. A bot's spec that names a
  provider means the first connection of it that the bot was granted.
- **Perch does not start on a master key that opens nothing here.** Every ciphertext has its key's id, so one
  query a table answers it (a model key removed from under a brain leaves an empty one, which needs none). The laptop's new key is written after that look, not before. Some that open and
  some that do not is a mixture that an earlier version could make, and starts, with the others marked.
  `PERCH_MASTER_KEY_LOST=on` says the key is gone: its id is kept as given up, connections and model keys it
  sealed are marked, the deploy key and the push key are made again when next needed, and nothing is deleted.
- **Additive to §7.1:** `GET` and `DELETE …/oauth-clients`, `GET …/connections/{id}/tools`, and `testable` on
  a connection. An app saved again without its secret keeps it while the client id is the same. That the apps
  changed is `workspace.updated {changes: ["oauth_clients"]}`, as the deploy key's change is.

**Rejected.** Keeping the state to the four values and an "unreachable since" beside it: every reader would
have to know that both count. Marking a pasted token invalid when an MCP server refuses it: the provider's
REST API may go on taking it. Treating an answer without an account as a refusal: Notion's bots may have no
name. Deleting what a lost key sealed: keys are found again.

**Not built.**

- Spec §3.5 wants shared bots' Supabase connections to be one project, read only, by default. The address for
  it can be signed in to now, and docs/connections.md gives it; Perch neither asks for the project nor adds
  the parameters by itself.
- Lending a workspace connection to a person's session has no button. It is a REST call, as docs/mcp-gateway.md
  says.
- An open page shows a change of state when it asks again. `connection.failed` is published when a
  connection turns `invalid` or `expired`, once, and nobody's page listens for it.
- Nobody's own model keys are removed when they leave: they cannot be used from then on.

**Where the providers' rules are from.** Their documentation sites could not be opened from where this was
written. GitHub's (what a grant deletion takes with it, `/token` beside it, that an installation is asked for
as the app) and Notion's (`refresh_token`) are from their own published packages, `owner=user` is from arctic;
Atlassian's `read:me`, Linear's day-long tokens and their bearer, and Supabase's parameters are from search
results that quote the documentation. Slack's 200 with `ok: false`, Discord's `Bot`, GitHub's 403 at `/user`
for an installation and Vercel's `user.username` are from knowledge. None was tried against the provider.

**Evidence.** `apps/api/test/connections-oauth.test.ts`, `bots-mcp.test.ts`, `restart.test.ts`,
`seed-connectors.test.ts`, `brains.test.ts`; `packages/connect/test/connect.test.ts`, `manifests.test.ts`,
`discovery.test.ts`; `packages/gateway/test/catalog.test.ts`, `embeddings.test.ts`;
`apps/web/test/connection-grants.test.tsx`; `apps/cli/test/laptop.test.ts`; `e2e/connections.e2e.ts`.

## ADR-0223: Nothing that cannot be undone happens on one click, a list says what it knows, and a build is followed by the api

**Status:** accepted; amends ADR-0055, ADR-0079, ADR-0085 and ADR-0106, extends ADR-0207 and ADR-0215 · **Task:** code review, the panels of Code, Work and Settings · **Spec:** §4, §5.1, §5.5, §5.6, §5.7, §7.1

**Context.** The screens beside the editor had grown one at a time, each with its own idea of what to do when
something is about to be lost, when the api does not answer, and when the window changes. One click removed a
project with everything nobody had pushed. A list that was refused looked like an empty one. A phone turned
on its side emptied every form.

**Decision.**

*What cannot be undone asks first*, and says what goes with it. The line is whether the screen it is done on
can bring it back: a budget, a grant, an invite or a shared link is made again there, so those are one click;
a project, a membership, a machine, a connection, an endpoint a provider posts to, a key, a token, a value
nobody can read any more (a registered app's secret is one), a closed cycle and a race are not. The question is the page's. The API does what it is told.

*Being read, refused and empty are three things.* `Loaded` draws them, from a query, for a list in a page or
a panel, with the api's own words and Try again; `SectionNote` does it for a section of the sidebar. "None
yet" is written inside it, so that it can only be drawn from an answer, and a number that is not known is not
0. A list that is there stays up through a later failure.

*The shell is one tree.* The page and the drawer are the same elements at every width. The sidebar and the
panel stand in two different places, so what is in them is drawn into an element of its own, and that is
moved. It is drawn while it is in sight, and kept through a change of width that put it out of sight. A sheet
goes by where things are on the page to tell a press inside from one outside, because in the tree what it
shows is not inside it.

*A decision about a hunk is about what it says*: the lines, and where they are in the file it changes. The
header's numbers for the new side are left out, since they change with every hunk above it.

*The api follows a build.* ADR-0106 left it to the panel, and the card in the channel stood still as soon as
that tab was closed, which is when people look at the card. A row in the job queue is the next look, so a
restart does not end it. It is asked on the connection of whoever deployed, while they are a member and it is
theirs, at growing intervals and for three hours. It has a worker of its own: a provider that is slow to
answer must not hold up a bot's schedule. Nor does it hold up a stop, whose seconds are for the bots that are
answering (ADR-0214): the question ends with the worker and is asked again after the start.

*A list of the provider's is read to its end*, or to a thousand, and says when there was more. Comments are
asked for from the newest, so that what is left out of a very long review is its beginning. A check that
failed is first.

*A tool's failure is an error to the panel that asked.* `isError`, and words where a list was due, are a 502
with the provider's words. To an agent the same answer goes on as it came (ADR-0219): it can read it.

*Keys in Code mode.* ⌘I and ⌘L are the project's, bound where a project is on screen, and whoever is nearer
to a key has it first, which keeps the terminal's Ctrl+L. CodeMirror's own ⌘I is given up. In a session's
composer `/plan`, `/build` and `/undo` are Perch's; undoing is the restore that is there already, with its
question. `/redo`, `/share` and `/model` are refused with a word. Any other `/word` goes to the agent, and so
does `/compact`: several agents have commands of their own, and Perch cannot tell a command from a path.

*Strings.* Whatever is not said by the first screen is in a fragment, the setup, invite, profile and Hub pages
included, which amends ADR-0085's sixth point: those pages are components now. A test finds a module that
says a fragment's string without importing it.

**Rejected.** Typing the name of a project to delete it: the list of what goes is what stops a slip. A
provider's webhook for deploys in place of asking: it needs an address the provider can reach, which a Perch
on a laptop does not have. Keeping the panel mounted whenever it is folded away: a pane nobody sees would go
on reading, and take a queued action.

**Not built.**

- Of §4's list for Code mode: `/redo`, `/share`, `/model` and a brain picker in a running session, an `ask`
  mode, a `/compact` of Perch's own, and rebinding any key.
- A deploy that is still going after three hours is not asked about again; **Check again** is on the panel.
- The panel's last deploy is the browser tab's. After a reload only the card has it.
- Deploys are Vercel's only, as ADR-0106 has it, and a provider's webhook does not update the card.
- A pull request is red on some hosts through commit statuses, which are not check runs and are not read.

**Evidence.** `apps/web/test/` (asks-first, loaded, session-pane, open-session, ship-panel, git-refresh,
pull-requests-panel, file-tree, editor-store, strings), `packages/ui/src/shell/shell.ct.tsx` in Chromium at
both widths, `apps/api/test/deploys.test.ts` and `pull-requests.test.ts`.

## ADR-0224: What the settings promise is done in every mode, a restore is whole or not at all, and one list says which names are Perch's

**Status:** accepted · **Task:** code review, platform · **Spec:** §1.6, §3.1, §6, §7.1, §8, §9.1 · **Amends:** ADR-0057, ADR-0067, ADR-0093, ADR-0150, ADR-0172, ADR-0175, ADR-0177

**Context.** The parts under everything else each did most of what they said. A query that failed put the
values it was given into the log. A job was run again while it was still running, and a schedule ended
with the process that died in it. Laptop mode took the settings for backups and retention and did neither.
A backup carried the projects and no restore put them back. A name that Perch answered to could not be
signed in at, because better-auth kept a list of its own.

**Decision.**

*What a failed query was given is told to nobody.* `packages/db/src/errors.ts` says what may be told: the
statement with its placeholders and the database's reason. The logger takes the values out of whatever is
on its way to a line, by the error when there is one and by drizzle's wording when there is only a text.
`detail` and `where`, in which Postgres quotes the row, are left out. A job's `last_error` and what the
entrypoints print go by the same function. better-auth throws what it did not expect to Perch's handler.

*A claim is renewed, not timed.* A worker renews the lock of the job it runs three times in the lock's
life, and writes an outcome only while the lock is its own. A cron row that is out of attempts and held by
nobody starts over at its next occurrence, says why, and is logged; ADR-0175 did that only for a handler
that failed. `concurrency` is what it says. The supervisor archives projects on a worker of its own.

*The same workers in every mode.* `startInstanceWorkers` in `apps/api/src/jobs/workers.ts` has the queues and
the schedules that are Perch's, for the api, the `worker` entrypoint and laptop mode; index passes have the
worker ADR-0212 gave them, on the ordinary lock now that a claim is renewed.

*A stop answers what is running.* The listener refuses new requests with 503 and lets the running ones
finish within the five seconds they had, then closes. ADR-0177 let the handlers finish and threw their
answers away.

*A restore has the two halves a backup has.* The api does not mount the projects volume (ADR-0067), so
`restore-projects`, in the supervisor's container, unpacks the archive, into the volume or not at all.
`restore` refuses a backup with projects in it until it is told `--without-projects`, and names the other
command. It copies the files into their directory before it loads the database and moves them to their places
after, so that a full disk is found out with nothing changed. They are added to the ones there, which are a
live instance's when somebody restores into a database beside it. The files are the supervisor's own afterwards: the uids members had are in the homes volume,
which no backup has, and a new runner would give them to other people. Laptop mode unpacks a team's
projects into its data directory, or leaves them out for the same flag; they go into place with the rest of
what ADR-0225 swaps in, and out again with it when that fails. `--force` never writes over a project. A backup has its name when it is whole and `.partial` until then.

*A restore needs no superuser.* Where the role may not set `session_replication_role`, the foreign keys are
dropped and made again from `pg_get_constraintdef` in the load's own transaction.

*`--force` is gone from the team restore.* It could not work: two instances share unique keys. Emptying a
database is the operator's to do, and docs/backups.md has the commands.

*One list of names.* `ownOriginOf` in `apps/api/src/auth/edge.ts` answers for sign-in, for writes with a
session cookie and for sockets: the public URL's origin, or a page at the very host and port the request
was addressed to, when that is the public name, a listed one, `localhost` or an IP address. In laptop mode
the machine's other name is the public URL's own (ADR-0225). The preview
domain is not on it. Hosts are compared, since a proxy that ends TLS makes the request plain http; the
public name itself keeps its scheme.

*Single sign-on joins an account when its owner says so, or when the operator does.* Signed in, somebody
connects the provider under Settings, Security. `PERCH_OIDC_LINK_BY_EMAIL` (new, off) joins by address
when the provider says the address is verified. It is off because sign-up is open and checks no address:
an account somebody made under a colleague's address would be shared with that colleague. Many providers
vouch for no address (Entra ID says nothing of it), so the provider is one of better-auth's
`trustedProviders` for the way back of a round trip that was begun from inside an account, which its state
says, and for no sign-in: that would join on an address anybody may claim.

*Before setup every road to an account is closed*, the provider's callback included.

*Indexes are made in the migration.* `CREATE INDEX CONCURRENTLY` cannot run in the transaction the
migrations share, and an upgrade with compose has no old api running beside the new one. Building one
stops writes to its table and not reads, for about a second per million rows. The audit log's queries now
say `desc nulls last`, as its index does.

*Settings that do nothing are not offered.* `PERCH_S3_*`, `PERCH_ALLOW_LOOPBACK_REDIRECTS` and
`PERCH_DEFAULT_LOCALE` are in spec §8 and had no code behind them. They are out of `Env` and
`.env.example`, and an instance that sets one is told at boot.

**Not built, from the spec.** Files in an S3-compatible bucket (§3.1, §8): reads, ranges, deletes and
backups would all have to know of it. A default locale, and a person's locale and time zone: there is one
language, and times are the browser's. The columns and the `/api/me` fields stay, and the profile page
does not ask. Loopback OAuth redirects as a setting: `PERCH_PUBLIC_URL` decides the callback.

**Rejected.** A nightly backup of laptop mode's projects: they are a person's own checkouts beside their
other files, and the database backup is small enough to keep seven of. Mounting the projects volume in
the api for a restore. Making a hanging job end: a claim that is renewed keeps one that never returns, and
how long a bot may take is the bot platform's to say.

**What remains.**

- With an `https` public URL the session cookie is a `__Secure-` one, so a second name needs TLS too.
  Passkeys, single sign-on and mailed links work at the public URL only.
- Members' homes are in no backup.
- The list of actions beside the audit log still reads the workspace's rows.
- A renewed claim is lost when the database is away for a minute; the job is then run again when it is back.
- A log pipeline keeps what earlier versions wrote to it.

**Evidence.** `apps/api/test/` (logging, auth, setup, edge, shutdown, backup, backup-volumes, supervisor,
audit, messages, api), `packages/jobs/test/jobs.test.ts` and `packages/db/test/backup.test.ts` on PGlite
and Postgres 16, `apps/cli/test/laptop.test.ts`, `apps/web/test/` (sign-in-errors, stale-build), and
`e2e/auth.e2e.ts` on both viewports.

## ADR-0225: A program that is installed says why it stopped, and ends with everything it started

**Status:** accepted; amends ADR-0048, ADR-0058, ADR-0063 and ADR-0175 · **Task:** code review, programs · **Spec:** §2, §3.1, §4, §8

**Context.** `perch`, the desktop app, `perch init` and the compose files were each tried by somebody with
a terminal, a clean machine and the documentation. Opened with a click, after a crash, beside an older
or a newer copy of itself, or with a sample line uncommented, they failed without a word or said something
that was not so.

**Decision.**

- **The desktop app's server is a process of its own on every platform**, where ADR-0063 had it in the
  window's on macOS and Linux. It stops when its parent's end of a pipe closes, which the system does
  however the parent goes. AppKit ends an app for Quit, for the Dock and for a logout without returning to
  its JavaScript, so nothing that is written there could stop the dev servers and close the database. It
  costs a second Bun process, and a moment in which the app has gone and its server has not: one that is
  opened then waits, ten seconds at the most, for a holder of the directory that no longer answers.
  `PERCH_DESKTOP_SERVER=inprocess` is what the other tests run on.
- **It has the PATH of the person's login shell** where no terminal started it. The shell is asked for it
  between two marks, as a login and interactive one, because that is where people's profiles put it; for
  three seconds at the most, and with the usual places added in any case. In a process of its own that is an
  environment it is started with: Bun looks programs up by the one a process began with.
- **A start that fails is a sentence.** What a person can put right (a setting, a port, a directory in use,
  a database that is newer or does not answer) is said without a stack, by one function for the api,
  the supervisor and the CLI. The desktop app says it in its own window, and with the platform's message
  where the webview is what is missing. A fault of the code keeps its stack: there it is what is wanted.
- **A database with migrations this build does not have is refused**, under the migration lock and before
  anything is written, by every entrypoint, `perch doctor` included. Most migrations only add, and older
  code would mostly work on them; which ones do not is known only afterwards. It takes the quick way back
  after an upgrade away from operators; the backup from before is the way back.
- **On a machine of one's own, `localhost` and `127.0.0.1` are the same Perch.** Both are its own origins in
  laptop mode, on its port and scheme, and a preview has the name of the page that shows it: to a browser
  the two are different sites, and a frame on the other one keeps no cookie. Passkeys are `localhost`'s,
  since an address cannot have any. The address `perch dev` works out for itself stays `127.0.0.1`:
  provider callbacks and MCP clients are registered with it.
- **Where the lock file decides (macOS, Windows, musl), it is believed less.** A lock from before the machine
  started is a leftover; one leftover is replaced by one process; and the refusal names the file whenever
  it was the file that said so.
- **A restore replaces, all or nothing.** Everything is made beside the old data, then renamed into place;
  the files are replaced with the database they belong to, where they used to be mixed, and so either of
  the two is reason to ask for `--force`. Only the key that makes way is kept.
- **The compose file sets what its own profiles need**: where its Ollama is, and that its tunnel's
  `X-Forwarded-For` is believed. A name that is not running resolves to nothing and costs nothing. The
  tunnel leads to the api and not to Caddy, which would redirect to https what Cloudflare has already
  ended. `PERCH_CADDY_IMAGE` is where an image with another DNS module goes; ADR-0058 has one module per
  image, and still does.

**Rejected.** A menu item of our own for Quit: it leaves the Dock, a logout and a crash as they were.
Reading `/etc/paths` for the PATH: it does not have what nvm or npm add. Making `localhost` the default public URL:
it would break callbacks people have registered. Merging a backup's files into the ones there.

**What is left.**

- Signed in at `localhost`, a connection's sign-in still comes back to the public URL, which `perch dev`
  has at `127.0.0.1`, where that session is not. `--public-url http://localhost:3000` makes it one address
  throughout; the desktop app does that for its own.
- A Perch killed on macOS or Windows whose number another program has had since the same boot is still
  taken for running, and the file has to be removed by hand, as the refusal says.
- A machine that loses power in the middle of a restore's last renames can be left with the old data beside
  its place, as `data.old-<time>`.
- The files of a restore need room twice until it is done.

**Evidence.** `apps/desktop/test/child.test.ts`, `desktop.test.ts`; `apps/cli/test/data-lock.test.ts`,
`laptop.test.ts`, `init.test.ts`; `apps/api/test/api.test.ts`, `edge.test.ts`; `packages/db/test/schema.test.ts`;
`scripts/dockerfiles.test.ts`. The window, its failure page and a signal were seen under Xvfb with
WebKitGTK. `docker compose config` took every sample setting, and `caddy validate` both Caddyfiles. On a Mac
and on Windows only CI has run it: the click, the message box and the Dock have not been seen there.

## ADR-0226: A release is public when all of it is there, and an installer tries what it installs

**Status:** accepted; amends ADR-0022, ADR-0149 and ADR-0195 · **Task:** code review, releases · **Spec:** §1.3, §2, §8, §9.1, ADR-0058, ADR-0170, ADR-0171

**Context.** ADR-0195 gave the images their names once all of the images were built, which is not once the
release is: `latest` moved before the binaries, the desktop apps or the signatures existed. Two of the five
binaries had never been run anywhere, and the npm package could not be run at all. Running the workflow for a
version that was out replaced its files with a build of another commit. The installers could leave half a file
where a working perch had been, said "installed" of a binary that does not start on that machine, and took a
signature that could not be had for a release that has none.

**Decision.**

- **Everything is made first; names come last.** Images are pushed by digest, and the index over the two
  architectures too: its digest is the hash of what buildx would push, so it needs no tag, not even one that
  says "candidate". Every binary is run on a machine of its own kind, every image is started and scanned by
  its digest. (What it is asked is `perch doctor`, which on a new data directory tries a database in memory:
  it makes none on the disk, and a build without the database's own files is still found out.) Then, in this order: one signature, a draft release with every file, the version's tag on all
  four images, `latest` and `<major>.<minor>`, the release, and what points at it. The images come before the
  release because a new `perch init` asks for them by its own version.
- **A version is one build of one commit.** It is refused before anything is built when it is released, tagged
  at another commit or an image's tag, and a version's image tag is never moved. What failed is finished with
  "Re-run failed jobs", which uses what was built. The way out of a release that is wrong is the next one.
- **One signature over the whole directory** that becomes the release, whatever is in it. The desktop apps'
  own checksum files, which nothing vouched for, are gone.
- **No cache.** The layer that takes the distribution's security updates is the same line in every release, so
  a cached one is the last release's. The price is build time.
- **What decides or cannot be undone is a script** (`scripts/release.ts`) with tests against stand-ins; the
  workflow is what waits for what, which is tested as text. `gh` in place of a third party's release action:
  that job may write to the repository.
- **A long-lived secret is in one step's environment.** There is one, npm's. A job that has to know whether
  it is set is given a yes or no.
- **An installer verifies or stops** (`install.sh`, `install.ps1`, `perch upgrade`). With cosign on the
  machine, a signature that is missing stops it, as one that does not hold always has: whoever can change a
  file can leave one out. `PERCH_ALLOW_UNSIGNED=1` and `--allow-unsigned` are for v0.2.0 and older. A server's
  error is never an unsigned release. Without cosign it is as ADR-0149 has it.
- **It tries the new one, beside the old one, and replaces it by a rename.** What is asked is `--version`, and
  the answer has to be the release's: an old, signed file under a new name is not that. Downloads are given up
  on after thirty seconds of silence and tried four times. The Linux binary stays glibc's and AVX2's; the
  container image has Bun's baseline build and needs neither, and the installer says so.
- **`install.ps1` downloads with `curl.exe`**, which every Windows that Bun runs on has: Windows PowerShell's
  own command has no limit on a transfer that has stopped. It is told of the proxy in Windows' settings, and
  not to look up revoked certificates, which is how that command goes out. The user's PATH is edited in the
  registry, unexpanded.
- **The npm package depends on `bun-pty`** instead of bundling it, since the library for each platform is in
  that package, and finds its embedded files beside itself. The tarball that was tried is the one published.
- **The Python SDK is built**, as ADR-0022 decided: a wheel from the committed `openapi.json`, on the release
  and not on PyPI. CI generates and loads it on every push. It is a tool of the release, and no Python of
  Perch's own is in it.
- **Caddy's module has a version**, and the two modules Caddy pins below their fixed versions are replaced, as
  Hermes' are (ADR-0195).

**Rejected.** A `candidate` tag for the images on trial: somebody would pull it. Refusing a release whose CI
is not green: the maintainer's sessions push to `main` and release from it (ADR-0065), and the workflow now
runs what it publishes itself. musl and baseline binaries: the terminal's native library has no musl build,
and ten more targets would be ten more to run. Checking the signature without cosign (ADR-0149).

**Not done.**

- A patch for an older version, released after a newer one, takes `latest`. Perch supports the newest
  release only (`SECURITY.md`).
- The operating systems' own signatures: the desktop apps are still not notarized, nor signed for SmartScreen.
- Actions are on major tags until Renovate's first run pins them (`docs/ci.md`).
- `npx perch-dev` runs on the machine's Bun, which reads a `bunfig.toml` and a `.env` where it is started; the
  binaries do not (ADR-0200).

**Evidence.** `scripts/release.test.ts`, `disclosure-drill.test.ts`, `dockerfiles.test.ts`,
`repo-invariants.test.ts`; `apps/cli/test/install.test.ts`, `upgrade.test.ts` and `build.test.ts`; and
`apps/runner/test/identity.test.ts` as root. Joining and naming were run with buildx against a registry on
one machine, `install.ps1` under PowerShell 7 on Linux up to the registry, `install.sh` against the real
releases. Not seen yet, because only a release shows it: the workflow on GitHub's machines, the Intel Mac
among them, GHCR taking an index by its digest, cosign's part, and a draft with every file. The first run of
it should be a pre-release, which moves nothing people use.

**Seen on 2026-12-28, with 0.5.0-rc.1** (run 52245262552): all of that, on its first run, and `latest` where it
was. The Apple silicon job got no machine three times, and each time nothing was public and nothing was built
again.

**Amended 2026-12-28: the page says what somebody wrote about the version first.** GitHub lists the pull
requests since the last release, and what lands on `main` without one (ADR-0065) is in none of them: the page
of 0.5.0 would have said neither what is new nor that a backup comes first. So the draft begins with
`.github/release-notes/<version>.md` when there is one, a pre-release with its version's. The changelogs stay
where every change is; one of them as the text would be thirty pages.

## ADR-0227: A policy is held by what it is about, and what is committed is what was read

**Status:** accepted; amends ADR-0101, ADR-0102, ADR-0106, ADR-0174, ADR-0196, ADR-0202 and ADR-0203 · **Task:** code review, policy and deploys · **Spec:** §1.6, §5.5, §5.7, §6 (`policies`), §7.1, §7.6, §7.7

**Context.** A project's policy could be written by any member, and what it said took the place of the
workspace's wherever two lists were compared as text. A rule for a channel was found by its name, which any
member may change. The secret scan read `git diff` and `git status`, which is not what git commits, and knew
a secret's name only when nothing stood in front of it. Members could deploy to production, which the
documentation said they could not, and a deploy's card was changed by whatever connection somebody brought.
The spec's admin override for a refusal did not exist, and nothing said so.

**Decision.**

- **Every question is asked of the workspace's document and then of the project's** (`evaluateLayers`), as
  ADR-0196 has it for models. The merge is only there to be read, and shows what both lists allow. What a
  project does not speak of is the workspace's to say. Both documents take `workspace.update`.
- **A project says where its fixtures are, and no more than that.** Its `ignorePaths` still add to the
  workspace's (ADR-0102), but a pattern that matches every file is refused, and does not count where one is
  stored. Its `allowRules` can only be ones the workspace leaves out too.
- **What nobody could be held to is refused when it is saved**, with the line named. A document from before
  this is not dropped for one such line: that would lift all its other rules. `notes` says what is wrong
  with it, and a regular expression that is not one is looked for as text.
- **A rule for a channel is held by the channel.** `policies.channels` (migration, additive) has the id for
  each name in the document. The text stays as it was typed, and is shown with the names of today: rewriting
  what an admin wrote because a member renamed a channel would be a change nobody made. A private channel's
  new name is shown to those in it. A rule that has only a name is given its channel before a rename. A
  channel has one rule: renamed to a name that has another, it keeps its own, and that one stays by its name.
- **The runner says what a commit would bring** (`git.change`, additive to §7.6): the tree git would commit,
  from a copy of the real index, against the one before. The comparison runs in an empty repository that
  borrows the objects, because `.gitattributes`, a diff driver and the repository's own config can each make
  git leave a file out, and none of them is there. `git.commit` takes the change back and makes only that
  one; when the files have moved on, the api reads again, three times at the most. `worktree.status` reads the
  same way for what an agent wrote, of a session, a race or an item, and `worktree.commit` makes only that (ADR-0202,
  ADR-0213).
- **A method of its own, not a field on `git.diff`**, for the reason ADR-0203 gives: an older runner would
  drop the field and answer without what it is there to show. So the Git panel does not commit on one, and says to
  update it.
- **The scan reads all of a change, or the commit is refused**: up to 32 MB of text in the Git panel, in parts,
  where ADR-0102 skipped large files and all but two hundred new ones. A file that is binary in itself is
  still not read.
- **A deploy is an admin's, for previews too, unless `deploys.preview` or `deploys.production` says
  `members`.** That is what docs/shipping.md has always said. It is in the policy and not in the role
  matrix because who ships is each workspace's to say. A refusal is a 451 with its rule, like the others.
- **A deploy's card holds its project and its connection**, and is refreshed through those, by somebody who
  can open its channel and use that connection. A card from before that goes by a connection of the whole
  workspace's. A card goes where its author could write a message.
- **An override is for one thing, once, with a reason**: a commit the scan stopped, for exactly the change
  that was refused, and a push to a protected branch. It needs `workspace.update` and is the event
  `policy.overridden` (additive to §7.7), which the audit log keeps. It is part of the request that does the
  thing, so there is no approval lying around that somebody else could use, or that has to run out.

**Rejected.** Rules by channel id in the document itself: nobody can read or write those. An approval that an
admin grants and a member then uses, from the inbox: it needs a table, an expiry and a hash of what was
refused, for what an admin can do in the same panel in one press. `git diff --text` for the scan: it prints
every image. Reading attributes from an empty tree with `--attr-source`: git has had it since 2.41, and
runners have older ones. Making `deploys.create` an action of the role matrix: a workspace could not change it.

**What is left.**

- The override is in the project's own directory. A change on a member's own machine is one an admin cannot
  open, and an agent's or a bot's commit has no override: a person commits what it left.
- A project's own git hooks run after the look, and one that rewrites files commits what it wrote.
- A key in a binary file, text in UTF-16 included, is not seen.
- `commands.deny` and `paths.*` are asked by the dry run only, as ADR-0101 says.
- A rule for a project is by its key, which cannot be changed.

**Spec deviations.** `git.change` and the `change` of `git.commit` are additive to §7.6; `policy.overridden` to §7.7; `policies.channels` to §6; `notes` and `override` to §7.1.

**Evidence.** `packages/policy/test/document.test.ts` and `secrets.test.ts`; `apps/runner/test/git.test.ts` and
`policy.test.ts`; `apps/api/test/policy.test.ts`, `git-panel.test.ts` and `deploys.test.ts`;
`apps/web/test/git-refresh.test.ts` and `repo-address.test.tsx`.

## ADR-0228: Who changed what is in the log whatever it was, and an answer has only the name of who gave it

**Status:** accepted; amends ADR-0052, ADR-0095, ADR-0174, ADR-0221 and ADR-0222 · **Task:** code review, audit and messages · **Spec:** §1.6, §5.2, §5.4, §5.7, §6 (`audit_log`, `inbox_items`), §7.1, §7.7, §9.1

**Context.** docs/audit.md said that nothing happens without being recorded. Keys, brains, budgets, MCP
servers, policies, api tokens, bots, the retention and backups were changed without an event, so the
question an audit log is opened for ("who raised that?") had no answer. In messages, two promises were kept
at one door and not at the others: how large one may be, and that an answer is Perch's to write down.

**Decision.**

- **Every route that changes something names its events, and a test holds the list.** `audit.test.ts` has each
  route of the OpenAPI document that is not a `GET`, with what it publishes, or why it is silent. A route that
  is not on it fails. The list is written by hand: what a route publishes cannot be read off its source
  without a type checker, and TypeScript 7 has no API for one. The changes that administer something are made
  over HTTP and their rows are looked at.
- **What belongs to no workspace is in the log without one.** `audit_log.workspace_id` may be null, for a
  setting of the instance, a backup, somebody's profile, and an api token that is good everywhere. Only the
  instance's own page shows these. No socket hears `instance.*` or `backup.*`, and there is no
  `audit.logged` for them, which is a workspace's event.
- **An event says as much as whoever hears it may know.** A workspace's topic gets ids, amounts and names of
  settings; not the name of a key, a hint of it, or the command of an MCP server, whose arguments can be
  a token. A private bot, an api token and a profile go to their owner's topic. `audit.logged` goes to those
  who may read the log (ADR-0220), and there is none for what only its owner was told of.
- **A policy's event has the settings that changed**, with the value where it is one (`secrets.scan=false`).
  The document is there for every member to read, but only as it is now.
- **Whoever changed the retention is not pruned.** It is the reason the rest is gone.
- **Refusals of the bot rails are violations of the bot that tried.** A handle in an answer is a tag as the
  `mention` tool is one, and `bots.toBots` and `bots.channels` are asked about both; only the tool was.
- **A connection that has to be connected again is in its owner's inbox**, a new kind, `connection`, until it
  works or is gone.
- **A message has 100,000 characters, all its blocks together.** Counted is what is text in it, arguments of a
  tool card included, and not the JSON, so that the same words are as long as `text` and as a block.
- **An answered question stays as it was.** An edit gets its own words for everything else. The answer was
  given to those words, so they stay with it; what an author can always do is take the block out.
- **A zero byte is refused at the boundary**, by what every route's schema has read, with the name of the
  field; it was a 500. What Perch writes itself is replaced (`storable`), since nobody is there to be told,
  and so is what a bot of its own keeps, notes in a thread or asks a permission for.
  Four things have a rule of their own: a message is said with the byte replaced, as it was before, since it
  is what somebody pasted or a bot's tool printed and one that waits in an outbox could never be sent; what
  somebody looks for has it taken out, a project's file may have it, an environment variable is refused by
  its own name.
- **An error's words come from `errorText`**, wherever a route or a service keeps or repeats them.

**Rejected.** A table of its own for what belongs to the instance: two logs to read for one question. Naming a
workspace of the admin's for it: it would be wrong, and show it to people it is not for. Cutting a message
that is too long: somebody would find out later. Letting an edit drop an answer from a block it keeps:
that is the same as asking again under an answer somebody remembers giving. Taking the event of a change from
the database's own log: it knows no actor.

**Not built.**

- An open settings page does not listen for these events. It shows somebody else's change when it is opened
  or comes back into view.
- Renaming a session, and which of somebody's devices ring, publish nothing. Signing in, a new password and
  passkeys are better-auth's and are in no audit log.
- The instance's page is the API's (`GET /api/admin/audit`); the app shows a workspace's.
- A connection's inbox line is not sent to the phone.

**Spec deviations.** Additive to §7.7: `virtual_key.created|revoked`, `model_profile.created|updated|deleted`,
`budget.set|removed`, `mcp_server.created|deleted`, `policy.updated`, `bot.created|updated|deleted`,
`runner.token_created|removed`, `api_token.created|revoked`, `user.updated`, `instance.settings_changed`,
`backup.created`. §6: `audit_log.workspace_id` is nullable, and `inbox_items.kind` has `connection`.

**Evidence.** `apps/api/test/audit.test.ts`, `connections-oauth.test.ts`, `chains.test.ts`, `bot-api.test.ts`,
`messages.test.ts`, `interactions.test.ts`, `work.test.ts`, `perch-mcp.test.ts`, `projects-api.test.ts` and
`logging.test.ts`; `packages/events/test/events.test.ts`.

## ADR-0229: The app may be larger, its first paint may not

**Status:** accepted; amends ADR-0072, ADR-0104 and ADR-0145 · **Task:** code review, budgets · **Spec:** §4, §8

**Context.** `bun run perf` holds the first paint to 180 KB (gzip) and all of the app's own JavaScript,
every screen added up, to 700 KB. Saving a file safely, keeping what somebody wrote in a chat until it has
arrived, and saying what is wrong where it is wrong brought the sum to 705.7 KB. No one of them is large,
and each is loaded with the screen it is on.

**Decision.** The sum may be 800 KB. The first paint stays at 180 KB (it is 179.4), and so do the other
limits. Whatever is not needed to draw the first screen goes in a chunk of its own.

**Why.** The sum grows with the number of screens, which is not what a limit should fight, and nobody
downloads all of it at once. It stays as a guard against a library that arrives by accident. The first
paint is what everybody waits for, on a phone too.

**Consequences.** `scripts/perf-budget.ts` and docs/ci.md say 800. A change that adds to the first paint
has to take something else out of it.

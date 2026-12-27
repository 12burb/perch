# Perch docs

How to install, run and use Perch, the open-source, self-hosted AI coding workspace: a web IDE, team chat and
AI coding agents on your own server.

| Page | What |
|---|---|
| [`spec/PERCH-SPEC.md`](spec/PERCH-SPEC.md) | The binding specification and operating manual |
| [`spec/PERCH-PLAN.md`](spec/PERCH-PLAN.md) | The extended build plan (v2.0) behind the spec |
| [`spec/KICKOFF.md`](spec/KICKOFF.md) | Kickoff prompts for agent sessions |
| [`dependencies.md`](dependencies.md) | Resolved and pinned package versions (task 0.3) |
| [`install.md`](install.md) | Installing Perch: the one-liners, what is checked before anything is written, package managers, `perch upgrade` |
| [`upgrading.md`](upgrading.md) | From 0.4 to 0.5: what to do on your own computer, in a container, on a team instance, and in Settings |
| [`docker.md`](docker.md) | Perch in one container: `docker run`, your models, your data, upgrades, who can get in |
| [`deploy.md`](deploy.md) | Team mode with docker compose: `perch init`, the images, the setup wizard |
| [`ci.md`](ci.md) | The pull-request pipeline, the release workflow, the perf budgets |
| [`backups.md`](backups.md) | Backups: what one is, the schedule, the vault key, restoring into an empty instance, and the drill CI runs |
| [`runners.md`](runners.md) | The runner control channel, hosted and local runners, the supervisor |
| [`desktop.md`](desktop.md) | The desktop app: laptop mode in a native window |
| [`projects.md`](projects.md) | Projects: empty, upload, clone with a token or the deploy key; project.json and devcontainer.json |
| [`editor.md`](editor.md) | Code mode's file tree and editor: CodeMirror 6, tabs, breadcrumbs, search, markdown and image preview |
| [`terminal.md`](terminal.md) | The terminal drawer: shells on the project's runner, tmux persistence, reattach after a reload, path links |
| [`sessions.md`](sessions.md) | Agent sessions: the Engine interface, the lifecycle, transcript persistence and replay, live updates |
| [`connections.md`](connections.md) | Connections: the lanes, the GitHub App wizard, the CIMD document, cloning and opening PRs on one |
| [`brains.md`](brains.md) | Brains: provider credentials, model profiles, the live catalog, Ollama auto-detect |
| [`mcp-gateway.md`](mcp-gateway.md) | The MCP gateway: a connection's tools for an agent, without the credential |
| [`previews.md`](previews.md) | Previews: the two URL shapes, HMR, who gets in, and share links |
| [`templates.md`](templates.md) | Starter stacks, a project made from one, the preview's Start button, and the demo workspace |
| [`hub.md`](hub.md) | The Hub: one index of the connectors, bots, skills and templates this build ships, and what Install does |
| [`security.md`](security.md) | What gets scanned and when, what a release says about itself, and the disclosure drill |
| [`reliability.md`](reliability.md) | The reliability bar: a hundred sessions at once, an upgrade with no data loss, a runner killed mid-turn |
| [`launch.md`](launch.md) | The launch bar: the stranger's two ways in, and ten minutes to the first agent pull request |
| [`accessibility.md`](accessibility.md) | The accessibility bar: axe on every screen, keyboard-only flows, focus and live regions |
| [`inspector.md`](inspector.md) | The inspector: the dev plugins and how to install them, the injected client, context chips, screenshots |
| [`chat.md`](chat.md) | Chat: channels, direct messages, who can see them, unread, Later and pins, files, push, search |
| [`bot-api.md`](bot-api.md) | The Bot API: a token, the Slack-shaped endpoints, socket mode, and `perch-bot-sdk` |
| [`git.md`](git.md) | The Git panel: what changed, a written message, branch, push, open a PR |
| [`inbox.md`](inbox.md) | The inbox: what needs you, where it comes from, and approving from a phone |
| [`audit.md`](audit.md) | The audit log: what is recorded, the filters, the CSV export, retention, and the test that every route is authorized |
| [`policy.md`](policy.md) | The policy: what may happen here, how two documents merge, and where each rule is asked |
| [`shipping.md`](shipping.md) | The Deploy button and the database panel: preview-URL cards in a thread, read-only SQL |
| [`repo-intelligence.md`](repo-intelligence.md) | The codebase index: `@codebase`, semantic search, optional embeddings, the AGENTS.md draft |
| [`project-env.md`](project-env.md) | A project's environment: write-only values, where they are injected, and why a transcript never repeats them |
| [`phase-0-report.md`](phase-0-report.md) | What Phase 0 delivered: commits, verification, spike outcomes, ADRs, deviations |
| [`telemetry.md`](telemetry.md) | Every field the opt-in ping sends |
| [`policies/providers.md`](policies/providers.md) | The credential matrix and the three lanes |
| [`rfcs/`](rfcs/) | RFCs for licensing, runner protocol, Bot API, policy schema, the pledge |
| [`../DECISIONS.md`](../DECISIONS.md) | Architecture decision records |
| [`../TASKS.md`](../TASKS.md) | The build queue |

These Markdown files **are** the site: `bun scripts/docs-site.ts --sync` turns every page here into
an [Astro Starlight](https://starlight.astro.build) site with search, and
`cd docs/site && bun run build` builds it (task 4.7). Nothing is written twice — edit the Markdown.

The build fails on a broken link, and a page that is not in the sidebar fails the tests, so every
page here is reachable from the site. CI builds it on every push; a release attaches
`docs-site-<version>.tar.gz`.

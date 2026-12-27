# A project's environment

Variables a project's work runs with: the database it talks to in development, the keys its dev
server needs, the flags it is built under (spec §5.7). They are encrypted at rest, put in front of
the processes that need them, and kept out of everything that gets written down.

## Write-only

A value goes in once and never comes back out. `GET .../env` answers with the keys, where each one
came from and when it was last set — never a value — and there is no route that returns one. Each
value is sealed by the vault under its own project and key, so a row lifted out of the database will
not open anywhere, and a ciphertext moved to another row will not open either.

```
GET /api/workspaces/{ws}/projects/{p}/env
    → { vars: [{ key, source, updated_at }] }
PUT /api/workspaces/{ws}/projects/{p}/env
    { vars: [{ key, value, source? }], remove?: ["OLD_KEY"] }
```

`source` says where a variable came from: typed here (`manual`), or imported from Vercel, Supabase
or a vault backend, which arrive with connections v2.

## Where it is injected

| Where | How |
|---|---|
| Sessions | `session.create` carries the project's environment; the model profile's own credential is layered on top, so a project variable cannot stand in for a provider key, and cannot [send it elsewhere](#names-a-project-cannot-set) either |
| Terminals | `pty.open` carries it, so anything started in a shell — a dev server, a migration, a test run — has it |
| Previews | the dev server runs in a terminal, so it has it already |

`PERCH_*` names are never taken from a project: they configure Perch's own processes and carry its
connect token, master key and session secret.

A value with a zero byte in it is refused with a `422` that names the variable, since no program can be
started with one. Encode binary data, as base64 for one.

## Names a project cannot set

Every member may set a project's variables, and everybody's sessions run with them, beside a key or
a sign-in that belongs to one person. So a variable that would decide where that goes, or what runs
before it is used, is refused with a `422` that names it and says why (ADR-0196):

| | For example |
|---|---|
| Where a model provider or its sign-in is | `OPENAI_BASE_URL`, `OLLAMA_HOST`, `DATABRICKS_HOST`, `AZURE_OPENAI_ENDPOINT`, `CODE_ASSIST_*`, `AWS_ENDPOINT_URL` |
| An agent CLI's own settings | `ANTHROPIC_*`, `CLAUDE_*`, `CODEX_*`, `GEMINI_*`, `OPENCODE_*`, `GOOSE_*`, … except `*_API_KEY` |
| How programs reach the network, whom they trust there, and what they write down of it | `HTTPS_PROXY`, `NODE_EXTRA_CA_CERTS`, `SSL_CERT_FILE`, `GIT_TRACE*` |
| What a program loads, runs or writes to as it starts | `NODE_OPTIONS`, `LD_*`, `PYTHONPATH`, `BASH_*`, `PS0` to `PS4`, `LESS*`, `VIMINIT`, `*_PAGER`, `GIT_SSH_COMMAND`, `NPM_CONFIG_*`, `XDG_*`, `PATH`, `HOME`, `TMPDIR` |

The whole list is `packages/policy/src/env.ts`, in any letter case. It was read off the agent CLIs
Perch starts, at the versions it pins, and the shells, pagers and editors a terminal has; a family of
names is refused whole where no project has another use for it. A provider's *key*
(`OPENAI_API_KEY`) is an ordinary variable: the project's own app may need one, and a session's
brain wins over it. So is a URL of the project's own (`APP_BASE_URL`, `AWS_ENDPOINT_URL_S3`), and so
is `OTEL_EXPORTER_OTLP_ENDPOINT`, though an agent CLI with telemetry on reports there too.

A dev server or a script that does need one sets it for itself, where the repository shows it:

```json
{ "run": { "test": "NODE_OPTIONS=--max-old-space-size=4096 bun test" } }
```

One you want in your own terminals (a pager's options, a prompt) goes in your shell's profile, which
is in your home and nobody else's.

A variable stored before this rule stays listed, and can be removed, but it no longer reaches a
session or a terminal. A dev server Perch starts for the preview still gets it: that is the
project's own code on the project's own command.

## Never into a transcript

A session runs with the real values, and the record of that session does not contain them. Every
event is read on its way to `session_events` and any value the project's environment holds is
replaced by `[redacted: NAME]` — in text, in a tool's arguments, in its output, however deep it sits.
So an agent that prints `$DATABASE_URL` says so in a way anybody can read without learning anything,
and the transcript that is replayed to a model later carries the name rather than the value.

An agent's reply arrives a few characters at a time, so a value is usually spread over several
events. The end of a reply that could still turn out to be one is held back until the next piece
settles it; everything before it goes out at once. When something other than text follows, or the
round ends, what was held is written down first (ADR-0196).

The same goes for the rest of what a session was handed: the key behind its brain and the token it
reaches Perch's own MCP gateway with. The reason a round failed is cleaned too, because it is also
shown on a card, in a notification and over the Bot API.

Values shorter than six characters are left alone: redacting every `on` in a transcript would help
nobody.

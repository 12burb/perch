# Policy

What may happen here, written down once. A workspace has a policy; a project may have its own, which
narrows the workspace's and never widens it (spec §5.7).

```yaml
version: 1
git:
  protectedBranches: [main, "release/*"]
  allowForcePush: false          # the default: a force push is refused
commands:
  deny:
    - "git push --force"         # a substring
    - "/npm\\s+publish/"          # or a regular expression in slashes
paths:
  allow: ["src/**", "docs/**"]   # absent means anywhere the runner allows
  deny: [".env", "secrets/**"]   # always wins
models:
  allow: ["ollama/*"]            # over provider/model_id, and over profile names
  channels:
    general: { allow: ["ollama/*"] }   # this channel: local models only
  projects:
    api: { deny: ["openai/*"] }
budgets:
  dailyUsd: 20                   # ceilings nothing here may exceed
  perRunUsd: 2
  perThreadUsd: 5
bots:
  toBots: true                   # whether bots may tag each other at all
  maxHops: 6
  channels: [newsroom]           # where they may
```

Anything the document does not mention is allowed: an empty policy refuses nothing, and a document
that will not parse is treated as empty rather than as a locked door.

## Where it is enforced

| Rule | Where it is asked |
|---|---|
| `models.*` | before a bot's turn — the brain it is about to use, in the channel it was asked in; when a coding session is opened or forked, and before every turn in one — its model, on its project, and in the channel it answers in when it has one; before a project's files go to an embedding model |
| `budgets.*` | the bot's own budget, capped to the lower of the two |
| `bots.*` | a bot tagging another: whether it may here, and how far a chain may go |
| `git.protectedBranches` | `POST .../git/push`, before the runner is asked |
| `commands.deny`, `paths.*` | the dry run, and the runner's own floor underneath it |

A runner enforces a floor of its own whatever the document says — destructive commands, package
publishes, force pushes, git internals, exec confined to the projects root — so a policy can tighten
what an agent may do and never loosen it (ADR-0070).

A refusal is a `451` with the rule in its details, and a `policy.violation` on the bus, which is what
puts it in the audit log. A bot refused in a channel says so in the channel, in the thread it was
asked in, rather than answering.

## Which model a session is asked about

A session is held to the workspace's lists, its project's (by the project's key) and, when it was
opened from a chat or reports in one, its channel's — **all at once**. What any of them denies is
denied, and a channel and a project that each have an `allow` list both have to have it. A channel or
project with an `allow` list of its own has it in place of the workspace's; the workspace's `deny`
holds everywhere.

It does not matter what opened it: the pane, the board, a race, a run for the night, an agent bot,
the editor's ⌘K, a commit message, the MCP server. The rule is asked again on every turn, so one
written this afternoon stops a session opened this morning. A refused turn leaves the session as it
was and the text in the composer.

Two things to know when writing one:

- A session on the engine's own choice — no brain, whatever the CLI is signed in to — is asked about
  as **`engine/default`**. Perch does not know which model that is, so an `allow` list that does not
  name it refuses it, and a `deny` list for a provider does not catch it. To keep a project on local
  models, use `allow`. The refusal says so, with both ways out: a brain with a key, or an admin who
  adds `engine/default` to the list.
- An ACP agent or a CLI has a sign-in of its own, and what takes it off that is the brain's **key**.
  Without one — no brain, a brain on *The engine's own login*, an Ollama or other endpoint that takes
  no key — Perch cannot see whose account the model runs on, and the session is asked about as
  `engine/default` besides the name. The brain's own name on the list does not stand for that. To hold
  a project to a model that needs no key, use OpenCode or Hermes.
- The policy is asked about the model a session was *given*, and the session runs on that one or is
  refused ([how each engine is told](sessions.md#which-model-a-session-runs-on-task-115)). What an
  agent does beside its answers, such as a title or a summary, may still be on a smaller model of the
  same provider: that is the agent's own setting.

An embedding model reads all of a project's source, so it is held to the project's rule too: an index
that may not use it is built without vectors and says so
([repo intelligence](repo-intelligence.md#embeddings-are-optional)).

## Secret scanning

Every commit is read before it is made (spec §5.7). The diff of what is about to be committed —
including files git has not seen before, because those are the ones an agent has just written — goes
through a scanner that knows the shapes providers stamp on their own tokens (AWS, GitHub, OpenAI,
Anthropic, Google, Slack, Stripe, npm, Hugging Face, xAI), private key headers, passwords in
connection strings, and a name that says secret beside a long value.

A finding stops the commit with a `451` and a card in the Git panel saying what it is, which file it
is in and which line — with the value masked, because a card that repeats a key has leaked it again.
Nothing is committed, so taking the key out and committing again is all it takes.

Lines being *removed* are not findings, and neither are placeholders (`your-api-key`, `xxxx`,
`<token>`) or files where a key-shaped string is the point (`.env.example`, `**/fixtures/**`,
snapshots). A repository with more of those says so:

```yaml
secrets:
  scan: true                       # the default; only the workspace may turn it off
  ignorePaths: ["docs/samples/**"] # added to the built-in list; a project may add its own
  allowRules: ["generic.assignment"]
```

## Reading and writing it

```
GET  /api/workspaces/{ws}/policy                     → { yaml, rules, effective }
PUT  /api/workspaces/{ws}/policy                     { yaml }         (admin)
GET  /api/workspaces/{ws}/projects/{p}/policy        → { yaml, rules, effective }
PUT  /api/workspaces/{ws}/projects/{p}/policy        { yaml }
POST /api/workspaces/{ws}/policy/evaluate            { request, project_id? } → { allow, rule, reason }
```

`effective` is the workspace's rules with the project's narrowing already applied. Each document is
a row in `policies` (spec §6) carrying both the YAML and what it parsed to, with `version` counting
up and `updated_by` saying who changed it.

The dry run is the same evaluator every enforcement point asks, so what it says is what would
happen. Settings → Policy has it beside the document: pick what somebody might do, type it, and see
which rule decides.

## How two documents merge

The workspace's document is the base; the project's narrows it.

- Lists join: both layers' protected branches are protected, both layers' denied commands are denied.
- This is the one place that limits models. The workspace's own settings (`PATCH /api/workspaces/{ws}`,
  each changed for itself) hold none.
- Allow-lists shrink: a project can allow fewer models, never more. A model is asked of the
  workspace's document first and of the project's own after it, so nothing a project writes lets in
  what the workspace keeps out (ADR-0196).
- Ceilings take the lower number.
- `bots.toBots` stays off once either layer turns it off; `git.allowForcePush` cannot be turned on by
  a project the workspace did not turn it on for.

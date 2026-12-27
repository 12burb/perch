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
deploys:
  preview: members               # who may deploy: admins, unless it says members
  production: admins
```

Anything the document does not mention is allowed, with two exceptions: a force push, and
[a deploy by somebody who is not an admin](./shipping.md#who-may-do-what). A stored document that will
not parse is treated as empty rather than as a locked door.

In a pattern `*` stops at a slash and `**` does not; `**/` is any folders or none, so `**/test.ts` is
`test.ts` and `src/a/test.ts`, and not `latest.ts`.

A document with something in it that nobody could be held to is not saved: a wrong key, a regular
expression that is not one, or, for a project, a rule that would loosen its workspace's secret scan. The
answer is a `422` that names the line.

## Where it is enforced

| Rule | Where it is asked |
|---|---|
| `models.*` | before a bot's turn — the brain it is about to use, in the channel it was asked in; when a coding session is opened or forked, and before every turn in one — its model, on its project, and in the channel it answers in when it has one; before a project's files go to an embedding model, and what a bot is to remember, in the channel it was said in |
| `budgets.*` | the bot's own budget, capped to the lower of the two |
| `bots.*` | a bot tagging another: whether it may here, and how far a chain may go |
| `git.protectedBranches` | `POST .../git/push`, before the runner is asked |
| `secrets.*` | before every commit Perch makes: the Git panel's, an agent's work, a race's, a bot's |
| `deploys.*` | the Deploy button and its route |
| `commands.deny`, `paths.*` | the dry run, and the runner's own floor underneath it |

A runner enforces a floor of its own whatever the document says — destructive commands, package
publishes, force pushes, git internals, exec confined to the projects root — so a policy can tighten
what an agent may do and never loosen it (ADR-0070).

A refusal is a `451` with the rule in its details, and a `policy.violation` on the bus, which is what
puts it in the audit log. A bot refused in a channel says so in the channel, in the thread it was
asked in, rather than answering. When it is a bot that may not tag another one, by its tools or by a handle
in what it says, the one it named says why in the thread, and the violation is the first bot's. A person's
reaction to what a bot said, or a keyword in it, tags nobody and goes by the hops of the thread alone.

Saving a policy is in the audit log as well, as `policy.updated` with the settings that changed.

## Letting one thing past

A rule is sometimes wrong about one commit, and a release sometimes cannot wait for the document to be
changed. An **admin** can let one thing past from the card that refused it, in the Git panel: *Commit it
anyway* for what the secret scan stopped, *Push it anyway* for a protected branch. It takes a reason,
and is a `policy.overridden` in the [audit log](./audit.md) with the rule, the reason and who it was. It
is for that one time:

- a commit is let past for exactly the change that was refused. With another edit in it, it is read and
  refused like any other;
- a push is let past for that push, of the branch that was refused. Preflight is not the policy's, and still runs.

A member sees that an admin can do this, there, with their change. A refused model, budget, command or
path has no such button: an admin changes the document. An agent's or a bot's commit is not let past
either; a person commits what it left.

Over the API it is `override: { reason, change }` on `POST .../git/commit`, with the `change` the refusal
gave in its details, and `override: { reason }` on `POST .../git/push`.

## Rules for a channel

A rule under `models.channels` or in `bots.channels` is written with the channel's name and is held by
the channel itself: renaming it keeps the rule, and the document shows the name it has now. A channel
that later takes the old name has no rule. A rule for a name no channel has yet is shown as such, and
is the channel's once there is one. The new name of a private channel is only shown to those in it. A channel
that is given a name the document has another rule for keeps the rule it had, and a note says so.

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

Every commit is read before it is made (spec §5.7). What the commit would add goes through a scanner
that knows the shapes providers stamp on their own tokens (AWS, GitHub, OpenAI, Anthropic, Google,
Slack, Stripe, npm, Hugging Face, xAI), private key headers, passwords in connection strings, and a name
that says secret beside a long value: `SESSION_SECRET=…`, `"clientSecret": "…"`, `DB_PASSWORD: …`, in
quotes or not.

What is read is what git would commit, so it makes no difference whether a file is new, was staged
earlier or past `.gitignore`, has accents in its name, or is marked `-diff` in `.gitattributes`. The
commit is of exactly that: when a file changes in between, it is read again. Only a file that is binary
in itself is not read. A change with more than 32 MB of text is refused, and more than 4 MB of what an
agent left in its worktree; that is what somebody installed or built, and `.gitignore` is the place for it.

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
  allowRules: ["generic.assignment"] # rules to leave out; a project may leave out no others
```

A project's `ignorePaths` has to be somewhere: a pattern that matches every file is refused.

## Reading and writing it

```
GET  /api/workspaces/{ws}/policy                     → { yaml, rules, effective, notes }
PUT  /api/workspaces/{ws}/policy                     { yaml }         (admin)
GET  /api/workspaces/{ws}/projects/{p}/policy        → { yaml, rules, effective, notes }
PUT  /api/workspaces/{ws}/projects/{p}/policy        { yaml }         (admin)
POST /api/workspaces/{ws}/policy/evaluate            { request, project_id? } → { allow, rule, reason }
```

`effective` is the workspace's rules with the project's narrowing already applied, for reading; `notes`
says what in the document holds for nobody, such as a channel there is none of. Each document is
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
- Allow-lists shrink: a project can allow fewer models and paths, never more. Every question is asked of
  the workspace's document first and of the project's own after it, so nothing a project writes lets in
  what the workspace keeps out, and two lists with nothing in common allow nothing (ADR-0227).
- Ceilings take the lower number.
- `bots.toBots` stays off once either layer turns it off; `git.allowForcePush` cannot be turned on by
  a project the workspace did not turn it on for, and neither can deploying by members.

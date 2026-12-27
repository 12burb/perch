# Git: commit, branch, push, open a PR

The Git panel is the drawer's second tab, beside the terminal (**⌘J**, then Git). It is deliberately
small: what changed, what to include, a message, and the two buttons that get it somewhere else
(spec §4, §5.1; task 1.20).

## What changed

Every file git reports as changed, with what kind of change it is. Tick the ones this commit is
about; in a panel where nothing was ever ticked the commit takes everything. That is the whole of
"staging" here — Perch does not keep an index of its own, it passes the paths to `git commit`, so what
you see is what lands. What somebody else staged in the meantime, an agent or a person at the
terminal, stays staged and out of your commit. Everything the commit takes is read for secrets first,
and nothing is committed when something is found; an admin can let that one change past, with a reason
([policy](./policy.md#letting-one-thing-past)). While a merge is under way
git commits only the whole of it, and the panel says so.

Once you have chosen, only you make it everything again. **Select none**, unticking the last file, or
an agent that puts the one you ticked back as it was leaves nothing selected: Commit and **Write it for
me** wait, with a line that says why, until you tick something or press **Select all**.

## The message

Write it, or press **Write it for me** and the project's agent writes it from the diff: a
conventional-commit subject and, when the change needs one, a short body. It runs on the same quiet
lane as ⌘K — no session pane, no permission prompts, no transcript to read later — and it costs
whatever the project's brain costs for a few hundred tokens.

The draft lands in the box, where it is yours to edit. Nothing is committed until you say so.

## Branching

The picker switches branches; the box beside it makes one. Both run in the project's own checkout on
its runner, so a session working there sees the same branch you do. Switching reloads the file tree
and every open editor tab from the branch now checked out. An unsaved edit in a tab would go with the
old branch's text, so the panel asks first and names the files.

## Push, and Open PR

Both go through a **connection** (Workspace settings → Connections), and both borrow its credential for
exactly one call: Perch mints a token, hands it to git or to the provider, and forgets it
(AGENTS.md §1.6, [connections](./connections.md)). Push sends the current branch; Open PR pushes and
then asks the provider to open the pull request, answering with its number and URL. A branch that has
an open one already gets the push, and that one is the answer. When the provider refuses, its reason
is what you are shown.

The token goes only to the host the connection is for
([where its token goes](./connections.md#where-its-token-goes-with-git)): a push or a pull request
for a repository somewhere else is refused with both hosts named, whatever the project's
`repo_url` says.

A project known by an **ssh address**, as after a clone with the workspace's
[deploy key](./projects.md), is pushed on that key when its `origin` is the ssh one: a connection's token
does not go over ssh. The key then needs write access in the repository's settings, and the answer says so
when it has none. Open PR pushes the same way and opens the pull request with the connection. The key
is never given to [a machine a member connected](./connections.md#where-its-token-goes-with-git).

Without a connection, Push still works on the deploy key and for a remote that needs no credential of
Perch's, and Open PR is disabled with a line saying why.

### The repository's address

The panel shows where the project says its repository is, and **Change address** changes it, for
everybody who may work in the project (`PATCH /api/workspaces/{ws}/projects/{p}` with `repo_url`). Pull
requests and deploys go by this address, and a connection has to be for the host in it. It can be an
https address with no user name or token in it, or an ssh one; with a connection, prefer the https one.

It does not change where a push goes. That is the checkout's own remote, which `git remote set-url
origin …` changes in the terminal.

## All four at once (task 3.7)

An agent bot has nobody to press four buttons for it, so when its session finishes the same steps
run in one go: the secret scan, the commit, the push, and the pull request. They run in the session's own
directory and on its own branch ([agent bots](./bots.md#agent-bots)); the project's directory is not
committed and not switched. The gates are the same gates — a change with something that looks like a
credential in it, or one too large to be read for one (4 MB of text), is not committed, and a push is
checked against the workspace's policy — and each step that cannot
happen stops there and says so on the card rather than being skipped quietly. A bot that names no
`connection`, or only its provider, uses one that is for the repository's host and whose token the
project's machine [may hold](connections.md#where-its-token-goes-with-git); without one the work is
committed on its branch, and the card says why it was not pushed. A project that goes on the deploy key is
pushed without one, and only the pull request is left to open.

## The Pull Requests page (task 3.20)

The drawer's **Pull requests** tab is the connection's, not Perch's: it reads them live, because
Perch keeps no copy of a pull request and a copy would be a second answer that goes stale the moment
somebody comments in the provider's own UI. Pick a connection and it lists what is open, or says why it
could not; open one and you get the three things a reviewer's decision is actually made of.

```
GET  /api/workspaces/{ws}/projects/{p}/pull-requests?connection_id=…
GET  /api/workspaces/{ws}/projects/{p}/pull-requests/{number}?connection_id=…
POST /api/workspaces/{ws}/projects/{p}/pull-requests/{number}/reviews  {verdict, body?}
POST /api/workspaces/{ws}/projects/{p}/pull-requests/{number}/address  {engine?}
```

| | |
|---|---|
| **Inline comments** | each with the file and the line it was left on, which is the whole difference between a review and a chat |
| **Reviews** | who has approved and who has asked for changes, with what they said |
| **Checks** | on the head commit, because a pull request whose head moved has different checks from the one you were reading; what failed comes first |

Perch reads every page of them, up to a thousand of each. Past that `truncated` is true and the panel says
that the pull request's own page has the rest. When the provider does not say what the checks made of it
`checks_unread` is true, which is not that there are none.

**Approve**, **Request changes** and **Comment** go straight back to the provider on the
connection's own delegated token. What you write goes with the pull request you wrote it about: open
another one and its box is empty, come back and yours is still there. Asking for changes without saying why is a `422`: a request for
changes that does not say what to change is not a request.

### Ask the agent to address it

**Ask the agent to address it** starts a session on the pull request's own branch, in a worktree of
its own, opens it in the panel, and says so under the button; the first turn is the review — every comment with its file and line, plus what the
reviewers said, in the order they said it. Of a review of more than 100 KB it is the newest part, and it says so.
It ends:

> Change the code to answer them. Do not reply in the pull request; the push is the answer, and Perch
> makes it when you are done.

That is the whole shape of it. Perch does not post a reply comment on the agent's behalf, because a
reply that is not a change is noise in somebody's inbox. The push is what answers a review.

When the agent is done, what it changed is committed under your name and pushed to the pull request's
branch, on the connection you picked. The gates are those of any other push: the secret scan, the
workspace's policy, and the project's [preflight](inspector.md#preflight-before-push-task-321). Under the
button and in the session's transcript it says that it went, or why it did not. When it did not, the work
is still in the session's directory, and one more turn in the session tries again.

Once it is pushed the directory is given back, so that you can check the branch out yourself. While you
have it checked out in the project the agent cannot have it, and asking is a `409` that says so; so is
asking while an agent is at work on the branch. An agent you stop has not answered: nothing is committed or
pushed, and what it wrote stays in the directory for whoever asks next.

The session is **unattended** (ADR-0133): nobody is sitting in front of it, so it settles when the answer
is pushed rather than holding a runner open. When the api restarts while the agent is at work the session
is an error like any other: one more turn in it goes on, and the push follows when that one is done.

A pull request whose branch this checkout has never seen is refused with a `422` naming the branch.
The alternative would be a session working on an empty branch cut from `main`, which looks like it
is working and is not. So is one that comes from a fork: a branch here that has the same name is not the
one the reviewers read, and Perch cannot push to the fork's.

## The API

Everything the panel does is a route, so a script can do it too:

| | |
|---|---|
| `GET .../git/status` | branch, tracking, ahead/behind, and the changed files |
| `GET .../git/diff?ref=&to=` | the working tree, or one ref against another |
| `POST .../git/commit` | `{message, paths?, override?}` — the commit, as you |
| `POST .../git/message` | `{paths?}` — a drafted message |
| `GET/POST .../git/branches` | list, switch, create |
| `POST .../git/push` | `{branch?, connection_id?, override?}`; for the default branch the answer has [`bots`](bots.md#a-bot-that-lives-in-a-repository) |
| `POST .../pull-request` | `{connection_id, title, body?, head?, base?}` |

Both of the last two answer `422` for a repository on another host than the connection's, `409` when
the runner is too old to be told which host that is (`details.reason` is `runner_outdated`) or cannot be
reached, and `451` for a branch the policy protects. A commit answers `409` for a runner from before it
could say what a commit would bring: update it, and commit again.

## Not here yet

The Pull Requests page with inline comments and "ask the agent to address review" is Phase 3;
per-turn diffs and checkpoints already live in the session pane ([sessions](./sessions.md)).

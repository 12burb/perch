# Work: a board the agents move

Every tracker has a Done column somebody drags a card into. This one has a **Running** column and
a **Needs you** column, and nobody drags anything into either: a session is running, or it stopped
to ask (spec §4 "Work (Plane)", §6, §7.1; task 3.13).

## The shape of an item

A work item belongs to a project and carries an identifier of `KEY-123` — the project's key and a
number counted per project, never reused (spec §7.8). Beyond the obvious fields it holds the links
that make it the one place to look: the thread it came out of, the session doing it, the pull
request that finished it.

| State | Means |
|---|---|
| **Backlog** | Somewhere to put it |
| **Queued** | Next |
| **Running** | A session is on it *right now* |
| **Needs you** | That session stopped to ask something |
| **In review** | The session finished; a person has not looked yet |
| **Done** | A person said so |
| **Cancelled** | Not happening |

## Where they come from

- **Typed in**, on the board in Work mode.
- **From a message.** Pass `thread_root_id` and the item remembers the conversation that started
  it, so the work and the talking stay one thing.
- **From an agent**, over `/mcp/perch` (`work.create`, `work.update`; see
  [the MCP gateway](./mcp-gateway.md)) or the Bot API's `POST /api/bot/work.create` with a
  `work:write` token (see [the Bot API](./bot-api.md)). Either way the item's source is `bot`.

```
POST /api/workspaces/{ws}/projects/{p}/work-items  {title, type?, priority?, thread_root_id?}
GET  /api/workspaces/{ws}/projects/{p}/work-items?state&assignee&limit
GET|PATCH /api/work-items/{id}
POST /api/work-items/{id}/start-session  {engine?, prompt?}
```

## Handing one to an agent

**Hand to an agent** on a card opens a coding session on the item's project, titled `KEY-123` and
its title, and sends the item's own words as the first turn unless you say otherwise. From then on
the item follows the session:

| The session | The item |
|---|---|
| running | **Running** |
| asks a permission | **Needs you** |
| the answer arrives | **Running** |
| errors | **Needs you**; the session's owner can send it another turn, or the item can be handed to an agent again |
| ends | **In review**, and the session link is cleared |

A session opened from a work item **settles when it is done** — it lets go of its runner rather
than holding one open for a conversation nobody is having, which is what moves the card. That is
different from a session you opened yourself, which waits for your next turn (ADR-0129).

An item that a person has already marked **Done** or **Cancelled** is never dragged back by
anything on the bus. A person's word is the last one. Such an item still lets go of a session that has
ended, so once somebody moves it back it can be handed to an agent again.

An item has **one agent at a time**. A second start while the first is still being set up — a double
click, or the board and a bot at once — is answered `409` rather than opening a second session in
the same worktree: the item only takes a session while it points at none, in one conditional update
(ADR-0177). A session that failed does not hold the item: hand it over again, to another engine if that
was the trouble, and the failed one is ended.

A session that was mid-round when the api restarted cannot finish: its round lived in the process
that stopped. The api that boots next marks it **error** with "interrupted by a restart", says so in
its transcript and on the bus, and the item follows it to **Needs you**. Send it a turn to carry on, or
hand the item over again. A session the board had opened and not yet sent its first turn is treated the
same.

## A directory of its own

Each item's session works in its **own git worktree**, on a branch named `perch/key-123`, made
from the project's default branch and sitting beside the project checkout at
`<project>.worktrees/perch-key-123` (spec §6 `coding_sessions.worktree`, §7.6 `worktree.*`; task
3.14).

This is the difference between two agents on one repository and two agents in one checkout. Three
items can run at once and none of them sees another's half-finished edits, because each is looking
at a different directory — the isolation is git's, not Perch's. And the branch each one is on is
already the branch a pull request wants.

**What the agent wrote is committed for it** (ADR-0202). An agent edits files and stops, and whether it
commits is up to it. So when a round ends, however it ended, whatever is uncommitted in the item's
worktree is committed to the branch, under the name of whoever handed the item over and with the item's
title as the message. It goes through the same check for secrets as every other commit Perch makes, and
through the project's own git hooks.

When it cannot be committed (something looks like a credential, a hook says no, the runner is away), it
stays where it is and the item says so: the card and the panel give the reason and the directory, which
a terminal reaches from the project's own (`cd ../<project>.worktrees/perch-key-123`), and the API has it
as `uncommitted: {branch, path, reason, detail}`. Put it right there, or hand the item to an agent again.
Two reasons need more than a commit. **More than 4 MB** of changes is usually something that was installed
or built: name it in `.gitignore`. And **a git repository inside the worktree** (some generators make one)
would be committed as a pointer and not as files: delete its `.git` if the files are the project's, or push
it somewhere if it is a project of its own.

Closing an item gives the directory back. The **branch stays**: a checkout is a place to work, not
the work, and a branch with commits on it is still there when somebody wants it. What is in the
directory and on no branch is committed first, as above, and a directory whose work cannot be committed
**is kept**, with the item still saying where. Once that is put right, move the item out of **Done** and
back, and the directory goes. An agent still at work is **stopped first** — its round is cancelled — and
the directory goes once that round has ended, never from under it (ADR-0177); nor from under the
project's checks while the branch is landing, nor from somebody the item was handed to meanwhile. An
agent that is stopped while the project's tests run is not sent back to fix them. Files that
`.gitignore` names are nobody's work and go with the directory.

A project that is not yet a repository — an empty one with no commit to branch from — has no worktree to
give, and the session works in the project directory instead rather than refusing to start. Nothing is
committed for an agent there, because other people's changes are in that directory too. Closing the item
stops the agent all the same.

## Landing what the agents wrote

Three agents finishing three branches at once is only half an answer — three branches written
against yesterday's `main` do not all apply to it. So they land through a **merge queue**, one at a
time, in the order they joined (spec §5.7; task 3.15).

```
POST   /api/workspaces/{ws}/projects/{p}/merge-queue  {branch} | {work_item_id}
GET    /api/workspaces/{ws}/projects/{p}/merge-queue
DELETE /api/workspaces/{ws}/projects/{p}/merge-queue/{entry}
```

A work item has to be the project's own, and a branch has one place in the queue however often it is
queued. `DELETE` takes a branch out while it waits; one that is landing answers `409`.

For each branch, in turn, run as **the person who queued it** — their runner access and their
shell, not whoever's branch happened to start the queue moving:

1. **The branch has to exist.** The queue lands branches and never makes them: a name that is not a
   branch in the project (a typo, say) fails as `no such branch` instead of being made from the base
   and "landing" nothing.
2. **It has to be finished, and still wanted.** Only what is committed lands, so a branch whose checkout
   has uncommitted work fails and names the files, before the checks could pass on them. (If your checks
   leave files behind, put those in `.gitignore`.) A branch whose agent is in the middle of a round fails
   too; one whose agent has given up on the tests and waits for you does not. One whose item was
   **cancelled** is taken out, and that is asked again once the checks have run.
3. **The project's checks**, run in the branch's own worktree — the first of `check`, `test`, `ci`
   or `verify` in `.perch/project.json`'s `run` map. A project that names none has no checks, and
   its branches land on git alone. A project that names one holds every branch to it: a branch the
   checks have nowhere to run for — checked out in the project directory, or one git will not give
   a worktree — **fails** rather than landing unchecked. A worktree made only for the checks is
   removed again, so you can check your own branch out afterwards.
4. **Rebase onto the base**, so what landed before it is underneath it, in a directory made for that and
   removed again.
5. **Fast-forward the base onto it.** Both of those happen as one operation on the runner: two of
   them racing is what a queue exists to prevent. A branch with no commit that the base does not have
   already fails with **nothing to land**.

**The project directory is not switched.** Whoever has a branch open there stays on it, with whatever they
have not committed. When it is on the base, it is moved forward the way `git merge --ff-only` does it:
your uncommitted edits stay as they are, and if they are in files the branch changes, git refuses, the
base does not move and the entry says which files are in the way.

A branch that will not rebase, or whose checks go red, **does not stop the queue**. It is marked
with git's own words or the tail of the command's output, its item goes to **Needs you**, and its
agent is asked to fix it. The next branch lands meanwhile. A queue
that stops at the first red branch is one that a single agent can hold hostage.

An item's session is over by then, so asking means **a new session** on the same item, branch and engine,
which is told what broke and what the item is; the item goes to **Running** with it. A session that is
still open is sent a turn instead. The card says when an agent was asked. It is not asked about a failure
that is not its to fix — uncommitted work, no such branch, nowhere to run the checks, the runner — nor
about a branch that belongs to no item and whose session is over. Nor is it when somebody other than the
session's owner queued the branch: the agent acts as its owner, so asking it is the owner's to do
(ADR-0196).

The queue **survives a restart**. The api looks at every project's queue a minute after it boots
and every minute after, so what was waiting lands without anybody queueing something else first; a
landing the previous process had claimed is failed ("interrupted … queue the branch again") at
once rather than after its lease (ADR-0165, ADR-0177).

The thread gets one **queue card** per branch, rewritten in place as it moves. A branch that lands
takes its item to **In review** — not to Done, for the same reason a finished session does not.

The queue lands on the runner's checkout and does not push: getting that to a remote is what Open
PR is for. And a branch whose agent has fixed it goes back in the queue when somebody puts it
there; doing that automatically is the testing loop.

## Racing two engines at the same thing

Sometimes the honest answer to "which engine should do this" is to ask both (spec §5.7; task
3.16). A race asks every entrant the same words, each in its own worktree, and comes back with a
comparison rather than an answer.

```
POST /api/workspaces/{ws}/projects/{p}/races  {prompt, runners:[{engine,agent?}], work_item_id?}  (an item of this project)
GET  /api/workspaces/{ws}/projects/{p}/races
GET  /api/races/{id}
POST /api/races/{id}/pick/{entrant}
POST /api/races/{id}/cancel
```

Two engines at least — one is a session, not a race — and eight at most, because past that nobody
is comparing. Each entrant is an ordinary coding session on a branch of its own, so a race costs
nothing new to cancel, to watch, or to read the transcript of.

An engine stops when the work is done, and most of them commit nothing. So when an entrant's session ends,
Perch first **commits what it left** on the entrant's branch, by that engine, after the secret scan every
commit gets. Then it measures: the diff against the branch it came off, what the session cost, and what
the project's checks made of it — the same checks the merge queue would have held it to. What is compared is
what would land. An entrant whose session failed, or whose work looks like it has a credential in it, has
**failed**, and the card says why.

| Decided by | When |
|---|---|
| **A person** | Somebody presses **Pick** on an entrant that has finished; one still working, or one that failed, is refused with a `409` |
| **The checks** | Every entrant is done, and the project has checks |

The checks pick the cheapest entrant that passes them, and the smallest diff breaks a tie: a race
is won by the answer that works, and among those by the one that asked for the least. An entrant that
changed nothing passes the checks too, and never wins by them. A project
with no checks waits for a person — without them there is nothing to prefer one diff over another,
and guessing would be worse than asking.

Then one diff is applied and the rest are discarded. The winner's branch goes into the merge queue
like any other branch, so it meets the same checks and the same one-at-a-time landing; when the queue
does not take it, the race stays open and nobody has lost anything. Every other
entrant gives its directory back and **keeps its branch**: what the engine that lost was thinking
is still there to look at. An entrant still mid-round when somebody picks is stopped first, and its
directory goes once its round has ended and what it had written is on its branch. A directory whose work
could not be committed is left where it is.

A race can also end with nobody winning: **Call off** on the card stops whoever is still working, and a race
whose entrants all failed is over by itself. The directories go and the branches stay, as above. A race
that was going on when the api restarted is seen through afterwards: entrants that had ended are committed and
measured, and a decision that was cut short is carried out.

The thread gets one **race card**, rewritten in place — a row per engine with its diff, its cost
and its checks, why it failed if it did, and a Pick on each that has finished while the race is open.

## The board

Work mode shows one column per state, urgent first and then oldest first, with a card per item.
Moving a card by hand is a select on the card rather than a drag, because a drag is a mouse and
the board has to work on a phone. Columns scroll on their own and the board asks for at most 200
items: past that, the answer is a filter rather than more cards.

The board is live. It subscribes to the workspace topic and refetches on any `work_item.*` event,
so a card moves under you while an agent works. Everything that moves an item says so with one: a person,
its session, the merge queue, a race, and a cycle or a module being closed or removed.

## What a bot hears

A bot installed in the workspace, listening on a token with `work:write`, gets `work_item.updated`
over the Bot API — what moved, not the whole item:

```json
{
  "type": "work_item.updated",
  "payload": {
    "work_item_id": "…",
    "identifier": "NEST-12",
    "title": "Fix the login redirect",
    "state": "in_review",
    "changes": ["state"],
    "assignee_type": "bot",
    "assignee_id": "…"
  }
}
```

A bot that cares reads the item; a bot that does not should not be handed it.

## Roles

| Action | owner | admin | member |
|---|---|---|---|
| See a board | ✅ | ✅ | ✅ |
| Add, move, assign, close | ✅ | ✅ | ✅ |
| Hand an item to an agent | ✅ | ✅ | ✅ |

A board is what a team does together, so every member writes to it. Somebody who is not in the
workspace gets a `404` rather than a `403`: they do not learn the item is there either.

## The other four layouts

The board is one of five ways to look at the same rows (spec §4), and which one you are in is in
the URL, so a link carries it:

| Layout | What it is for |
|---|---|
| **Board** | one column per state; where the agents are |
| **List** | one line per item, top to bottom, windowed so a long backlog stays fast |
| **Calendar** | a month of due dates; items with no date are not in it |
| **Timeline** | a bar per item from when it was made to when it is due |
| **Spreadsheet** | the rows with their properties beside them, columns chosen by the view |

## Cycles

A cycle is a stretch of time with work in it. Make one in the sidebar, put items in it from an
item's panel, and the cycle's **burndown** shows what was left each day — in items and in estimate
points — against the straight line, with **who finished it**: an agent or a person.

Nothing about that is a snapshot somebody remembered to take. Each item records when it reached
`done` or `cancelled`, so the line is counted from the items themselves and stays right when one
comes back out of Done.

**Closing a cycle moves work, it does not finish it.** `POST /api/cycles/{id}/close` puts
everything unfinished into the cycle you name (or back to no cycle) and hands back the burndown the
cycle ended on. That is why `PATCH` refuses `status: closed`: a status you can type would quietly
leave the work behind.

```
GET  /api/workspaces/{ws}/projects/{p}/cycles
POST /api/workspaces/{ws}/projects/{p}/cycles   {name, starts_at?, ends_at?}
GET  /api/cycles/{id}/burndown
POST /api/cycles/{id}/close                     {into?}
```

## Modules

A module is a part of the product rather than a stretch of time — "Perching", "Billing". An item
belongs to one, the sidebar lists them, and choosing one narrows the board to it.

## Saved views

A view is a layout, what to filter by, and what to show:

```
POST /api/workspaces/{ws}/views
{name, project_id?, layout, filters: {states?, types?, priorities?, labels?, assignees?, cycleId?, moduleId?, search?},
 display: {groupBy?, orderBy?, direction?, properties?, showSubItems?}, shared}
```

`GET .../work-items?view={id}` answers with exactly what the view is about, in the order it says,
and hands the view back with the rows so the client draws the right layout. A view belongs to the
person who made it; `shared: true` makes it the team's. A view with no `project_id` is the
workspace's and shows up whichever project is open.

## Intake

Anything that arrives rather than being typed — a bot raising it, a form, a webhook — is created
with `source: intake` and waits in the triage queue:

```
GET  /api/workspaces/{ws}/projects/{p}/intake
POST /api/work-items/{id}/intake/accept    {type?, cycle_id?}
POST /api/work-items/{id}/intake/decline
```

Accepting can change the type and land it in a cycle on the way in, which is §4's "convert".
Declining cancels the item and keeps the row: what was asked for and turned down is worth being
able to find.

## Sub-items and relations

An item can have a parent, one level deep — an epic and the things in it, rather than a tree nobody
can read on a phone. Beside that, two items can be related:

```
POST   /api/work-items/{id}/relations           {related_id, kind}
DELETE /api/work-items/{id}/relations/{kind}/{related}
```

`kind` is `blocks`, `blocked_by`, `relates` or `duplicates`, and Perch writes both ends: an item
that is blocked says so without anybody having entered it from that side.

## The description

An item's description is a document — headings, lists, bold — written in the panel and stored
beside the plain text, so a bot reading `description` over the Bot API and a person reading it in
Work mode see the same words. The editor is loaded when a panel is opened and never with the first
paint (ADR-0145).


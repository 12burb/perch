# The audit log

Every state change emits a bus event, and the audit subscriber turns each one into a
row: who did it, what they did, to what, when, and from where (spec §6, §7.7). Features never write
the log themselves: the recording is not the feature's to remember. Characters the database cannot hold (a NUL, half an emoji) are kept as `�`, and
an address that is not one is left out, rather than the row.

What administers a workspace is in it like everything else (ADR-0228): a virtual key minted or revoked, a
brain made, removed or made the default, a budget set (with what it was before) or removed, a project's
MCP server, a bot and its tokens, a machine that may connect, a sign-in app, a connection and its grants,
and a policy that was saved. `policy.updated` names the settings that changed: `secrets.scan=false` says
who turned the scan off, `git.protectedBranches` is a list that is another one now, and `-bots.maxHops` a
setting that was taken out. A commit, a push, a pull request and a review from the IDE are
`project.updated`, with `commit:<sha>`, `push:<branch>`, `pull_request:<number>` or
`review:<number>:<verdict>` among the changes.

Some rows come with another. Deleting a bot takes it out of its channels (`bot.uninstalled`), answers what it
was still asking for with a no (`bot.permission_answered`) and clears what it had put in people's inboxes
(`inbox.resolved`), all under whoever deleted it. Somebody new whose handle a bot already has gets the next
one as they accept the invite: `user.updated`, beside `member.added`. What Perch does later is Perch's: an
inbox item that comes back when its time does (`inbox.returned`), and the card of a deploy it follows
(`message.updated`).

A row has ids, names of settings and amounts. A key, a token, a client secret or the command of an MCP
server is in none.

## Reading it

**Settings → Audit log**, for a workspace's owners and admins (`audit.read`). The newest hundred
rows, and three filters, because those are the three things somebody knows when they come looking:

| Filter | What it narrows to |
|---|---|
| **Action** | one kind of event — `channel.created`, `session.done`, `policy.violation` — chosen from the ones this workspace has actually recorded |
| **Actor** | a person, a bot, a runner, or Perch itself |
| **From / To** | a day, or a range of days, in your own time zone, which is also the one the table shows |

People and bots are named as they are now. Somebody who has left, and a bot that is not yours to see, is
shown by the whole id, which is also what the export carries.

The filters AND together, and the page is capped rather than paged: reach further back with the
dates, and take the answer away with **Export CSV**, which carries the same filters and at most
10,000 rows.

```sh
curl -s "$PERCH/api/workspaces/$WS/audit?action=session.done&actor_type=bot&from=2026-09-01T00:00:00Z" \
  -H "authorization: Bearer $TOKEN"
curl -s "$PERCH/api/workspaces/$WS/audit/export?action=policy.violation" -H "authorization: Bearer $TOKEN"
```

A CSV field that starts with `=`, `+`, `-` or `@` is written with a leading apostrophe: a
spreadsheet executes those, and an audit export is exactly the file somebody opens without thinking
about it.

A bot of somebody's own and their connections are in these rows too. Over a socket only they hear of those,
and there is no `audit.logged` for them.

### Across the whole instance

`GET /api/admin/audit` is the same query without a workspace, for the account this instance was set
up with. It is the view for "what happened here last night", rather than "what happened in this
workspace" — and it is the only audit view that crosses a workspace boundary.

It also has what belongs to no workspace, with `workspace_id: null`: `instance.settings_changed` (the
retention, and what it was), `backup.created` (the nightly ones too, by Perch itself), `user.updated`,
`runner.registered`, `runner.online` and `runner.offline` of the runner every workspace shares, and
`api_token.created` and `api_token.revoked` for a token that is good in every workspace of its maker. A
token bound to one workspace is in that workspace's log.

## Keeping it

An audit log that grows forever is a table nobody prunes and a compliance answer nobody can give.
**Settings → Audit log → Keep audit rows for** sets the retention in days, for whoever set the
instance up (`PATCH /api/admin/settings`); `0`, the default, keeps everything.

The prune runs nightly at 04:00 UTC, in a team instance, in laptop mode and in the one-container image
alike (a night Perch was off is made up when it comes back) — an hour after the backup, so a row that is about to go is in
last night's copy first — and deletes in batches, because a year of an instance's log is not a row
count to hold in one transaction. One kind of row stays whatever its age: who changed the retention, and
from what to what, since that is why the others are gone.

## Who may read what

| | owner | admin | member | instance admin |
|---|---|---|---|---|
| A workspace's audit log, and the `audit.logged` event over a socket | ✅ | ✅ | ❌ | (as a member) |
| Its CSV export | ✅ | ✅ | ❌ | (as a member) |
| Every workspace's log | ❌ | ❌ | ❌ | ✅ |
| Setting the retention | ❌ | ❌ | ❌ | ✅ |

Owning a workspace says nothing about the instance: the retention control is simply not there for
somebody who cannot set it, rather than there and refusing.

## Every route is authorized

`apps/api/test/authorized.test.ts` reads every `app.openapi(...)` handler in `apps/api/src/routes`
and asks whether anything in it decides that this caller may do this — the policy check
(`authorize()`), the Bot API's scope check, the instance-admin guard, or a helper that calls one of
those. A route with none of them has to be named in the test's exemption table with the reason it
needs none, and every exemption that is not public still stands behind `requireUser`.

It is a static read rather than a runtime one because the question is about *every* route, and no
test suite exercises every route. A route that forgets its check is not a failing test anywhere
else: it answers, correctly, with somebody else's data.

## Every change says what it publishes

`apps/api/test/audit.test.ts` has a list of every route of the OpenAPI document that is not a `GET`, each
with the events it publishes. A new route that is not on it fails the test, and so does one that is on it
and gone. A few routes publish nothing, and the list has the reason: a file is nobody's until a message
has it, a dry run changes nothing. The same file makes the changes to keys, brains, budgets, servers,
policies, tokens, bots, machines, the retention and backups over HTTP and looks for each row, for who and
from where, and for the secrets that must not be in it.

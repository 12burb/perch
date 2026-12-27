# The inbox

One queue of things waiting for you: permission prompts an agent is parked on, mentions, answers in your threads, threads the
rails paused, budgets a bot has run through, runs that failed and connections to make again (spec §5.7). It is personal and it
crosses workspaces — what needs you is what needs you, wherever it happened. Only the workspaces you
are in: once you have left one, nothing from it is put here or listed here (ADR-0199).

## Where items come from

Nothing puts an item in the inbox on purpose. The inbox subscribes to the bus, like push and the
audit log do, and turns what it hears into rows:

| Event | Kind | Who gets it |
|---|---|---|
| `session.permission_requested` | `permission` | whoever the session belongs to |
| `bot.chain_breaker` | `chain` | whoever started the thread |
| `budget.exceeded` (a bot) | `budget` | the bot's owner |
| `bot.run_failed` | `bot_failure` | the bot's owner |
| `connection.failed` | `connection` | whoever connected it; it goes when the connection works again or is removed |
| `message.created` naming you, or `message.updated` that names you now | `mention` | everybody named who is in the channel, by a person or a bot; a card Perch posted names nobody |
| `message.created` in a thread | `reply` | whoever started the thread or said something in it, unless they were named; what a bot says is in the unread count instead (ADR-0215) |

`session.permission_answered` resolves the permission item, wherever it was answered — from the
session pane, from the inbox, or from another device. A thread has one line however many replies there
are, about the last of them, and it goes when the thread is read. Whatever way an item leaves the queue,
every open inbox hears of it (`inbox.resolved`, `inbox.snoozed`) and takes it away.

A message that is deleted takes its words with it from here too: the items that quote it keep their title,
lose what was said, and are resolved. Deleting a bot resolves what it had asked for, the runs of it that
failed, and its budget.

An item is one row per person per thing: the same event arriving twice does not ask the same
question twice, and a thing that happens again after being resolved opens the item again, at the top.

## Reading it

Inbox mode's four sections are the same queue asked for differently, and the ask is in the URL:

| Section | What it asks for |
|---|---|
| Needs you | everything open |
| Mentions | open items of kind `mention` |
| Threads | open items of kind `reply` and `chain` |
| Later | what has been snoozed |

An item that was snoozed until a moment comes back at that moment, at the top of the queue, and every open
inbox hears of it (`inbox.returned`, ADR-0220). If Perch was not running then, it comes back when it starts.
One that was snoozed without a time stays under Later.

The list is read a hundred at a time, with a button for more. The numbers are counted, not the length of a
page: the heading and the sidebar say how many are in that section, the badge how many wait in all.

On a phone, **Inbox is the launch tab when something needs you** (spec §4): opening Perch at `/`
lands on Inbox when the queue has anything in it, and on Home when it does not. In every mode the Inbox
tab shows how many things wait.

A queue that could not be read says so, with Try again: that is not the same as nothing waiting.

## Acting on it

A permission is answered where it is read: **Approve** and **Deny** on the row call the session's
own endpoint, so an agent can be let through from a phone without opening the session. Choosing
several rows and pressing **Approve** answers all the permissions among them at once.

Everything else is **Done** (resolved) or **Later** (snoozed until tomorrow morning), one row at a
time or several at once.

```
GET  /api/inbox?status=open|snoozed|resolved|all&kind=<kind,…>&limit=<n>&before=<id>
     → { items: [{ id, workspace_id, kind, ref_type, ref_id, status, title, body, url, … }], open, total }
POST /api/inbox/{id}/resolve
POST /api/inbox/{id}/snooze   { until?: <RFC 3339> }
```

`open` is how many items wait, whatever this request asked for, and `total` how many there are of what it
did ask for. `before` is the id of the last item of the page before.

Opening an item goes to the thing itself: a mention opens the channel at the message that names you, in
its thread when it is a reply; a paused thread and a bot's question open the thread they are in.

Items arrive live on the `inbox:<user>` WS topic, which is that person's alone.

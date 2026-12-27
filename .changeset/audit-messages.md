---
"@perch/api": minor
"@perch/web": patch
"@perch/ui": patch
"@perch/db": minor
"@perch/events": minor
"@perch/api-client": minor
---

**The audit log has who changed what costs money and what holds people to the rules.** Minting and revoking a
key, adding, removing and choosing a brain, setting a budget (with what it was before), a project's MCP
server, a policy (with the settings that changed), a bot, a machine that may connect, a sign-in app and an
api token each leave a line with who did it and from where, and never a secret. So do commits, pushes, pull
requests and reviews made in the IDE.

`GET /api/admin/audit`, for whoever set the instance up, also has what belongs to no workspace: a changed
retention, backups, people's names and handles, and api tokens that are good everywhere. In those rows
`workspace_id` is `null`. The line that says who changed the retention is kept when the rest is cleaned up.

**A connection its provider no longer takes is in the inbox** of whoever connected it, until it works again.

**Where bots may not tag each other, a handle in a bot's answer is no way around it.** `bots.toBots` and
`bots.channels` held only the tools a bot tags with. Each try is a policy violation in the log, under the
bot's name.

**A message has at most 100,000 characters however it is sent.** Blocks had no limit, and one message could be
too large for a phone to open. A bot outside Perch may now send as much as `text` as a person can. More is
refused with the reason: send it as a file.

**Nobody can post somebody else's answer.** A question that arrives already answered is refused, and one that
was answered keeps its words and its answer when the message is edited.

A work item can only be assigned to somebody in the workspace, or to one of its bots. An agent that says
`KEY-123` to a token for several workspaces is asked which one is meant when there is more than one. A zero
byte in a text other than a message is refused with the name of the field; it was an "internal error" in a
work item's title. In what a bot keeps, notes or asks a permission for it is replaced; that was an error in the
middle of its turn. What a project, a race or a session says went wrong no longer quotes the values of a
failed database query.

---
"@perch/api": minor
"@perch/web": minor
"@perch/ui": minor
"@perch/api-client": minor
"@perch/bus": minor
"@perch/db": minor
"@perch/events": minor
---

What happens in a private channel, a direct message or a group is told live only to the people in it. Until
now every member's connection heard that it happened, though never what was said. The same goes for what
somebody has read, and for the audit log, which only owners and admins hear of.

An open Perch notices when it missed something: after an upgrade, after a long sleep, or when the connection
could not keep up, it reads again instead of showing an old state. Somebody whose windows are all in the
background is shown as away.

Mentions work the same whoever makes them. A bot that names you, and somebody who adds your name in an edit,
now reach your sidebar, your Inbox and your phone, and the notification says which bot it was. The number
beside a channel is the unread messages that name you: it goes when such a message is deleted, and stays when
you have only read what came before it.

In the Inbox, what you put off comes back by itself when its time comes, at the top. The numbers are the real
ones, and Show more reads on past the first hundred. A message that is deleted also disappears from the Inbox
of everybody it named, and deleting a bot takes away what it was still asking.

A private channel whose last member leaves is no longer lost: owners and admins of the workspace find it under
All channels, and can read it, archive it or join it. The question before you leave says so.

A person and a bot can no longer have the same name in a workspace. If a bot has your handle where you are
invited, you get the next free one in your first workspace, and are asked to change it otherwise. Two people
who sign up at the same moment with addresses that begin alike both get a working account, and an account that
was left without a profile works again at the next visit.

For scripts: `GET /api/inbox` answers with `total` and takes `before`, and its `open` is always how many wait
in all. `PATCH /api/workspaces/{ws}` changes only the settings you send, and refuses `allowedModels`, which
never limited anything: use the policy. Registering a device for notifications needs real keys. The bus has
`inbox.returned`, and `message.updated` may say whom it `named` and whom it names no more (`unnamed`).

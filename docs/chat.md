# Chat: channels

Spec §5.2, §7.1. A workspace is a place to talk: the rooms, and what is said in them — reactions,
files, unfurls, search, and the blocks a bot asks a question with.

## The five kinds of room

| Type | Named by | Who sees it |
|---|---|---|
| `public` | a name (`#release-notes`) | everybody in the workspace |
| `private` | a name | the people in it |
| `dm` | who is in it | the two people in it |
| `group` | who is in it | the people in it |
| `item` | the work item it hangs off | the people in it |

A name is what people type after a `#`: lower case, digits and dashes. Perch normalizes what you
type — `Release Notes` becomes `release-notes` — and refuses a second channel with the same name in
the same workspace, whatever case it was typed in. A DM, a group and an item thread have no name at
all. A DM and a group are called by the other people in them, a chat with a bot by the bot; the api
sends those names with the room (`people`, up to eight).

**New message**, in Home and beside Direct messages in the sidebar, is where one starts: one person is
a DM, several are a group. The same people have one such room between them, so asking for it again, from
whichever side, opens the one that is there (ADR-0215). A DM stays between its two people; adding a
third is starting a group.

## Getting in, and out

A public channel is open: any member joins it from Home, and nobody has to be asked. Anything else
is opened from the inside — somebody already in it adds you — which is also how a private channel
fills up. The button with the number of people in a channel's header opens the list of them, with **Add
people** and **Take out** for whoever is in it; a private channel can also be started with people in it.
Leaving is always yours to do, and the app asks first where only somebody inside could let you back.
Taking somebody else out needs you to be in the channel with them.

Nobody joins an archived channel.

Leaving the workspace takes you out of every channel in it, private ones included, and an invite back
does not put you there again (ADR-0199).

A private channel is kept when its last person leaves. While somebody is in it, it is theirs: an owner of
the workspace is not even told that it exists. Once nobody is, owners and admins find it under **All
channels**, and can read it, archive it, or join it and let people back in (ADR-0220). A DM and a group
are never opened that way.

## Archiving

Archiving takes a channel away from everybody in it, so it belongs to the people who answer for the
workspace: owners and admins (`channels.archive`). Everything else about a channel — starting one,
renaming it, setting its topic, adding people — is any member's to do (ADR-0090). An archived
channel keeps its messages and its members; it drops out of the sidebar and refuses new arrivals,
and an admin can put it back.

## Unread

The sidebar's weight is what is waiting for you: channels sort by unread first and then by name, and
a channel with unread messages shows the count. What counts is every message that arrived after the
one you last read, minus your own and anything deleted. The read mark is a message id, and ids are
UUIDv7 (ADR-0025), so "newer than the mark" is an id comparison rather than a timestamp one — two
messages written in the same instant cannot confuse it. It only goes forward: a tab left open somewhere
unreads nothing, and nobody is told of a read that changed nothing.

A reply counts for those it answers: whoever started its thread or has said something in it. In a DM
every reply counts, and a bot answers in a thread, so its answer shows on its row. Reading a thread
reads its replies; reading a channel to its end reads all of it. In a chat with a bot each chat is read
for itself, and the row is quiet when all of them are: the room opens at a chat with something unread in
it, and **Unread in another chat** leads to the next (`unread_thread_id` of the channel).

The number is the api's and is asked for again whenever something is said or taken down, and when you
have read something on another device, on every screen of the app. Home in the rail and the tab bar
carries the sum, and Inbox the number of things that need you.

## Routes

| Route | Does |
|---|---|
| `GET /api/workspaces/{ws}/channels` | every channel you can see, with `member`, `unread` and `member_count` |
| `POST /api/workspaces/{ws}/channels` | start one: `{type, name?, topic?, project_id?, members?}`; a `dm` or `group` that is there already is the answer; a `project_id` or member outside this workspace is 404 |
| `GET /api/workspaces/{ws}/channels/{channel}` | one channel |
| `PATCH /api/workspaces/{ws}/channels/{channel}` | `{name?, topic?, archived?}` |
| `GET /api/workspaces/{ws}/channels/{channel}/members` | who is in it |
| `POST /api/workspaces/{ws}/channels/{channel}/members` | join, or `{user_id}` to add somebody |
| `DELETE /api/workspaces/{ws}/channels/{channel}/members/{user}` | leave, or take somebody out |

A channel you may not see answers 404 rather than 403: a private channel's name is private too. Of two
who give a channel the same name at the same moment one is told that it is taken (409), and joining twice
is the membership you already had.

Every change publishes a bus event — `channel.created`, `channel.updated` (with `changes`, which is
`["members"]` for a join or a leave), `channel.archived` — which is what fans out over the
WebSocket, writes the audit line, and makes the sidebar update itself in every open tab.

**Who may read a channel is who hears of it** (ADR-0220). A public channel's events are everybody's in the
workspace. What happens in a private channel, a DM, a group or an item's thread (that it was made, who
wrote when, a reaction, who came and went) is told to the people in it and nobody else, on every device
they have open; whoever is taken out hears that much. What somebody has read is told to them alone. A
client subscribes to `ws:<id>` for all of it and need not know which is which.

## Messages

A message is **blocks**, never a string (spec §6 `messages.blocks`). The composer sends `text` and
the api makes the one text block it is; a bot sends blocks itself, which is how a code block, a
tool card or a button arrives in the same column as "morning". The blocks a client may send are
the discriminated union in `packages/db/src/shapes`; anything else is refused before it is stored.

A message has at most 100,000 characters however it is sent: as `text`, or as blocks with everything in
them that is text counted together, a tool card's output and arguments and a question's options included.
More is a `422`, for an edit too; send it as a file. What a bot of Perch's own has to say beyond that is
cut, and says so. A zero byte or half an emoji in a message is kept as `�`; in every other route a zero
byte is a `422` that names the field it is in.

The cards Perch posts about its own work — `session_card`, `diff_card`, `race_card`,
`deploy_card`, `queue_card`, `background_card`, `preflight_card`, `plan_card`, `webhook_card` —
are in the same union but are **not** a client's to send: the transcript draws them as records
Perch vouches for, and some carry an action (a race's Pick and Call off) or a link into the app. They are written
only by the service that did the work, and `POST`/`PATCH` a message (and the Bot API's
`chat.postMessage`/`chat.update`) answer 422 for any of them (ADR-0174). The transcript still takes
nothing on a card's word: a race card reads its race back from `GET /api/races/{id}` and offers Pick
only on a system-posted card once the api has answered, and a card's "Open" is drawn only for a
path on this origin.

| Route | Does |
|---|---|
| `GET …/channels/{c}/messages?before&after&limit` | a page, oldest first |
| `GET …/channels/{c}/messages?ids=a,b,…` | these messages of the channel, replies included (at most 100) |
| `POST …/channels/{c}/messages` | `{text \| blocks, thread_root_id?, in_channel?, client_id?}` |
| `GET …/messages/{m}/thread?before&after&limit` | a thread: its root and its newest replies (200 unless `limit` says fewer); with `before` or `after`, that page of the replies alone |
| `PATCH …/messages/{m}` | `{text \| blocks}` to edit, `{pinned}`, `{bookmarked}` |
| `DELETE …/messages/{m}` | take it down |
| `GET …/messages/{m}/edits` | what it said before |
| `GET …/channels/{c}/pins` · `GET …/bookmarks?before&limit` | the channel's pins; your own Later list in this workspace |
| `POST …/channels/{c}/read` | `{message_id}`: where you have read up to; a reply reads its thread |

Paging is by message id. Ids are UUIDv7 (ADR-0025), so `before` is "older than this" and `after` is
"newer than this" with no cursor of its own, and two messages written in the same instant cannot
make a page slip.

### Sending the same message twice

A request can be answered into a connection that is gone: the message is stored and its author's
client hears an error. So a `POST` may carry a `client_id`, a UUIDv7 the client makes when the message
is written. Sent again with the same one it answers with the message that is already there: one row,
one mention, one `message.created`, however often it is sent and also when two of them arrive at the
same moment. The stored id is the api's own time and the client id's last two groups (17 characters),
so a client also knows its message when it sees it in the flow before it has had an answer
(ADR-0208). Without a `client_id` every `POST` is a new message, as it always was. Storing a message,
counting its reply and counting its mentions are one transaction: an error means nothing was said.

### What happens between Send and sent

In the web app a message goes into an outbox first, and leaves it when the api has answered with the
message it became (`apps/web/src/chat/outbox.ts`). It is in the flow all that time, at the end, saying
how it stands: sending, not sent yet, or refused with the reason; the last two have Try again, Edit
(back into the box) and Discard, which asks. The outbox is in the browser's storage, under the person
who wrote it, so it outlives a change of channel, a reload and a closed tab. A reply is shown in its
thread; when one was not sent, the message it answers says so in the channel as well.

- **In order.** A channel's messages go one at a time. When there is no answer the first one waits and
  the rest wait behind it. A refusal is about one message, and the next one goes.
- **Once.** Each carries its `client_id`, so trying again is safe, from another tab as well.
- **By itself.** What had no answer is tried again when the browser or the socket is back, when the
  page is looked at again, and in between after 3 seconds, doubling to a minute. A proxy that says there
  is no Perch behind it (502, 503, 504), as during an upgrade, is no answer either. An api that answers
  and fails gives the message back after four tries.
- **Not much later.** When a page is opened more than an hour after Send, nothing is sent unasked: the
  message is shown, and its author says whether it still goes.
- **In one chat.** In a new chat with a bot, the first message to arrive is the one the others hang
  off, so what is said before it has arrived waits for it, files included.
- **After what it counts on.** Whoever picks a brain in a chat with a bot and then says something says it
  to that brain: the message waits until the api has answered the choice.

Files are picked, pasted or dropped into the box, up to ten for a message. Each is uploaded at once and
waits beside the words, and they go out together, in the thread when it was the thread's box. One that
was refused says why and can be tried again without holding up the rest. An upload that has not gone out
lasts as long as the page does.

What is half written is kept in the browser under the person who wrote it, and taken out of it when
they sign out (ADR-0215).

### The address of a message

`/<workspace>/home/<channel>?message=<id>` opens a channel at a message, and in its thread when it is
a reply; `?thread=<root id>` opens the channel with that thread beside it. It is what an inbox item, a
push notification, a message's unfurl card and "Open full" in search point at.

### Reading along

The web app has a *window* of a conversation: a run of messages with nothing missing inside it. It
opens at the end with the newest 100, reads 100 more as the reader comes near the top, and keeps what
is on screen where it is. A thread is read the same way, and shows the message it answers once it has
been read that far back. A link to an old message opens the part around it, and "Jump to the latest"
goes to the end.

Events say which message changed, not what it says now, so the app reads the messages they name, by id
and all of a burst in one request; more than a hundred at once are one reading of what is on screen.
A gap the socket cannot replay has every query on screen read once, and so has whatever was read before
the socket's first subscription was confirmed: something may have been said in between.

### What a message may say

Text is Markdown: the renderer a README gets (`apps/web/src/code/markdown.tsx`), so HTML is shown and
never run. A line break is one. Links lead to `http`, `https` and `mailto` addresses and to paths in
this Perch; anything else is only its words. An address written out is a link whatever its host is
called, `http://localhost:3000` included. Brackets that turn out to be no link stay: `[WIP]` and
`arr[0]` are read as they were written. An image is a link to the image, because loading it would
tell whoever posted it who had read the message. A fenced block whose first line names a file
(` ```ts src/app.ts `, with `:12` for a line) has **Open in IDE** in a channel that belongs to a
project; one that names none has nothing to open.

### Threads

A reply carries `thread_root_id`. Threads are one deep: replying to a reply joins the same thread
rather than starting another. The root keeps `reply_count`, which is what the channel shows beside
it, and replies stay out of the channel's flow — they are read in the thread. **Also send to** the
channel, under the thread's box, puts one reply in both (`in_channel`): it is one message, and in the
channel it has a way to its thread.

### Editing and deleting

Editing is the author's own; each edit files the blocks it replaced in `message_edits`, so
"(edited)" can be opened rather than merely believed. In the app the words are edited, and files that
went out with them stay. The version filed is the one in the row when
the edit lands (the row is locked for the change), so two quick edits from two tabs keep every
version. Deleting is the author's, or an admin's when something has to go (`messages.moderate`);
the row stays, empty, so a thread keeps its shape and a reply count stays honest. A delete takes the
message's history with it: `…/edits` of a deleted message is empty, and a rewrite still on its way
(a bot's streaming reply, a card moving) finds nothing to write into. Two deletes at once are one:
the second changes nothing, takes nothing off the thread's count, and publishes nothing (ADR-0174).

An **archived** channel is a record. Nobody edits a message in it, and only an admin
(`messages.moderate`) takes one down; everybody else is answered 409. The app says that it is archived
and offers neither a composer nor anything else that would be refused; saving a message for later still
works.

### Pins, bookmarks, and what is unread

A **pin** belongs to the channel: everybody sees it, anybody in the channel sets it. A **bookmark**
is one person's own Later list and is published to nobody. The list is per workspace and is read
against the channels you can open now: a bookmark outlives leaving a channel, but the message it
points at stops being listed when you can no longer read it there. It is a page, newest save first
(`limit` up to 200, default 50; `before=<message id>` for the next one). It is the **Later** section of
Home's sidebar, and **Pinned** in a channel's header has the pins; each line leads to the message where it
was said.

Reading is the client saying where it has got to:
`POST …/read` with the last message it has shown you. Shown means on screen: the web app says it when
the end of the conversation is in view in a tab that is, so a channel left open in the background, or
read further up, keeps what arrived meanwhile as unread.

The flow and the thread beside it are read each for itself.

### What a message can become

**Create work item** in a message's actions puts it on the board of a project you choose, the channel's
own first: what it says is the title, cut short and yours to change, and the description, and the item keeps the thread it came
from ([`work.md`](work.md)). **Share to session** says it to one of your own sessions, quoted and with who
said it where. Nobody else's sessions are offered, since a session answers to its owner alone (ADR-0196).

### Writing

`↑` in an empty box edits the last thing you said there. Others see that you are writing while you do,
and for five seconds after; in a chat with a bot there is nobody to see it. In Home, ⌘⇧A goes to what is
unread, ⌘G to the search and ⌘⇧D asks whom to write to; the palette (⌘K) has all three everywhere.

### Mentions

A mention is `<@handle>` for a person and `<#name>` for a channel — the shape §7.3 already promises
bots ("a bot posting `<@dawn>` triggers exactly the same mention path as a human"). The composer
writes the token when somebody picks from its list of people, of the bots that are in this channel, or of
channels; a name may be typed in any script. The client renders the token back as a name; the
api resolves the handles and writes down which members of that channel the message names
(`message_mentions`), whoever wrote it: a person, a bot over the Bot API, or a bot whose answer is finished
now. Everything a mention does comes from that: the count beside the channel, the line in the
[inbox](inbox.md) and the notification.

The count is how many unread messages name you. One that is deleted, or edited to name you no more, is not
counted; reading what came before a mention does not clear it. An edit tells only the people it adds:
fixing a typo in a line that names somebody does not name them again. A handle is one person's or one
bot's in a workspace, so a mention means one thing ([bots](bots.md)). Typing `@` or `#` at a word boundary opens the list, the arrows move through it, Enter or Tab
takes the highlighted one, and Esc closes it — the caret never leaves the composer.


### Reactions

An emoji on a message is the channel's, like a pin: everybody in the room sees it, and anybody in
the room may add one. Your own is a toggle — the pill under the message says how many put it there
and whether one of them is you, and clicking it adds or takes away yours alone. Reacting twice with
the same emoji is the reaction you already had: no second row, and nobody is told again. The
`reaction.added` and `reaction.removed` events go to everybody who may read the channel, so a pill appears
under everybody's copy of the message at once. Emoji only: a handful of code points, no whitespace
and nothing invisible.

`POST /api/workspaces/{ws}/messages/{m}/reactions {emoji}` and
`DELETE …/reactions/{emoji}` both answer with the message, pills and all. The emoji in the `DELETE`
path is percent-encoded once, as any path segment is, and decoded once by the router.

### Interactive blocks

Five of the block kinds are a question rather than a statement: `button`, `select`, `form`,
`approve_deny`, and `progress`, which is the one nobody answers — the bot moves it, everybody else
reads it. The other four carry an `id`, which is how an answer says which of them it is answering,
and an `action`, which is the name the bot gave what pressing it means.

```
POST /api/workspaces/{ws}/messages/{m}/interactions  {block_id, values?}
```

`values` is what was chosen or typed: `{value}` for a button or a select, `{decision}` —
`approved` or `denied` — for approve_deny, and one entry per filled-in field for a form. The api
checks the answer against the block that asked: a select takes one of its own options, a form takes
its required fields, and a decision is one of the two words. Answering is writing in the channel, so
it needs the same membership saying something does.

An `approve_deny` may name the one person it is for, `only: {id, name}`: everybody else sees who it
waits for instead of the buttons, and an answer from them is a `403` that leaves the question open.
An agent asking to act on somebody's own machine posts one of those (ADR-0196).

It may also carry `detail`, what a yes would do, which is shown under the question as it is written and
never as Markdown. The cards a bot asks a [permission](bots.md#when-a-tool-needs-a-person) with have one,
and they are answered in place wherever the answer was given: in the inbox, in a session, or by a script.

Two things then happen, and both matter.

**The block is answered in place.** The answer is written into the block itself (`state`: who, when,
and the values), so the message carries its own outcome: the person who opens the channel tomorrow
reads the same thing as the person who pressed the button, with no second request and nothing to
replay. The message gains no "(edited)" mark and files nothing in `message_edits` — recording an
answer is not a rewrite (ADR-0095). `message.updated` goes out on the bus, so every open tab redraws
it at once.

**The payload goes to the bot that owns the block**, in the shape §7.3 names:

```json
{ "type": "interaction.received",
  "payload": { "workspace_id": "…", "channel_id": "…", "message_id": "…",
               "block_id": "deploy", "action": "deploy", "block_type": "approve_deny",
               "values": { "decision": "approved" },
               "user": { "type": "user", "id": "…", "name": "Wren" },
               "at": "2026-09-15T10:31:00.000Z" } }
```

This is a **Bot API** event, not a bus event: the bus catalog is exactly §7.7's list, and the shape
above is the outward-facing one, Slack-shaped on purpose. It is handed over by `@perch/bots`, which
is where the Bot API's socket subscribes; it goes to the bot that posted the block and to nobody else
(a block a person posted belongs to no bot). Spec §7.3's HMAC-signed webhook is not built: the socket
is the one transport (ADR-0176). A bot is told what happened and by whom — never a token, a key, or
anything it could reach something else with.

Only Perch writes an answer. A block that is sent with `state`, or an `approve_deny` with a `decision`, is
a `422`: it would put somebody's name to something they never said. An edit may send back the blocks as it
read them; a question that was answered stays as it was when it was answered, its words included, whatever
the edit says of it, and may be left out altogether (ADR-0228).

A question is answered once. Whoever gets there first is who it says; a second press is refused
(409) and the block still reads as the first answer. "First" is decided against the row, which is
locked while the answer is written: two presses at the same moment are one answer, one 409 and one
`interaction.received`, and answers to two different blocks of one card are both kept (ADR-0174). The client draws all five kinds through
`BlockRenderer` (`@perch/ui/blocks`), which also draws them answered — the chosen option by its
label, the decision as a badge, a form's fields as what they were filled in with — and offers no
controls at all to somebody who is only reading the channel.

## Files

An upload goes to `POST /api/workspaces/{ws}/files` as a plain multipart form and lands on the
instance's own volume (`PERCH_FILES_DIR`) — there is no object store to run (spec §3.1). The answer
is metadata; the bytes are a second request, so a transcript decides for itself what it draws and
what it only names. A message points at a file with a `file` block, and the api hands the file's
name, type and size back beside the message so the client can draw it without asking again. A file
block names a file of its own workspace that its author can read: their own upload, or one said where
they can see it. Anything else is a `422`, for a bot on the Bot API too.

What comes back is deliberately dull (ADR-0093):

- `GET /api/files/{id}` is **always a download**: `application/octet-stream`, an attachment
  disposition, `nosniff`, and a sandbox CSP. Nothing an upload says about itself makes a browser run
  it on Perch's origin.
- `GET /api/files/{id}/preview` serves the file as itself for the image types a browser can draw
  without running anything — PNG, JPEG, GIF, WebP, AVIF. SVG is not one of them: it carries script,
  so it has no preview and downloads like everything else.

Uploads are capped at 25 MB, and previews are the original bytes rather than a thumbnail: nothing is
re-encoded yet, and the transcript constrains what it draws.

Reading a file is reading the message it was said in: your own uploads always, and anybody else's
only through a message in a channel you can see (ADR-0094). A file attached in a private channel is
as private as the channel — asking for it by id answers 404, the same way the channel does. A file
nobody has posted yet is its uploader's alone.

A file is there for as long as a message has it. Deleting the last one that does, or editing the file out
of it, takes the file away at once, from whoever uploaded it too (ADR-0221). Its bytes go with the daily
clean-up, at 02:30 UTC and so before the night's backup is taken; an upload that no message went on to have
goes after a week. Backups taken before keep what was there then. The pictures on a preflight card are the
card's in the same way: whoever sees it can open them, and they go when it does.

## Unfurls

Every Perch object has an identifier (spec §1), and pasting one in a message turns it into a card:
`session:<id>`, `project:NEST`, `channel:general`, `message:<id>`, and a work item as `NEST-123`, or
`item:nest-123` in any case. The longhand is a link that says whose workspace it is about,
`perch://ws/<slug>/session/<id>` (or `channel`, `item`, `project`, `message`); one that names another
workspace is not a card in this one. The client collects the identifiers on screen, the newest twenty, and
asks `POST /api/workspaces/{ws}/unfurl` once for the page; the api answers with a card for each — a
title, a line under it, and where it lives — and with nothing at all for anything the caller could
not have opened anyway. A private channel unfurls for the people in it and for nobody else, and an
identifier from another workspace is not a card. A reference is looked up as an id only when it is
shaped like a uuid; anything else is a name, a key or a part of a session's id, so a 36-character name is
found by its name and a 36-character token that names nothing is simply not a card.

A part of a session's id works when it can be no other session's: four characters or more from its end,
which is random, are usually enough. Its beginning is the time, and sessions opened within a minute of
each other share the first eight characters, so a beginning needs more than that. A part that fits two
sessions gets no card.

A pull request has no card: it is the provider's, and Perch keeps no copy to answer from
(ADR-0221).

## Web push

What is said to you reaches your phone (task 2.3): being named, a direct message, and an answer from
somebody in a thread you are in (ADR-0215). A bot's answer is pushed only to
somebody it names, once it is finished: it is still being written when it is posted. The browser registers Perch's service worker, Settings →
Profile → Notifications asks for permission once, and the subscription — an endpoint at whatever
push service that browser uses, plus the two keys — is stored against the person, one row per
device.

When something is said to somebody in a channel they are in, in a workspace they are in, the push subscriber hears `message.created` on the
bus (or `message.updated`, when an edit or a finished answer names somebody who was not named before) and sends each of their devices one notification: who said it, the first line of what they said,
and where to land. It is encrypted to that device's keys (RFC 8291, `aes128gcm`) and identified with
a VAPID assertion (RFC 8292), so the push service carries ciphertext and learns nothing — not who it
is for, not what it says. A push service that answers 404 or 410 has retired that device, and Perch
stops using it. So it does with a device whose keys cannot be used; such keys are a 422 when a device
subscribes. What goes wrong for one person or device is not the others' to miss a notification for.

A push endpoint is somewhere the api posts to from its own network, so it has to look like what a
browser's push service is (ADR-0173): an `https` URL on a public address. Anything else — plain
`http`, loopback, a private range, the cloud metadata address — is refused with a `422` when the
device subscribes, and again when a message goes out (a subscription that no longer passes is
retired). Laptop mode, or `PERCH_OUTBOUND_ALLOW_PRIVATE=on`, relaxes both.

A notification never holds up the message it is about. The push subscriber works detached from the
`message.created` event, a push service gets ten seconds to take each message, and a person's
devices are told at the same time rather than one after another. At shutdown, pushes still waiting
on a push service are abandoned.

The instance's VAPID key pair is made on first use and kept in `instance_settings`, the private half
sealed by the vault: a laptop-mode Perch notifies people with no configuration at all.

While Perch is on screen the page says it instead, once: a live region with a link to follow, at the top
on a phone and in the corner elsewhere, for eight seconds, and not at all for the channel that is open.
The browser is still shown a notification, silent and closed at once, because one that sees none for a
push may stop delivering them.

Signing out releases the device: Perch deletes its subscription row while the session still works,
then the browser unsubscribes, so the person who signed out gets no more notifications there and
whoever signs in next sees none of theirs. Turning push on again after the next sign-in makes a new
subscription for that person.


## Search

One box, three kinds of result: `GET /api/workspaces/{ws}/search?q&type&channel&from&limit`, the path
§7.1 names. Messages are matched by Postgres full text — `messages.text_search` is a generated
tsvector with a GIN index, so nothing is indexed twice and there is no search service to run — files
by name, and code by the codebase index of every project in the workspace
([`repo-intelligence.md`](repo-intelligence.md)).

What you can type is what `websearch_to_tsquery` takes: bare words, `"a quoted phrase"`, `or`, and a
leading `-` to leave a word out. English stemming means "migration" finds "migrations". Results are
ranked by `ts_rank_cd` and, where two match equally well, the newer one is first.

Filters: `type` (`all`, `messages`, `files`, `code`), `channel` (one channel — one you can see;
naming any other answers 404, exactly as the channel itself does), and `from` (one person).
Everything is scoped to what you could have read anyway: the public channels plus the ones you are
in, and — for files — the messages in those channels that point at them. Narrowing to a channel drops
the code lane, because an index belongs to a project rather than to a conversation.

The Search tab draws the results with the matched words marked, and opens one as a **peek** with
"Open full" to the message where it was said, because leaving the page loses the list of results. A code
hit is a link instead: it opens the file at the line, in Code mode.

A search of 100,000 messages answers in about 50 ms (the acceptance is 150 ms). Two queries do it:
one picks the top ids by rank, the second fetches those rows and the names beside them — ranking and
sorting whole rows costs several times as much (ADR-0094).

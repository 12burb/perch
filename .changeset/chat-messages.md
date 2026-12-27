---
"@perch/api": minor
"@perch/web": minor
"@perch/ui": minor
"@perch/api-client": minor
---

What you say in a chat no longer gets lost. A message is in the conversation from the moment you press
Send, and says how it stands: sending, not sent yet, or refused and why, with Try again, Edit and
Discard. It stays there when you change channel, reload or lose the connection, and goes out by itself,
once and in order, when Perch answers again. If you open Perch more than an hour later, it asks you
instead of sending. In a new chat with a bot, what you type while the first message goes out stays in
the box, and a second message joins the same chat.

Scrolling up now goes back to the first message of a channel or a thread, and older chats with a bot are
in the picker. A link in your inbox, in a notification, on a message's card or from "Open full" in search
opens the message itself, in its thread when it is a reply.

Messages are drawn as Markdown, with links you can follow and "Open in IDE" on code that names a file of
the channel's project. A pasted image address is a link, not a picture. Every message says when it was
said, with the day when that is not today.

Cards change while you look at them: a race, the merge queue, a deploy and a preflight show up and move on
for everybody who has the channel open, without a reload.

A channel is marked read when you have seen its end: not in a background tab, and not while you are
reading further up. Expect more unread counts than before if you leave channels open.

On a phone each message has a button for its actions, and nothing invisible can be tapped any more.
Deleting a message asks first. With a keyboard or a screen reader: Edit, a thread and the emoji picker
take the focus and give it back, Escape closes them, and new messages are read out once, a bot's when it
has finished.

An open channel asks the server for much less: one small request for a burst of changes, in place of
several for each one.

For scripts: `POST …/channels/{channel}/messages` takes a `client_id` (a UUIDv7) that makes sending the
same message again safe, `GET …/channels/{channel}/messages` takes `ids`, and `GET …/thread` takes
`before`, `after` and `limit`.

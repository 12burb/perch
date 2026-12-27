---
"@perch/api": minor
"@perch/web": minor
"@perch/ui": minor
"@perch/api-client": minor
"@perch/db": minor
"@perch/events": minor
---

You can write to somebody. New message, in Home and in the sidebar, starts a direct message with one
person or a group with several, and finds the conversation you already have. Direct messages are listed by
the other person's name. The number of people in a channel's header opens the list of them, where you add
people and take them out, so a private channel can have more than one person in it.

What waits for you shows everywhere: unread counts change as messages arrive and when you read them on
another device, and Home and Inbox carry a number in every mode. A reply in one of your threads and a
bot's answer in its own chat now count as unread, and an answered thread has a line under Threads in the
Inbox. A bot's chat opens at the answer you have not read. Expect higher counts right after the upgrade;
reading the channel clears them. A direct message and an answer in your thread reach your phone, as a
mention does, and with Perch open you are told once.

Later in the sidebar lists what you saved, and Pinned in a channel's header what is pinned; both lead to
the message. A message can become a work item or be shared to one of your sessions. A reply can go to the
channel as well. Files can be picked, pasted or dropped, several at a time, and go out with your words, in
the thread when that is where you put them. You see who is writing, the up arrow edits your last message,
and typing @ offers the bots of the channel.

Something that could not be read says so and has Try again, where it used to look empty. Links in the
sidebar no longer load Perch from the start, so changing channel or project is quick and closes nothing. On
a phone the sidebar goes when you have chosen something, and buttons in chat and the Inbox are large enough
for a thumb, with Approve and Deny apart.

What you had half written is kept for you alone and is gone when you sign out. If Perch does not confirm
that you are signed out, the sign-in page says that this browser still is signed in. A half-filled form in a
message survives scrolling, bold in a description no longer folds the sidebar away, and a running bot in
the Agents list leads to where it is answering.

For scripts: a channel has `people` and `unread_thread_id`, a message `in_channel`, `GET /api/inbox` takes
several kinds with commas between them, and starting a `dm` or `group` that exists answers with the one
that does. A work item's `thread_root_id` has to be a message you can read. The bus has `inbox.snoozed`.

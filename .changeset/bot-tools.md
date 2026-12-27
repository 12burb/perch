---
"@perch/api": minor
"@perch/bots": minor
"@perch/web": minor
"@perch/ui": minor
"@perch/db": patch
"@perch/runner": patch
"@perch/api-client": minor
---

**You see what you approve.** When a bot asks to use a tool, the card in the thread and the item in your
inbox show exactly what it would send. The question goes to whoever asked the bot, and to the bot's owner
only when a schedule or a webhook set it off. Answer it in one place and it is answered everywhere: a card
no longer stays open after somebody has said no from the inbox. The same goes for what a coding agent asks
in a thread.

**Bots know what they are dealing with.** A tool from a connected service comes with its fields, so a bot
fills in the right ones. A bot that a webhook sets off is told what happened, not only that something did.
Reacting to a bot's own message now sets it off, and it is told who reacted and with what. What another
bot says is marked as another bot's words, as a web page's are.

**A schedule posts where you set it, or not at all.** If the bot has been taken out of the channel, or the
channel is archived, nothing is posted anywhere else, no model is paid for, and the bot's owner finds the
reason in the inbox. A schedule without a channel posts in the first channel the bot was put in, and not
in somebody's chat.

**Bots find what they remember by what it means**, if your workspace has a brain that is the default for
embedding (Settings → Brains). What a bot is to remember, and what it looks for, is then sent to that
model; a channel's policy can keep it from there. Words are matched in every script now, where a question in
Russian or Japanese used to get whatever was newest.

Also:

- "thanks @dawn." and "**@dawn** hi" reach the bot.
- What a bot says before and after using a tool is no longer run together.
- A deleted bot leaves the member list of its channels, and the nameless members left by earlier ones go
  with this update.
- A bot asked to remember something "for this thread" where there is no thread says that it cannot, and no
  longer remembers it for everywhere.

For bots that are code: `onWebhook` gets `provider`, `event`, `title`, `url`, `fields` and `payload`, a reaction
has its `emoji`, an answer is cut at 40,000 characters, and `perch.log` at 2,000 a line and 32,000 in all.

For scripts: an item of `GET /api/inbox` has a `detail`, and so has an `approve_deny` block that asks a
permission.

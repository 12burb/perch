---
"@perch/api": minor
"@perch/web": minor
"@perch/bots": minor
"@perch/db": minor
"@perch/api-client": minor
"@perch/repo": patch
"@perch/ui": patch
"@perch/cli": patch
"@perch/desktop": patch
---

**A bot that lives in a repository is no longer lost to a bad moment.** A runner that dropped after a
push, a push from a branch older than the bot, or a renamed folder used to delete the bot with its
channels, tokens, memories and history. Now a sync changes only what it has read, and only the project's
default branch counts. A bot whose folder is gone is switched off, says why on its card, and goes on when
the folder is back. To be rid of one, press Delete on its card in Settings → Bots, which is new.

**What you decide about such a bot stays.** One you paused or switched off stays off over every later
push, and a brain you gave it here is kept. It stays in its channels, as before.

`bot.yaml` is honoured field by field: `engine`, `projects`, `mcp`, `connection` and `pull_request`, which
were passed over in silence, work now. Anything a bot does not have is refused with its name and line. A
bot whose file has such a leftover is paused at its next sync until the line is taken out. A bot from a
repository no longer takes a handle that a person has.

After a push the Git panel says what became of the bots. For scripts: the answer to a push has `bots`, a
bot has `source_error`, `removed` in a sync means switched off, and `bots/reload` on another branch than
the default one is a `409`.

**The codebase index** finds the whole of a long class or section, where it used to stop after 4,000
characters: press Index now once to have it. A pass that loses its runner leaves the index it had, and one
that could not read something, or found more than 3,000 files, says so (`unread`, `truncated`). Indexing
a large repository no longer holds up scheduled bots.

**From the Hub**, a bot starts on a brain of the provider it is made for, and the card says which. Local
Llama is only installed where there is a brain on Ollama, because it says that nothing leaves the
building. An install that fails leaves no bot behind, and installing one that is here into a channel puts
it there.

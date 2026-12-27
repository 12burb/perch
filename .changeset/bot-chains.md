---
"@perch/api": minor
"@perch/bots": minor
"@perch/web": patch
"@perch/ui": patch
"@perch/db": patch
"@perch/api-client": patch
---

**A bot that runs outside Perch is answered for by itself alone.** An agent you installed from the Nest and
connected with a token used to be answered by the workspace's own model as well, under its name and on your
bill. Now it is quiet until its own process is connected, and it is told when another bot's answer names it.

**`/stop` and Stop reach what is going on now.** They end the answer being written, a bot that is waiting
for a tool or for another bot, a bot that is code, and the coding sessions agent bots opened from the
thread. A turn takes ten minutes at most, a provider that has gone quiet no longer holds up a restart or
the other schedules, and an answer that a restart cut off says so.

**Budgets hold when many ask at once.** What an answer may cost is set aside while it is being written, so
ten people asking together cannot spend a day's budget ten times over. Somebody who asks while the rest is
set aside is told to ask again in a moment. If a bot's daily limit is about what one answer costs, it now
answers one at a time. A bot that said no to somebody no longer uses up its answers for the hour by doing so.

**Continue is a way on.** Pressing it, or writing `/resume`, now lets the bots go on whatever had paused
them, and the six hops are counted for each request rather than for the whole life of a thread. Where the
workspace's policy is what stopped them the card has no button, and says what would help. Bots can no
longer change a thread's limits themselves, and a reaction on an old `/stop` does nothing.

Bots working together: a bot is told at once which bots cannot answer it and why, instead of waiting a
minute; an orchestrator woken by its schedule can split its job; two bots named in one message answer side
by side; and two bots in one group chat no longer answer each other.

Spending marks what is an estimate because the provider did not say how much was used, and what a deleted
bot spent stays on its owner's budget, its last answer included.

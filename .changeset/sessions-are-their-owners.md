---
"@perch/api": minor
"@perch/web": minor
"@perch/ui": patch
"@perch/policy": patch
"@perch/engines": patch
"@perch/db": patch
"@perch/api-client": patch
---

A coding session is its owner's to drive. Everybody in the workspace still reads it, stops it and
names it; sending a turn, answering a permission, restoring, rejecting a hunk and changing how hard
it thinks are the owner's, and on somebody else's session the pane says whose it is and offers
**Fork to continue** instead of a composer. A fork runs as whoever forked it, on a brain they may use;
a round that waits on somebody who is away can be stopped by anybody and forked then. The lists say
"Needs you" only to the person a session waits for.

An agent bot on a hosted runner now runs as itself: it needs a brain with a workspace key, uses the
workspace connections it was granted, and pushes with a workspace connection. The brain in an agent
bot's settings is now the one its sessions run on; until now it was ignored for the default for code. On its owner's own
machine only the owner answers its permission prompts, and the card in the thread says so. Deleting a
bot now ends the sessions it had open; fork one to go on with it.

A project variable that would decide where a model provider is, how an agent CLI is set up, how
programs reach the network or what they load as they start (`OPENAI_BASE_URL`, `HTTPS_PROXY`,
`NODE_OPTIONS`, …) is refused with the reason, and one already stored no longer reaches a session or a
terminal. A command that needs one sets it for itself.

The policy's model lists hold for coding sessions, forks, agent bots, inline edits and the codebase
index, per project and per channel together, when a session is opened and on every turn. **If your
policy has an `allow` list for models**, a session on an agent's own sign-in (no brain, or one without a
key) is refused until the list names `engine/default`: add it, or make a brain with a key the default
for code. Secrets are
kept out of a transcript however the agent's reply is cut up, and out of the reason a run failed.

---
"@perch/web": patch
---

A tab that lost its connection catches up when it comes back. The socket asked for the missed
events, and said its person was online, before the api had confirmed the subscription; with a
database across the network both were refused or lost, so messages, statuses and boards stayed
stale until a reload and nobody was shown online. When the api restarted, or can no longer replay
what was missed, everything on screen is read again.

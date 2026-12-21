---
"@perch/api": patch
---

An approval card answers a bot's tool call, an agent bot's permission or a paused chain only when
the bot that asked wrote the card, in the channel it asked in. A member could post an
`approve_deny` block of their own with the same id, press it, and approve a call that was waiting in
a private channel they are not in.

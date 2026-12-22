---
"@perch/api": patch
---

Revoking a bot token, or pausing or disabling the bot, ends its open socket. The token was looked at
only when the socket opened, so a revoked one went on hearing every message in the bot's channels
for as long as it stayed connected.

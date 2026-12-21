---
"@perch/api": patch
---

The workspace policy's `perRunUsd` applies to a bot's runs, and a bot stopped by the policy's
`dailyUsd` tells its owner's inbox. Both looked at the bot's own budget only, so a bot that had set
none of its own was held to neither.

---
"@perch/api": patch
---

Two `subscribe` messages for the same topic, sent before the first was answered, made two
subscriptions: every event arrived twice, and one of the two outlived the socket. The second is now
answered with the subscription that is already there, and a socket that closes while its topic is
being authorized leaves nothing behind.

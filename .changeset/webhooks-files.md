---
"@perch/api": minor
"@perch/connect": minor
"@perch/connectors": minor
"@perch/bot-sdk": minor
"@perch/events": minor
"@perch/db": minor
"@perch/bots": patch
"@perch/web": minor
"@perch/ui": patch
"@perch/cli": patch
"@perch/api-client": minor
---

Webhooks from Stripe, Slack, Clerk, Vercel, Linear, Sentry and HeyGen can be set up: paste the signing
secret the service shows you, and Perch checks its deliveries with it. **Settings → Incoming webhooks**
lists a workspace's endpoints, makes one for any service and removes one. A card is named after what
happened, with the id, words and link the service sent, `match: stripe:invoice.payment_failed` sets off a
bot, and GitHub's form encoding is read. An archived channel takes no more cards. An endpoint you made for
one of those services before has never worked: remove it and make it again with its secret.

New: outbound webhooks. An admin has work items, sessions, merges, members and more posted to an address,
signed as Standard Webhooks says and tried again for an hour (`…/webhooks/outbound`, docs/connections.md).
One can ask to be told when a connection of the workspace is refused by its provider or has run out
(`connection.failed`), which the audit log says too.

Deleting the last message that has a file deletes the file too, for whoever uploaded it as well, and its
bytes go the same night. Uploads that were never posted go after a week, those of the past included. A file
can only be posted by somebody who can read it, bots included. The pictures on a preflight card are shown to
everybody who sees the card, and not only to whoever ran it.

The audit log says who made and removed webhooks and bot tokens. A work item's `NEST-123` in a message
becomes a card, and part of a session's id gives a card only when it can mean one session.

For bots outside Perch: `conversations.replies` takes `oldest` and `latest`, both reads say `has_more`, and
`conversations.thread` in the SDK reads all of a thread; a session opened with a prompt ends when it is done
and says so. A call without a valid token is a `401` before anything else is said about it. A zero byte in a
project variable is refused, and one in a search is ignored.

---
"@perch/api": minor
"@perch/bots": minor
"@perch/bot-sdk": minor
"@perch/api-client": patch
---

A bot now acts for the person who asked it. Outside the room it was asked in, `chat_read` and
`chat_post` reach only channels that person can read or write in, never a DM or a group, and a bot
tagged by another bot acts for whoever started the chain. A bot's schedule runs in no chat its owner is
not in, and what a bot remembers from a private channel or a chat is recalled only there. The bot list
shows you a bot's channels only where you can open them.

A webhook's card, or any other card Perch posts, no longer sets off a bot's `mention` or `keyword`
trigger, reaches a bot outside Perch as `app_mention`, or puts an item in anybody's inbox. Nor does a
card a bot posts about its session, or the reason a tool call failed. The `webhook`
trigger still fires, and a model reads what the card says as somebody else's words. The Bot API names
Perch as the author: `{type: "system", name: "Perch"}` in events, and `author_id: null` in
`conversations.history`.

**A Bot API token's scopes now hold on the socket.** `message.created`, `app_mention`, `reaction.added`
and `interaction.received` need `chat:read`, `channel.joined` needs `channels:read`, `session.completed`
needs `sessions:open`, and `work_item.updated` needs `work:write`. If a bot you run outside Perch listens
for one of these on a token without its scope, mint it a new token.

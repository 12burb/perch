---
"@perch/api": minor
"@perch/web": minor
"@perch/cli": minor
"@perch/ui": minor
"@perch/connect": minor
"@perch/connectors": minor
"@perch/gateway": patch
"@perch/db": minor
"@perch/events": minor
"@perch/api-client": minor
---

Connections now say what is true of them. **Not accepted** means that the provider refused the
credential, and nothing else does: a provider that was down for a minute is **Could not be reached** and
goes on being used, and a sign-in that ran out **Has run out**. Anything that works puts it right. Test asks
the server a connection is for, so a GitHub App and a sign-in at your own MCP server pass it when they work,
and the token of the second goes to no other server. A revoked Slack token is refused, a Discord bot token
can be connected, Linear and Notion sign-ins are renewed, and a sign-in that fails says why.

You can lend a bot your own connection: it has it when you ask it, and for nobody else, and only you can
approve what it has to ask about. Settings → Connections shows what each bot may do with a connection and
lets you set it: which tools, which of them a person is asked about first, and in which channels. Granting
again no longer takes limits away. The app you registered with a provider is shown there too, can be
removed, and keeps its secret when you save it again without typing it.

What is done with your own connections is told to you alone. When somebody leaves a workspace, their own
connections are removed and handed back to the providers; the first start after this update does it for
people who left before. Removing one GitHub sign-in no longer ends the others.

A token or model key with an invisible character in it is refused when you paste it, and is no longer
repeated in the error or the log.

**Perch does not start on a master key that opens none of its stored credentials.** It used to make a new
one, and everything stored stopped working without a word. It now says which key is missing and where it
goes. If that key is gone for good, start once with `PERCH_MASTER_KEY_LOST=on`.

For scripts: a grant's limits stay when they are left out of the body and go when they are `null`;
`channels` on a grant for a session is a 422; `status` can be `unreachable`; connections have `testable`;
new are `GET` and `DELETE …/oauth-clients` and `GET …/connections/{id}/tools`. In a connector of your own,
`token_scheme` is about pasted tokens (a sign-in's is a bearer), and one without `test_path` is no longer
tested at the root of its `api_base`: name the path if you relied on that.

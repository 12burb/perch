# The MCP gateway: tools without tokens

An agent that can read your issues needs to reach your issue tracker. It does not need your
credential. The gateway is how Perch keeps those two apart (spec §3.5, §7.5; task 1.17,
ADR-0083).

## What it is

Every connection that points at a provider with an MCP server is itself an MCP server, at
`/mcp/{connectionId}`. Perch is a client on one side and a server on the other:

```
agent ── Perch's token ──▶ /mcp/{connection} ── the connection's token ──▶ the provider
```

The agent holds a token Perch minted for its session. The provider's own credential is attached
here, on the way out, and exists in one process for the length of one call. Nothing in between —
the runner, the agent, the transcript, a log line — ever holds it.

## What a session gets

When a session is created it is granted the connections **its own owner** already has: your agent
acting for you is on-behalf-of by definition. Perch mints a token for that session and hands the
runner a list of `{name, url, token}`, which the runner gives the agent as MCP server configuration. A
workspace connection is not granted automatically: spec §3.5 wants a shared identity granted
explicitly. A bot is granted one under **Settings → Connections**, on the connection's card, and the
sessions it opens have what it has. For a session a person opened there is no button for that: an admin
lends it one with `POST …/connections/{id}/grants` and `{"subject_type": "session", "subject_id": …}`.

**The token ends with the session**, or after twelve hours, whichever is first; a session that is
worked in for longer is handed a new one. What the session was granted goes with it too. Settings shows
how many open sessions have a connection, under the bots that were given it one by one.

**Every server has a name of its own.** The first connection to a provider goes by the provider's id,
`github`. One after it has its account in the name as well, `github-octocat`, and a number when that is
taken. The workspace's own connections have the plain name before a person's do. A name is given once and
stays with its connection: when the first one is removed, the second goes on being `github-octocat`, so a
name an agent knows never comes to mean another account. A bot's tools have it in theirs
(`mcp__github-octocat__list_issues`), and its spec can name the connection by it.

Which engines take them is in [what each engine can do](sessions.md#what-each-engine-can-do): ACP
agents and OpenCode do, the CLIs do not, and a session that goes without says so in its transcript.
The list is asked for on every turn, so a connection granted or revoked while a session is open counts
from its next one, where the engine can be told. The editor's ⌘K and the commit message have none:
they are asked for words, and nobody watches them.

If a provider is unreachable, or a session has no connections, the session simply starts without
tools. A connection outage is not a broken turn.

A client that keeps a stream open beside its requests (a `GET` on the same address) is told on it when
a grant on the connection changes, as `notifications/tools/list_changed`, and asks for the list again.
The stream ends with the session, the membership or the connection. Perch keeps no such stream to the
provider: a tool the provider adds is there the next time the list is asked for.

## A call, and how long it may take

A tool has the time it needs, up to `PERCH_TOOL_CALL_MINUTES` (10, at most 1440), which whoever runs the
instance sets. Past that Perch stops waiting, tells the provider to cancel the call, and says so to the
agent, with the warning that it may have been done all the same. The agent's own client may give up
sooner; that limit is the agent's to set. A reverse proxy in front of a public Perch has one too, often a
minute: raise it (`proxy_read_timeout` in nginx) when agents outside call tools that take longer. The
agents Perch runs itself on this machine do not go through it.

All pages of a provider's tool list are read, so an allow-list may name a tool from any of them.

## Allow-lists

A grant may name the tools a session may use. With no list, the session sees everything the
provider offers; with one, `tools/list` shows only those and a call to anything else is refused
before the provider is contacted at all. A tool the grant marks `requires_permission` is neither
listed nor run here: nobody is there to say yes to it.

## The audit

Every call writes a `tools.called` event — the caller, the connection, the tool, a SHA-256 of the
arguments, and the outcome — which the audit subscriber turns into a row in the workspace audit log:

| Outcome | What happened |
|---|---|
| `ok` | the tool answered |
| `refused` | the provider said no: the tool reported an error, or the provider does not take the connection's key |
| `unreachable` | there was no answer of any use, or no token to ask with; a provider that hung up in the middle may have done it |
| `timed_out` | no answer in the time a call has; the provider was told to cancel, and may have done it |
| `denied` | Perch said no: the grant does not have the tool, or wants a person asked |

Rows from before there were as many say `error` for a call that failed, and `ok` for a tool that reported
an error of its own.

The *hash* of the arguments, never the arguments: a tool call can
carry anything, and a log the workspace's admins read is the wrong place for it. While it happens, a
call on somebody's own connection is told to that person's open pages and to no other member's.

Workspace settings → Audit, or `GET /api/workspaces/{ws}/audit?action=tools.called`.

## A self-hosted provider

A connector's manifest names the public MCP server for its provider. An enterprise or self-hosted
install runs its own, so a connection can override it with `mcp_url` when it is created, the same
way `api_base` overrides where REST calls go. A token you signed in for at a server of your own goes to
that server and nowhere else: not to the public provider's REST API, for a deploy or a push either.

## Perch itself, at `/mcp/perch`

The other direction. Everywhere above, Perch is the proxy; here it is the provider — an agent
running somewhere else reads the chat, searches it, answers in it, and opens a coding session,
all over MCP (spec §7.5; task 3.12).

Point any MCP client at `https://<your perch>/mcp/perch` with an api token from
**Settings → Security** as its bearer. A token made for one workspace (`workspace_id`) is bound
to a membership: it can only be made for a workspace you are in, it stops working here when you
leave, and on the REST API it answers for that workspace alone (ADR-0162):

```json
{
  "mcpServers": {
    "perch": {
      "url": "https://perch.example.com/mcp/perch",
      "headers": { "Authorization": "Bearer pat_…" }
    }
  }
}
```

| Tool | Does | Needs |
|---|---|---|
| `channels.list` | The channels you can see, with their ids | `chat:read` |
| `messages.search` | Search the chat you can see | `chat:read` |
| `messages.post` | Say something, as you | `chat:write` |
| `sessions.open` | Open a coding session on a project | `sessions:open` |
| `work.create` | Put a work item on a project's board | `work:write` |
| `work.update` | Move, retitle or link one, by its id or `KEY-123` | `work:write` |
| `connections.call` | Call a tool on a connection, through the gateway above | `tools:call` |

**The token's scopes are the grant.** A tool a token has no scope for is not refused at the end of
an argument round-trip — it is not in `tools/list` at all, so an agent plans with the doors it
actually has. `read` and `write` carry the narrower scopes, and `admin` carries everything, the
same way they do over REST.

A token made for one workspace acts in that one. A token made for none acts in every workspace you
are a member of, which is why `channels.list` is the sensible first call: it answers with ids the
other tools take. When `KEY-123` is an item in more than one of them, nothing is changed and the answer
has the id of each. Everything goes through the same service the REST handler for it goes through,
so a channel you cannot see is as invisible here as it is there, and a message you post is a
message from you — not from a bot, not from Perch.

The same holds on REST (ADR-0172). A bound token lists only its own workspace in
`GET /api/workspaces`, sees only that workspace's rows in `/api/inbox`, and is refused anything that
reaches past it: creating a workspace, accepting an invite, changing your profile, listing or
revoking your tokens, subscribing a device to push. Tokens are made from a signed-in session only,
so no token can mint a wider one, and the instance-admin pages take a session or an unbound
`admin` token.

A tool that will not run says so in its result rather than failing the call, because an agent can read a
reason and try something else; so does a provider's no that `connections.call` brings back. What a tool
takes is held to the limits REST has, and anything else is refused by name with nothing done: a state the
board does not have, a channel's name where its id belongs, an argument the tool does not know.
`sessions.open` answers with the session even when its first turn could not start; `status` and
`status_message` say why. `work.create` and `work.update` put an item on the board and change one, for the
person whose token it is ([work](./work.md)).

## A server your project ships (task 3.24)

A repository often knows things no provider does: the schema, the fixtures, the deploy. Perch runs
those tools where the project is rather than hosting them:

```
POST /api/workspaces/{ws}/mcp-servers
  {name: "project-tools", project_id, command: "bun", args: ["tools/mcp.ts"]}
```

The runner spawns that command beside the checkout when somebody calls it (`mcp.spawn`, spec §7.6),
and the api speaks MCP down the stream it answers with — MCP's stdio framing and a runner stream are
the same shape. Nothing is listening on a port, and the process lives only as long as the call.

From the outside it is the same server as any other: `/mcp/{id}` lists and calls it. An api token
needs the `tools:call` scope to call; one made for a workspace works for that one's servers, and one
made for none wherever you are a member. A bot attaches it by naming it in its spec —

```yaml
mcp:
  - connection: project-tools   # the row's name, or its id
```

— which becomes `mcp__project-tools__<tool>` in the bot's tool list, like a connection's. A name is one
server's in a workspace; writing a second row with it is a `409`.

Two things are different, and both follow from there being **no credential**: there is no grant to
write, because a grant exists to lend somebody else's token; and the gate is the workspace the row
belongs to, the bot spec that names it, and the runner's own policy on what may be run at all — a
command nobody may run by hand is not one somebody may run by writing a row (ADR-0142).

A workspace admin writes the row. The command runs on the workspace's own machines, which is
exactly as much trust as `exec` already needs.

## Not here yet

Tools marked `requires_permission` return pending with a card in the thread and an inbox item for
bots that attach a connection (see [Tools from an MCP server](bots.md#tools-from-an-mcp-server)). For a
session they are refused, as above: it has no card to ask on yet.

Still to come: rate limits, and virtual keys (`pk_…`) as a third way in beside sessions and api tokens.

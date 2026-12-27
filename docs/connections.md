# Connections: reaching other services

A **connection** is how Perch acts on your behalf somewhere else — cloning a repository, pushing a
branch, opening a pull request. The credential lives in the instance's vault and is never read back
out: not to you, not to an agent, not to a log line (spec §3.5, AGENTS.md §1.6; task 1.16,
ADR-0082).

## Where it lives

Workspace settings → **Connections**. Each row shows the service, the account it speaks as, who may
use it, and what its last use said of it ([below](#whether-it-still-works)). **Test** asks the
provider; **Remove** disconnects it.

## The lanes

A service offers one or more ways to connect, listed strongest identity first. Which ones you see
comes from that service's manifest, so a new connector needs no new code.

| Lane | What it is | When to use it |
|---|---|---|
| **Install an app** | A GitHub App. Perch keeps the app's private key and mints a short-lived installation token for each call. | A workspace's repositories. It is the only lane that gets webhooks and check runs. |
| **Sign in through its MCP server** | OAuth 2.1 with PKCE against whichever authorization server the provider's MCP server names, discovered at the moment you click Connect. | Anything with a remote MCP server: Vercel, Supabase, Clerk. Nothing to register first. |
| **Sign in** | OAuth 2.1 with PKCE, through an app this instance registered with the provider. | Your own account, when the provider has an OAuth app you can register. |
| **Paste a token** | A personal access token or API key. Always available, whatever else a service offers. | The quickest path, and the fallback when nothing else fits. |

A pasted token is checked against the provider before it is kept, so a wrong paste is caught here
rather than at the first clone. A paste from the wrong field — an OpenAI key into GitHub, say — is
refused on its shape before Perch asks anyone anything, and so is one that brought a line break or an
invisible character with it from the page it was copied off. Linear and Railway have no call that
proves a token, so theirs are kept unchecked and the row says "Checked when it is used".

**API base** is where the service lives, for anyone running it themselves: a GitHub Enterprise
Server, a GitLab of your own. An empty box means the public one. It is stored with the connection,
so every call Perch makes on it — the check above, a clone, a push, a pull request — goes there.

### Where its token goes with git

A workspace's connection is one credential that everybody in the workspace works through, and
anybody may name a repository. So its token goes with git to the hosts the connection is **for**,
and nowhere else (ADR-0200):

- the service's own hosts, as its connector lists them in `git_hosts` (github.com for GitHub);
- for a connection with an **API base** of its own, that host instead, with the same scheme and
  port. When the API is on `api.` in front of the forge's name, as in `api.octocorp.ghe.com`, the
  name without it counts too.

A clone, push, pull request or an agent bot's push for a repository anywhere else is a `422` that
names both hosts, before a token is minted; so is a connection to a service that hosts no
repositories. What the project's `repo_url` says makes no difference to where the token may go: a
push goes to whatever the checkout's `origin` is, and the runner checks that too, just before it
pushes.

**https and ssh addresses.** A token goes over https, so a clone on a connection needs the
repository's https address. After that the two are one repository: a project whose address is the ssh
one (cloned with the deploy key, say) can be pushed and have pull requests opened on a connection. When
`origin` in the checkout is the https one the push goes on the connection's token, and when it is the ssh one on
the workspace's [deploy key](./git.md#push-and-open-pr). Without a deploy key the refusal says what to do;
in the project's terminal, `git remote set-url origin https://github.com/you/nest.git` changes it.

A host name that only an ssh config knows, such as `git@github.com-work:you/nest.git`, is refused:
Perch cannot tell which host it stands for. Give the project the repository's https address instead,
with **Change address** in the [Git panel](./git.md#the-repositorys-address). To push such a project
on a connection as well, clone it again from that address: the runner sends a credential only to the
host it cloned from.

**A machine a member connected** (`perch runner connect`) is another host as well: what it is sent
is its owner's to read. It is given the token of its owner's own connections. A clone on the
workspace's connection, or with the workspace's deploy key, runs on the workspace's runner instead,
and a push from such a machine needs a connection of your own, or none, which pushes with that
machine's git sign-in. **Open PR** works there either way: Perch opens the pull request itself.

An API base or MCP server you type is fetched by Perch's api, from the api's own network, so on a
team instance it has to be a **public address** (ADR-0173): a URL whose host is, or resolves to,
loopback, a private range, link-local (the cloud metadata address among them), carrier-grade NAT
or an IPv6 form of any of those is refused with a `422` naming the field, before anything is
called or kept. Redirects are followed one hop at a time and each hop is checked the same way. In
laptop mode, where the network is your own, private addresses are allowed; an operator running a
team instance next to a self-hosted provider on a private network can allow them too with
`PERCH_OUTBOUND_ALLOW_PRIVATE=on`. A connector's own manifest endpoints are the operator's choice
and are not checked.

### Setting up a GitHub App

GitHub's remote MCP has no dynamic client registration, so an app is the way to give Perch a real
identity there. The Connections card gives you what GitHub's form asks for:

- **Callback URL** — `<your Perch>/api/connect/callback/github`, prefilled.
- **Webhook URL** and **Webhook secret** — choose the channel the app's cards should go to and
  press **Make webhook endpoint**. That makes an [inbound webhook](#inbound-webhooks) for GitHub
  (an admin's call, like every webhook), and the card shows its URL,
  `<your Perch>/hooks/github/<endpoint id>`, and its secret — **shown this once**, so paste both
  into the app's webhook settings straight away.

Create the app on GitHub with those, install it on the repositories you want, then paste its **App
ID**, its **private key**, and the **installation ID** into the card. Perch stores only the private
key; every token it uses is minted from that key for one call and expires within the hour.

### Signing in through an MCP server

This is the lane that needs nothing set up. Click Connect and Perch asks the provider's own MCP
server three questions, in the order the MCP authorization spec gives them:

1. **Which authorization server guards this?** The protected-resource document at
   `/.well-known/oauth-protected-resource/<path>` (RFC 9728). A server that publishes none is asked
   directly: its `401` names the document in `WWW-Authenticate`, which is what an implementation
   older than RFC 9728 gives you.
2. **Where are that server's endpoints?** `/.well-known/oauth-authorization-server` (RFC 8414),
   then OpenID Connect discovery, tried in both of the layouts the specs allow.
3. **Who are we, as a client?** In this order: an app somebody registered here (below), then this
   instance's own client metadata document when the server takes one (CIMD), then a client
   registered on the spot (RFC 7591). A server that offers none of the three leaves the paste lane,
   which every provider always has.

Each answer is held to its own standard before it is used. A protected-resource document that
names some other resource than the server asked about is passed over (RFC 9728 §3.3), whether it
was found at the well-known path or through a `401`'s pointer; an authorization server's document
whose `issuer` is not the one asked about is passed over (RFC 8414 §3.3); and one whose
authorization, token, registration or revocation endpoint is plain `http` anywhere but this machine
is passed over too, since a code, a token or a client secret would travel there.

Then it is an ordinary OAuth 2.1 round-trip: PKCE with `S256`, and a `resource` parameter naming
the MCP server the token is for, so a token minted for one server cannot be replayed at another
(RFC 8707). The access token and its refresh token go into the vault — and, for a client the server
registered on the spot, the secret it issued, which a refresh needs again; the card shows the lane
the connection was made on and nothing else. The connection's MCP server is the one the manifest
names, or the one you typed — never whatever a metadata document called itself.

**MCP server** is the same escape hatch **API base** is: leave it empty for the provider's public
server, fill it in for one you host yourself, or for an address the provider gives you for less.
Supabase has one for a single project that only reads, and it is the one to use for anything a bot is to
have on the workspace's behalf:

```
https://mcp.supabase.com/mcp?project_ref=<project>&read_only=true
```

Left empty, a Supabase connection can do in every project what the person who signed in can; Perch does
not narrow it by itself. The parameters stay on every call. When you paste a token instead, the same
box takes the same address.

### Finishing a sign-in

The provider sends you back to `/api/connect/callback/<provider>` with the state Perch gave you when
you pressed Connect. Perch finishes only for **the person who started it, in a browser signed in to
Perch as them**, and only on the provider it was started for (RFC 6749 §10.12). An authorize link
opened by somebody else — sent on, or pasted into the wrong window — is refused, and so is a
browser with no Perch session: the state is spent either way, the code is never traded, and nobody's
account is attached to a connection its owner did not start. So is somebody who has left the workspace
since they pressed Connect. A flow started from the SDK or the
CLI is finished the same way, in a browser signed in as you. The connection is recorded as made by
whoever started it.

A sign-in that comes to nothing says why on the page you come back to, in the provider's own word for it
(`invalid_client` is a client secret that is not right), and the instance's log has it too.

### Using your own app

**Use my own app** appears on both sign-in lanes. Register an OAuth app with the provider, give it
the callback URL shown in the card, and paste the client id — and the secret, if the provider issued
one, which is sealed in the vault like any other credential. Perch prefers that app over registering
one itself, which is what you want when the provider's dashboard is where your organisation's
audit trail lives.

The card shows the app that is registered and whether Perch holds a secret for it. Saving the same client
id again with the secret left empty keeps that secret; another client id starts without one. An admin
can remove the app: sign-ins made through it work until their token runs out, and are then made again.
Over REST: `GET`, `POST` and `DELETE …/oauth-clients`.

On the MCP lane the registered app is used only with **the provider's own MCP server** — the one
its manifest names. An MCP server somebody types in is somewhere the app was never registered, and
its metadata could name any token endpoint at all, so a sign-in through one uses this instance's
client metadata document or a client that server registers, never the workspace's app or its secret
(ADR-0173). Refreshes follow the same rule.

## Who may use a connection

Every row has **Who may use it**. A connection reaches nothing on its own; something has to be
granted it — a bot today, an automation later. **Limits** says what it may do there: which of the
provider's tools, which of them it asks a person about each time, and in which channels. They are listed
under each bot that has the connection, and changed in the same place.

One rule governs the interesting case. A connection that belongs to **you** may be granted to a bot
**the whole workspace can talk to**, or to anybody else's, only *on your behalf*: the grant carries that
flag, and the bot has the connection when you are the one who set it running. Anything else is
refused outright, with a 403 that says so. With a private bot of your own you may leave the flag off, and
then it has the connection on its schedules and webhooks too, but still not when somebody else in its channel asks
it. A connection the workspace owns has no such restriction — this is the rule that stops "ask the shared
bot to do it" from becoming a way to borrow somebody's login (spec §3.5, AGENTS.md §1.6).

A grant can also mark some of its tools **requires_permission** (spec §3.5). Those stay in the
bot's toolbox, but calling one parks the call and asks a person — a card in the thread and an item
in their inbox — and it runs only once somebody says yes. See
[Tools from an MCP server](bots.md#tools-from-an-mcp-server). When the connection is somebody's own,
only that person can say yes. A bot outside Perch calling over the
Bot API has nobody to ask, so such a tool is refused to it outright.

A grant can also name the **channels** it is for (`channels`, each a name or an id). The bot has
those tools when it is asked in one of them and nowhere else; the Bot API's `tools.call` names no
channel, so a grant limited to some does not cover it. Nothing but a bot is asked in a channel, so on any
other grant `channels` is a `422`.

Over REST, granting again changes what the body names and keeps the rest: a limit goes when it is sent
as `null`, not when it is left out. `GET …/connections/{id}/tools` has the names a grant can use.

Granting a connection the **workspace** owns, or taking such a grant away, is an admin's call
(`connections.admin`), like disconnecting it; a member grants only their own connections. Revoking
a grant names the connection it is on, and finds nothing on any other.

Taking a grant away takes effect on the next call: nothing is cached past the request that used it.

## Scope

A connection is personal by default: it is invisible to everyone else in the workspace, what is done
with it included, and no session but yours can use it. The audit log, which admins read, has it. When
you leave the workspace your own connections are removed from it and handed back to their providers, as
if you had disconnected each; the workspace's stay, whoever added them. An admin can connect on the workspace's behalf instead, which is what
a shared bot or an automation runs on (spec §3.5: anything shared runs on a service identity, never
on someone's personal login).

## What a connection can do today

- **Clone a project.** Choose a connection when cloning and Perch mints the token for that one
  clone. It is handed to the runner for the checkout and never written down.
- **Open a pull request.** `POST /api/workspaces/{ws}/projects/{p}/pull-request` pushes the branch
  and asks the provider to open the PR, both on the same short-lived credential. The Git panel's
  button for this arrives with task 1.20.
- **Give an agent its tools.** A connection whose provider has an MCP server becomes one itself, at
  `/mcp/{connectionId}`. Sessions you start reach it with a token of Perch's, never with yours —
  see [the MCP gateway](./mcp-gateway.md).

## This instance as an OAuth client

Perch publishes its client metadata document at `/.well-known/oauth-client-metadata.json`, and that
URL is the `client_id` it presents — the CIMD path that has been the MCP auth spec's primary
registration route since July 2026. Everything in the document is derived from `PERCH_PUBLIC_URL`,
so a self-hosted instance is correct without configuring anything. Perch declares no client secret,
because a self-hosted instance has none a provider could have issued it.

## Roles

| Action | owner | admin | member |
|---|---|---|---|
| See the connections you may use | ✅ | ✅ | ✅ |
| Connect and disconnect your own account | ✅ | ✅ | ✅ |
| Connect on the workspace's behalf | ✅ | ✅ | ❌ |
| Register an app with a provider | ✅ | ✅ | ❌ |
| Grant a connection you may use to a bot | ✅ | ✅ | ✅ |

## Whether it still works

| On the row | What it means | What to do |
|---|---|---|
| nothing | it worked the last time it was used | |
| **Not accepted** | the provider refused the credential | connect it again. A new session goes without it |
| **Has run out** | the sign-in expired, and there is nothing to renew it with | connect it again |
| **Could not be reached** | the provider was down, slow, or asked too often | nothing: it goes on being used |

A test, a tool call or a renewed token that works clears all of them. **Test** asks the place the credential is for: GitHub for an app's
installation, a sign-in's own MCP server for its tools, and otherwise the provider's API, in the way
that provider wants.

## Tokens that expire

A connection made through the **Sign in** lane usually comes with an access token that runs out in
an hour and a refresh token that does not. Perch swaps it **on use**: when a call is about to go out
on a connection that expires within the next minute, it asks the provider for a new one first, keeps
it, and makes the call with it. A connection nobody is using is left alone — there is no timer and
no queue to run (ADR-0127).

The refresh goes out on the same app the connection was made with: your own registered client where
there is one, else the client the provider issued through dynamic registration. If the provider
refuses — a refresh token revoked, an app deleted — the connection is marked **Not accepted** and
the call fails with that, rather than with whatever the provider says a moment later to a token it
has already rejected. If it cannot be asked, the old token is used for as long as it has left. A refresh
token is kept whenever the provider sends one, also by a provider that is not known to: GitHub sends one
to a GitHub App's client and none to an OAuth app's.

A connection made through **Sign in through its MCP server** refreshes the same way, at the token
endpoint discovery found when it was made, as the client it was made with — with the secret that
client was issued, sealed with the connection — and naming the same resource (ADR-0173).

One refresh runs at a time per connection: calls that arrive while it is out wait for its answer
rather than spending the same refresh token again, which a provider that rotates refresh tokens
would refuse. And a refusal is not taken at its word if what is stored changed while the refresh
was out — another api process refreshed first, spending the token this one used — in which case
its fresh token is used and the connection stays **Active**.

## Disconnecting

**Remove** hands the tokens back to the provider before Perch forgets them (spec §3.5 "revoke
on disconnect"; ADR-0173):

- a connection made through **Sign in through its MCP server** is revoked at the RFC 7009 endpoint
  its authorization server names — the refresh token, which ends the whole grant;
- a GitHub connection made through **Sign in** deletes its grant through GitHub's API
  (`DELETE /applications/{client_id}/grant`), as the app you registered. That ends every token you gave
  the app, so while another sign-in to the same account is kept here, only this one's token is deleted;
- other providers' manifests name no revocation endpoint, and a pasted token or an app installation
  is yours to revoke where you made it.

Handing back is best effort: a provider that is down or refuses is logged, and the connection is
removed from Perch either way.

## Connectors

A connector is a directory with a `manifest.yaml`: the lanes it offers, its API base, the token
prefixes a paste should have, the call that proves a connection works, its MCP server, its OAuth
endpoints, and how it signs a webhook. Nothing about it is code.

Seventeen ship today — the whole §5.5 seed list:

| Connector | Lanes | MCP server |
|---|---|---|
| **GitHub** | Install an app, Sign in, Paste a token | `https://api.githubcopilot.com/mcp/` |
| **Vercel** | Sign in through its MCP server, Paste a token | `https://mcp.vercel.com` |
| **Supabase** | Sign in through its MCP server, Paste a token | `https://mcp.supabase.com/mcp` |
| **Clerk** | Sign in through its MCP server, Paste a token | `https://mcp.clerk.com/mcp` |
| **Slack** | Sign in, Paste a token | — |
| **Stripe** | Paste a restricted key | — |
| **Linear** | Sign in, Paste a token | — |
| **Notion** | Sign in, Paste a token | — |
| **Sentry** | Paste an org auth token | — |
| **Discord** | Sign in, Paste a bot token | — |
| **Google Workspace** | Sign in, Paste a token | — |
| **Jira** | Sign in, Paste a token | — |
| **Cloudflare** | Paste a scoped API token | — |
| **Railway** | Paste a token | — |
| **Netlify** | Sign in, Paste a token | — |
| **HeyGen** | Paste an API key | — |
| **X** | Sign in, Paste a token | — |

Two of them have no Test connection: Linear and Railway are GraphQL over POST, so there is no call
that proves a token without making a request that does something. Their manifests say so by having
no `test_path`, nothing is called, and `perch connectors check` says it out loud.

What the manifests say follows the providers' documentation. No sign-in or token has been tried against
the real Jira, Notion, Discord, Slack or Linear from here, so tell us when one of them wants it otherwise.

### Adding one

Two ways, and neither is a code change:

- **In this repo**, for a connector you want everyone to have: add `connectors/<id>/manifest.yaml`,
  add the id to `connectors/src/index.ts`, and it ships with the build.
- **On your instance**, for one that is yours: point `PERCH_CONNECTORS_DIR` at a directory of
  `<id>/manifest.yaml` files. Perch reads it at boot, and a file there with the id of a built-in
  connector replaces it — which is how you correct one without waiting for a release. An unreadable
  file is logged and skipped; it never stops the instance coming up.

Either way, check it first:

```
perch connectors check ./connectors      # or a single manifest.yaml
```

This is the manifest harness. It parses the file, then exercises what it claims: a delivery signed
by its own webhook scheme must verify, the same delivery with one byte changed must not, and
somebody else's secret must not. It also says when a lane does not add up — an `mcp_oauth` lane with
no MCP server, a paste lane with no `test_path`, a provider that signs nothing at all. Errors mean
Perch would not work with the file and exit 1; warnings mean somebody should look. A note says what a
connection made with it is no use for: a manifest without `git_hosts` is not one for git, which is right
for most providers and wrong for a GitLab or a Gitea of your own. Every connector in this repo is put
through it in CI.

### What a manifest can say

Beyond the obvious fields:

| Field | For |
|---|---|
| `token_scheme` | how a pasted token goes out, when it is not `Bearer <token>`: `raw` for the token by itself (a Linear API key), `bot` for `Bot <token>` (Discord). What a sign-in gets is always a bearer |
| `test_path` | the call that proves a token works. Left out, nothing is called and the row has no Test |
| `ok_field` | the field of that call's answer that has to be `true`, for a provider that says no with a 200 — Slack's `ok` |
| `token_header` | a provider that wants it somewhere else entirely — HeyGen's `X-Api-Key` |
| `mcp_token_header`, `mcp_token_scheme` | an `mcp_url` whose server takes the token some other way than `Authorization: Bearer`, which is what MCP says and what it is sent otherwise. The two fields above are for the REST API alone: providers that want a bare key there often want a bearer here — Linear |
| `headers:` | headers every call needs — Notion refuses a request without `Notion-Version` |
| `oauth.authorize_params` | what a provider needs on its authorize URL beyond the standard parameters — Google's `access_type=offline`, Atlassian's `audience`, Notion's `owner`. The flow's own parameters (`state`, `redirect_uri`, `code_challenge`, …) are ignored here, so a manifest cannot redirect a person's code somewhere else |
| `webhook.timestamp_prefix` | a provider whose timestamp rides inside the signature header — Stripe's `t=<ts>,v1=<hex>` |
| `webhook.secret_from`, `webhook.secret_hint` | `provider` when the provider makes the signing secret itself, and where it shows it; `perch`, the default, when it takes one |
| `webhook.secret_encoding: base64`, `webhook.secret_prefix` | a secret that is the key in base64, behind a prefix that is not part of it — Clerk's `whsec_` |
| `webhook_signature: hmac_sha1` | a provider that still signs with SHA-1 — Vercel |
| `webhook.id_header`, `webhook.event_header` | where a delivery's id and event are, when they are in headers |
| `webhook.id_path`, `webhook.event_path` | the same in the body, as a dotted path or a list of them, best first — Stripe's `id` and `type` |
| `webhook.challenge` | the event that asks for a value back before anything else is sent, and where the value is — Slack's `url_verification` |
| `git_hosts` | where the provider's repositories are cloned from, as `host` or `host:port`: the only places a connection's token is given to git for. A forge of your own (GitLab, Gitea, Forgejo) needs it, `git_hosts: [gitlab.com]`; a provider without it is not one for git |
| `db.read_only_params` | query parameters that put the provider's MCP server in a read-only mode of its own, for the [database panel](./shipping.md#database) — Supabase's `read_only: "true"` |
| `account_field` | where the test call's answer says who the connection speaks as; a dotted path, for a provider that wraps it — Cloudflare's `result.id`, X's `data.username`, Vercel's `user.username` |

`api_base` and `mcp_url` can be overridden per connection, which is how a self-hosted Sentry or
GitLab uses the same manifest as the hosted one. For a connector that has `git_hosts`, an `api_base` of a
connection's own also says where its repositories are, in place of those hosts. It does not make a git
host of a connector that has none.

## Inbound webhooks

A provider can tell Perch when something happens. An admin makes an endpoint in **Settings → Incoming
webhooks**, which also lists the ones there are and removes them, or over REST:

```
POST /api/workspaces/{ws}/webhooks  {provider, name, channel_id, connection_id?, key?}
→ {webhook: {…, url}, secret}
```

A `connection_id` names a connection you may use in this workspace — a shared one, or your own
personal one; anything else is `404` and nothing is made. The channel is one you can open that is not
archived.

The answer carries the URL to paste into the provider. Deliveries are checked against a secret, and who
makes that secret is the provider's doing (ADR-0221):

- **Perch does** for GitHub, Jira, Netlify, Cloudflare and Google: `secret` is it, **shown exactly
  once**, to paste into the provider's own "secret" field. Sending a `key` for one of these is refused.
- **The provider does** for the others, and has nowhere to paste one of Perch's: send its secret as
  `key`, as the provider shows it. It is kept encrypted, and `secret` in the answer is null.

| Provider | Its secret | Header | Signed |
|---|---|---|---|
| GitHub | Perch's | `X-Hub-Signature-256: sha256=<hex>` | the raw body |
| Jira | Perch's | `x-hub-signature: sha256=<hex>` | the raw body |
| Netlify | Perch's | `x-webhook-signature: <JWS>` | an HS256 JWT carrying the body's SHA-256 |
| Clerk (Svix) | the endpoint's Signing Secret, `whsec_…` | `svix-signature: v1,<base64>` | `<id>.<timestamp>.<body>`, within five minutes |
| Stripe | the endpoint's Signing secret, `whsec_…` | `stripe-signature: t=<ts>,v1=<hex>` | `<timestamp>.<body>`, within five minutes |
| Slack | the app's Signing Secret | `x-slack-signature: v0=<hex>` | `v0:<timestamp>:<body>`, within five minutes |
| Vercel | shown once when the webhook is made | `x-vercel-signature: <hex>` | the raw body, with SHA-1 |
| Linear | the webhook's Signing secret | `linear-signature: <hex>` | the raw body |
| Sentry | the integration's Client Secret | `sentry-hook-signature: <hex>` | the raw body |
| HeyGen | in the answer to adding the endpoint | `signature: <hex>` | the raw body |
| Discord | the application's Public Key | `x-signature-ed25519: <hex>` | `<timestamp><body>`, within five minutes |

Slack asks a new Request URL to send a `challenge` back, and Perch does once the signature of the
question checks out. X asks for something else first, a signature over a value of its choosing, which
Perch does not answer: its manifest describes its signatures, but X will not register the URL.

An endpoint made for one of the providers with a secret of its own before Perch took it has never
verified a delivery: remove it and make it again with the `key`.

**Two providers send the secret back rather than signing.** Cloudflare puts it in `cf-webhook-auth`
and Google's push notifications put it in `X-Goog-Channel-Token`. Perch checks it in constant time,
so a delivery proves **who sent it and not what they sent** — `perch connectors check` warns about
exactly that, and it is why a Cloudflare endpoint's URL still deserves to be treated as a secret.

Three providers sign nothing at all: Notion verifies with a token you copy when the subscription is
made rather than with an HMAC, Railway posts its webhooks unsigned, and Supabase's webhooks are
Postgres triggers with whatever headers you give them. Their manifests say `webhook_signature: none`,
which Perch takes literally: **the endpoint's only protection is that its URL is unguessable**, so
treat it like a password, and prefer a connector that signs where you have the choice.

`POST /hooks/{provider}/{id}` is the only unauthenticated write in Perch: the signature is the
authentication. A delivery that is unsigned, signed with something else, signed over a different
body, or too old is a `403` and nothing is posted. An endpoint that is not there is a `404` whatever
it was signed with, and the wrong provider on the right id is the same answer. The body is read only for
an endpoint that is there, and no further than a megabyte. A delivery for a channel that has been
archived is a `409`, so the provider's own page shows that nobody takes them any more.

A delivery that passes becomes a **card in the channel** the endpoint was wired to: what happened,
who did it, and a link. The event's name comes from a header or, for Stripe, Slack, Clerk, Vercel and
others, from the body, as the manifest says. GitHub's form encoding is read as its JSON is. The same
delivery twice is one card — a provider that never heard the `200` sends again, and that is not news. A
provider that names no delivery id gets the same protection from a hash of what it sent. Perch
remembers a delivery for thirty days.

Endpoints made and removed, deliveries, and refusals are in the [audit log](audit.md). One endpoint's
refusals are in it once every ten minutes at most, since anybody who has its address can cause them; the
server's own log has each.

And a bot can be waiting for it. A `webhook` trigger fires on a delivery in a channel the bot is in:

```yaml
triggers:
  - on: webhook            # anything
  - on: webhook
    match: github          # only GitHub
  - on: webhook
    match: github:push     # only a push
  - on: webhook
    match: stripe:invoice.payment_failed
```

What follows the first colon is the event as the provider calls it. Jira's own names begin with `jira:`, so
`jira:issue_updated` is enough for those.

The bot answers in the card's own thread, so what it says sits under what happened. It is shown the card
and the body of the delivery, marked as data and cut to a sensible size; a bot that is code gets the body
as an object ([what a bot is told](bots.md#what-a-bot-is-told-and-what-it-is-not)).

That trigger is the only thing about a card that sets a bot off. A card's words are the provider's,
and often somebody else's before that, such as a commit message from outside the team, so a handle or
a keyword in them asks nothing of anybody: no bot is mentioned by a card, and no person is either.
When a card is part of what a model is shown, it is marked as data somebody else wrote (ADR-0198).

## Outbound webhooks

The other way round, Perch posts a workspace's events to an address of yours (ADR-0221). An admin makes
one over REST; there is no page for it.

```
GET    /api/workspaces/{ws}/webhooks/outbound
POST   /api/workspaces/{ws}/webhooks/outbound        {url, events}  → {webhook, secret}
PATCH  /api/workspaces/{ws}/webhooks/outbound/{id}   {enabled}
DELETE /api/workspaces/{ws}/webhooks/outbound/{id}
```

`events` is any of `work_item.created|updated|state_changed|assigned`,
`intake.received|accepted|declined`, `session.created|status`, `merge.landed|failed`, `race.decided`,
`project.created|updated|deleted`, `member.added|removed|role_changed`, `connection.failed`,
`budget.warning|exceeded` and `policy.violation`. They are the ones every member can hear on
`/api/ws`: what is said in a channel is not among them, and a bot on the
[Bot API](bot-api.md) hears that, in the channels it is in. A session that ended is `session.status`
with `status` `ended` or `error`. `connection.failed` is one of the workspace's own connections that its
provider refuses, or that ran out and cannot be renewed: it is sent once, when that is found out, and not
for a provider that is only down. What becomes of somebody's own connection is that person's alone.

```json
{ "id": "…", "type": "work_item.state_changed", "ts": "…", "workspace_id": "…",
  "data": { "workspaceId": "…", "projectId": "…", "workItemId": "…", "state": "done", "previousState": "in_review" } }
```

`data` is the event as `/api/ws` carries it: ids, and what became of them. Read the rest over REST.

**Signed** the way [Standard Webhooks](https://www.standardwebhooks.com) says, so its libraries check
it: `webhook-id`, `webhook-timestamp`, and `webhook-signature: v1,<base64>`, an HMAC-SHA256 over
`<id>.<timestamp>.<body>` with the bytes behind `whsec_` in the secret, which is shown once.

**Tried again** when the answer is not a 2xx within ten seconds, for about an hour, further and further
apart. Every try has the same `webhook-id`, so that is what to know a repeat by; order is not promised. A
redirect counts as a failure and is not followed. An endpoint is switched off when five events in a row
could not be delivered, when a thousand are waiting for it, or when it answers `410`; `enabled` and
`last_error` in the list say so, and `PATCH {enabled: true}` starts it again, with what happens from then on:
what was waiting when it went off is dropped. One that cannot be reached at all is left alone for a minute at
a time, so that it does not hold up the others. `webhook.delivered` and
`webhook.failed` are in the audit log with the endpoint's origin, never its whole address.

**Where to**: a public address over https. In laptop mode, or with `PERCH_OUTBOUND_ALLOW_PRIVATE=on`,
one on your own network is allowed too.

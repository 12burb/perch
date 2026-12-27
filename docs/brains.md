# Brains: the models a workspace runs on

A **brain** is a name over a model: "Cloud" might be `gpt-5.1` on OpenAI, "Local" might be
`qwen3-coder` on the Ollama running on your laptop. A session picks a brain, and the engine it
starts gets exactly what that brain needs — nothing more (spec §3.4, §3.6 lane A; task 1.15,
ADR-0081).

Perch is open source and has no paid plan of its own (ADR-0064): every model you run here is one
you brought — a key you pay the provider for, a subscription an engine is already logged in to, or
a model on your own hardware.

## Where it lives

Workspace settings → **Brains**. Two lists:

- **Credentials** — the keys and endpoints the workspace can reach. Each row shows the provider,
  your label, a hint (`sk…4f2a`) or the base URL, and who can use it. **Test** asks the provider for
  its model list; **Remove** says which brains pointed at it.
- **Brains** — the named models. Each is a provider, a model id, and (optionally) a credential.
  One may be the workspace's **default for code**, which is what a session uses when you don't pick;
  another its **default for chat**, and another its **default for embedding**, which is what the
  codebase index and what bots remember use.

## Credentials

| | |
|---|---|
| **Kind** | An **API key** (OpenAI, Anthropic, Google, Groq, Mistral, xAI, OpenRouter) or an **endpoint** (Ollama, or any OpenAI-compatible base URL under "OpenAI-compatible endpoint"). |
| **Scope** | *Only me* — a personal key, invisible to everyone else in the workspace, in the list and to any session, bot or virtual key but yours. *Everyone in the workspace* — a shared key; adding or removing one is an admin's call. |
| **Key** | Required for an API key. An endpoint may have one too, when it asks for it (LiteLLM, vLLM behind a proxy). |
| **Base URL** | Optional for a key (it overrides the provider's default, which is how you point at a proxy or a gateway), required for an endpoint that has no default. |

A base URL you type is where the api itself sends every call on that credential, so on a team
instance it has to be a **public address** (ADR-0173): one that is, or resolves to, loopback, a
private range, link-local or carrier-grade NAT is refused with a `422` when the credential is added,
and every call made with it — the model list (**Test**), a chat, an embedding — goes through the same
checks again, redirects included. The provider's own default and a
`PERCH_OLLAMA_URL` are the operator's, not a member's, and are exempt — so the instance's Ollama
still works. In laptop mode private addresses are allowed; a team instance whose models live on a
private network can allow them with `PERCH_OUTBOUND_ALLOW_PRIVATE=on`. A redirect to another host is
followed without the key, in whichever header the provider takes it.

The key is typed once. It is encrypted with the instance vault before it touches the database and
never comes back: the API answers with a hint, which is enough to tell two keys apart and useless
to anyone who reads it. No route, transcript, bus event, or log line carries a key
(AGENTS.md §1.6).

### Removing a credential

**Remove** takes the key out of the vault at once. The brains that ran on it stay in the list, marked
*Its credential was removed*, and run nowhere: a session, a bot, a `/v1` call and the codebase index
are all refused with that reason, instead of going on with the engine's own login or at the provider's
public address. Remove such a brain and add it again on another credential.

### Ollama, in one click

When you open Brains, Perch asks `PERCH_OLLAMA_URL` and then `http://127.0.0.1:11434/v1` whether
anything is listening. If something answers, the page says so and offers to add it — no typing. The
compose file sets that variable to the Ollama of its `local` profile ([deploy.md](deploy.md)).

## Brains (model profiles)

Add one with a name, a credential, and a model. The model box lists what the credential's provider
actually reports (that list is the same call as **Test**), and you can type an id it doesn't list.
Leave the credential as **The engine's own login** for lane B and C models: a Claude Code or Codex
subscription the engine is already signed in to, which Perch never sees, never proxies, and never
shares (spec §3.6). The model id is then what that engine calls it: `claude-sonnet-5-5` for Claude,
`gpt-5.5` for Codex, `anthropic/claude-sonnet-5` for OpenCode.

**Default for** names what a brain is the workspace's default for: **Code** is what new sessions
use, **Chat** is what a bot falls back to, and **Embedding** is what the codebase index embeds with,
and what bots [remember](bots.md#the-spec).
Only one brain per workspace holds each title; giving it to another takes it from the first, and the
buttons on each row move a title without retyping anything.

Embedding is the one that is optional in a way the others are not: it buys the half of `@codebase`
that finds a thing by what it does rather than by its name
([`repo-intelligence.md`](repo-intelligence.md)), and without it the codebase index still exists and
still cites the right file, on Postgres full-text search alone. Any OpenAI-compatible embedding model
works, including one on a laptop's Ollama, and so do Google's, over the OpenAI-compatible path Google
has beside its own API; Perch brings every vector to 1024 dimensions so the column means the same
thing whichever provider filled it.

## Starting a session on a brain

Code mode → Sessions → **New session**. The form has a **Brain** picker; leave it on *The workspace
default* to use the default-for-code brain, or pick *The engine's own choice* to leave the model to the
engine. What the engine receives is just the environment that brain needs, set on the agent process and
on nothing else:

| Credential | Variables |
|---|---|
| OpenAI, or an endpoint of your own | `OPENAI_API_KEY` when it has a key, `OPENAI_BASE_URL` |
| Anthropic | `ANTHROPIC_API_KEY`, and `ANTHROPIC_BASE_URL` when you gave one |
| Google | `GEMINI_API_KEY`, and `GOOGLE_GEMINI_BASE_URL` when you gave one |
| Ollama | `OLLAMA_HOST` when you gave an address, `OLLAMA_API_KEY` when it has a key |
| The others | their own `…_API_KEY`, and `OPENAI_BASE_URL` when you gave one |

The session runs on that model or is refused: see
[which model a session runs on](sessions.md#which-model-a-session-runs-on-task-115). Ollama and an
endpoint of your own run on `opencode`; Codex runs on an endpoint that speaks OpenAI's Responses API. A brain whose credential is yours alone
cannot be used by anyone else's session, even if the brain itself is visible to them.

## What Perch asks a provider

Only `GET {base}/models`, and only when you press Test or open a model picker. Perch ships no model
table: the list you see is the provider's own, so it is never out of date (ADR-0081). Anthropic and
Google do not publish that shape, so their model ids are typed rather than picked.

## Environment

| Variable | Does |
|---|---|
| `PERCH_OLLAMA_URL` | An extra place to look for a local Ollama, tried before the default port. Comma-separated for several. |
| `PERCH_OUTBOUND_ALLOW_PRIVATE` | Whether a base URL a member types may be a private, loopback or link-local address. On in laptop mode, off in team mode (ADR-0173). |

## Roles

| Action | owner | admin | member |
|---|---|---|---|
| See the brains and credentials you may use | ✅ | ✅ | ✅ |
| Add or remove a personal credential | ✅ | ✅ | ✅ |
| Add or remove a workspace credential | ✅ | ✅ | ❌ |
| Add, remove, or promote a brain | ✅ | ✅ | ❌ |

## The gateway at `/v1`

Anything that can talk to OpenAI can talk to a Perch. Point a client at your instance, use a
virtual key where the API key goes, and name a brain where the model goes:

```python
from openai import OpenAI

client = OpenAI(base_url="https://perch.example.com/v1", api_key="pk_…")
client.chat.completions.create(model="chat", messages=[{"role": "user", "content": "hello"}])
```

Three endpoints: `POST /v1/chat/completions` (streamed and not), `GET /v1/models`, and
`POST /v1/embeddings`. `model` is a brain's name, or `provider/model_id`, or the bare model id —
whichever the caller has configured — as long as the key may name it. A brain on a personal credential
the key does not reach is not in its list, and an id that names two brains means the one it can use.

The credential never leaves the server. That is the whole point: a script, a cron job, Hermes or
OpenCode-as-a-custom-provider gets an answer, and the workspace's key stays in the vault.

Every answer carries what it cost:

| Header | What it says |
|---|---|
| `Perch-Provider` | who actually answered — which matters when a fallback did |
| `Perch-Input-Tokens`, `Perch-Output-Tokens` | what the provider reported |
| `Perch-Usage` | `estimated`, when the provider reported nothing and the two above are Perch's estimate; otherwise absent |
| `Perch-Cost-Usd` | what that came to, from the price table |
| `Perch-Budget-Remaining` | what is left of the tightest budget above this key, when there is one |

A streamed answer cannot carry its cost in a header — the headers are gone before the last token
is — so the usage rides in the final chunk, the way OpenAI's `stream_options.include_usage` does, with
`"estimated": true` in it where that is what it is.

`finish_reason` is the provider's: `length` when the answer was cut off by `max_tokens`,
`content_filter` when it was withheld, `stop` otherwise. A stream that breaks in the middle ends with an
`{"error": …}` chunk and has neither a `finish_reason` nor `[DONE]`, so half an answer cannot be taken for
a whole one.

Errors are OpenAI's shape rather than Perch's (`{"error": {"message", "type", "code", "param"}}`),
because a client library parses them: `401 invalid_api_key`, `404 model_not_found`,
`402 budget_exceeded`, `502 upstream_failed`, and `400 unsupported_parameter` with the field's name in
`param` for what Perch cannot pass on yet: a message part that is not text (an image, audio), a
`response_format` other than `text`, and `n` above 1.

## Virtual keys

```
POST   /api/workspaces/{ws}/virtual-keys  {name, subject_type, subject_id?, budget?, models?, expires_at?}
→ {key: "pk_…", virtual_key: {…}}
GET    /api/workspaces/{ws}/virtual-keys
DELETE /api/workspaces/{ws}/virtual-keys/{id}
```

Minting one is an admin's act, and the key is **shown exactly once** — the row keeps a hash and the
first few characters so a list can tell two keys apart. A key speaks as somebody: a person, a bot,
a runner, or nobody in particular (`external`), which decides whose budgets it spends from and whose
name is on the ledger. Every key uses the workspace's credentials. **A person's own credentials are
reached only by a key that person minted for themselves**: an admin can mint one in somebody else's
name, and what it spends is filed under them, but it does not reach their personal keys (ADR-0206).

A key is shown once, so what would make every call with it fail is refused when it is minted, with a
`422`: a person who is not a member, a bot or runner that is not in this workspace, a `subject_id` on an
`external` key, or a name in `models` that is no brain here.

A key for a person, a bot or a runner answers for as long as they are in the workspace, and is a
`401` like any unknown key once they are not (ADR-0199). One for nobody in particular ends when it is
revoked or runs out, and not before.

`models` narrows a key to some of the workspace's brains; empty means all of them. `budget` is
`{limit_usd, period}` over a day, a month, or the key's whole life, counted from the ledger. A key
that has spent it is refused with `402` before any provider is called. Revoking is a one-way door,
and what the key spent stays in the ledger.

## Fallback chains

A brain can name others to try when its provider will not answer:

```
POST /api/workspaces/{ws}/model-profiles  {name: "flaky", …, fallbacks: ["chat"]}
```

The gateway walks the chain in order and answers with whichever one spoke, saying so in
`Perch-Provider`. A fallback the key may not name is skipped rather than refused: a chain is a
preference, not a promise about somebody else's key. When nobody in it will answer, that is a `502` with
the last one's reason.

A streamed request does the same until the first words arrive: nothing is sent to the client before then.
Once some of an answer has been sent, a failure ends it rather than starting over somewhere else.

## The ledger

Every model call Perch makes writes a row in `usage_events`: the workspace, who made it, which key,
the provider and model, the tokens (with how many of them came from the provider's cache), and what it
cost. That is `/v1`, chat and embeddings, a bot's runs and what it embeds to remember it, and embedding a repository for `@codebase`.
What a bot spent has its owner on it as well. `usage.recorded` goes out on the bus with the same facts. Budgets are counted from it, and the usage
dashboard is drawn from it.

**What was used is recorded however the call ended** (ADR-0206): finished, broken off in the middle,
stopped by a person, or given up for the next brain in a chain. One the provider refused used nothing
and has no row. Perch asks every provider to report the usage of a stream. For an endpoint that does
not say, and for the part of an answer that was cut off before the count came, the tokens are estimated
at four characters each, and the answer, the event and the row (`estimated`) say that they are.

The price is from a small table in `packages/gateway`, with the lower rate a provider charges for cached
input where it has one. A model nobody has priced there costs nothing on paper, and so does anything on
an **Ollama** credential, whatever the model is called: it runs on your own hardware.

## Budgets

A ceiling for the workspace, for a person, or for a bot:

```
PUT    /api/workspaces/{ws}/budgets  {subject_type, subject_id?, limit_usd, period, warn_at?}
GET    /api/workspaces/{ws}/budgets
DELETE /api/workspaces/{ws}/budgets/{id}
```

`period` is `day`, `month` or `total`, counted from the ledger. `warn_at` is the fraction worth a
word before the limit is reached — 0.8 by default. `budget.warning` goes out on the bus when the spend
crosses it, and `budget.exceeded` when a call is refused: once each for a budget and its window, however
many calls come after, and again when the budget is changed. A bot that reaches the daily cap in its own
spec says so in the room each time it is asked, and on the bus once a day.

Every ceiling above a spender applies, and the tightest one wins: a bot inside its own budget is
still inside its owner's, and both are inside the workspace's. So a person's budget counts what their
bots spend as well as what they spend themselves, and goes on counting it when a bot is deleted, with what
its last answer was still spending then. What a budget stops is the **next** call, not the one in flight.
A bot's run sets aside what it may cost while it is going on, so runs that begin together do not all find
the budget unspent ([`bots.md`](bots.md#budgets-and-rate-limits)):

- a `/v1` request gets `402 budget_exceeded` before any provider is called;
- a bot says so in the thread where it was asked, because silence looks like a broken bot;
- indexing a repository goes on without vectors and says why, and a question is answered from the words.

A bot also has its own budget in its spec (`dailyUsd`, `perRunUsd`, `perThreadUsd`) and the
workspace's `policy.yaml` can cap that; those narrow a bot and never widen it.

## What it cost, on one screen

**Settings → Spending** draws the ledger: what the workspace has spent in the last 30 days, grouped by
model, by provider, by who, or by day, with the budgets and where each one stands underneath. The same
question over REST:

```
GET /api/workspaces/{ws}/usage?from&to&group_by=model|provider|actor|day|key
→ {group_by, total_usd, slices: [{key, calls, estimated_calls, input_tokens, output_tokens, cost_usd}], truncated}
```

A cost that rests on Perch's own count of the tokens is marked *estimated* there, or *partly estimated*
when only some of the calls behind it are (`estimated_calls`). Calls from before Perch wrote that down
are not marked.

The 200 most expensive slices come back, and `truncated` says when there were more. `total_usd` is
everything in the window either way, so it is the same whichever way it is grouped.

## Not here yet

Per-brain parameters (temperature and the rest) and tool policy have columns in the schema and
nothing reading them. `/v1` does not run tools for a caller — a request with `tools` is answered as
if it had none, and so are the settings it does not know, such as `seed`. Images, JSON mode and several
answers at once are refused by name. Coding sessions do not write to the ledger yet: an engine runs on
the provider's own credential and reports its own usage, which task 4.10's reliability work folds in.

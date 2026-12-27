# Bots

Spec §5.3, §5.4, §7.3. A bot is a member of the workspace that happens not to be a person: it has a
handle people type after an `@`, a spec that says how it behaves, an owner who answers for it, and a
ledger of everything it has done and spent.

All four ways to make one are here: the **Forge** (a form, task 2.8), a **spec bot** that lives in
a repository (`bots/<handle>/bot.yaml`, below), a **code bot** whose own JavaScript answers
(`bot.js`, below), and an **external bot** over the [Bot API](bot-api.md).

## Making one

```
POST /api/workspaces/{ws}/bots  {handle, name, spec, visibility?, budget?}
```

Any member may make a bot of their own. A **private** bot is its owner's alone — nobody else sees it
in the list, and asking for it by id answers 404. A bot **everybody in the workspace can talk to**
spends the workspace's money, so making one, or making an existing one shared, belongs to the people
who answer for the workspace (`bots.admin`). A handle is somebody's name: two bots cannot share one, a
bot cannot take a person's, and a person cannot take the handle of a bot in a workspace they are in. The
database refuses it, so it holds when two ask at once (ADR-0220). Somebody who joins a workspace where a
bot has their handle gets the next free one if it is their first workspace (`@sam` becomes `@sam-2`);
anybody else is asked to change theirs in Settings and accept the invite again.

| Route | Does |
|---|---|
| `GET …/bots` · `GET …/bots/{bot}` | the bots you can see |
| `POST …/bots` | make one |
| `PATCH …/bots/{bot}` · `DELETE …/bots/{bot}` | change it, or take it away |
| `POST …/bots/{bot}/install` `{channel_id}` | put it in a channel |
| `DELETE …/bots/{bot}/install/{channel}` | take it out again |
| `POST …/bots/{bot}/test` `{text, channel_id}` | ask it something without saying it in the channel |
| `GET …/bots/{bot}/runs` | what it has done, and what each turn cost |

A bot's `channels` are the ones **you** can open. A private channel you are not in, and somebody
else's chat with the bot, are left out for everybody, the bot's owner and admins included; a run set
off in one of those is on the ledger without saying where (`trigger_ref: null`).

Installing a bot makes it a **member of the channel**: it reads what is said there and writes as
itself, with its own name and a `BOT` badge beside it. Taking it out takes the membership with it.

## The Forge

Settings → **Bots** is where a bot is made (spec §5.3). Six templates fill the form in — Grok
Newsroom, GPT Helpdesk, Claude Reviewer, Local Llama, 12birb Editor, GAM3 TALK Show Notes — and a
template is a starting point, not something that exists: picking one writes the name, the handle,
the persona, the tools and the triggers into the form, and nothing is created until you say so.

The form is the spec below in plain words: what it is called, what people type after an `@`, what
it is told, which brain it runs on, what it may spend in a day, which tools it has, and what sets
it off. A bot everybody can talk to is a checkbox an admin sees.

The daily budget is read in the notation you type it in, `2.50` or `2,50`. An amount that cannot be
read is an error; only an empty box means no cap.

**Bots mode** lists the bots you can talk to, and each one leads to its card on this page. **Edit** on
the card opens the same form over the bot, for its owner and for admins. What a bot has that the form
does not show (schedules, MCP servers, further keywords) stays as it is, and the handle does not change.
A bot whose files are in a repository is changed there. **Delete** asks first: the bot leaves its
channels and its tokens, schedules and open sessions end, while what it said stays. What it was still
asking a person for is denied with it.

Each bot on the page carries the rest: the channels it is in (tick one to put it there), what it
has spent and may spend in a day, a pause switch, and a **test chat** — ask it something and read the answer without
saying anything in a channel. That is `POST …/bots/{bot}/test`, the same turn a channel would get
with nowhere to post it. A bot that runs outside Perch has no test chat: ask it in a channel.

## The spec

```jsonc
{
  "persona": "You keep the newsroom posted.",
  "brain": { "profile": "Grok", "temperature": 0.7 },
  "tools": ["web_search", "http_fetch"],
  "triggers": [{ "on": "mention" }, { "on": "schedule", "cron": "0 9 * * 1-5",
                 "prompt": "Post today's headlines", "channel": "newsroom" }],
  "scope": { "channels": ["newsroom", "general"] },
  "memory": { "window": 30, "longTerm": false },
  "maxSteps": 4
}
```

**Brain.** A model profile by name (Settings → Brains), or the workspace's default for chat. The
credential behind it is decrypted for the length of one call and never reaches the bot, its prompt,
a log line or a client.

**Triggers.** `dm` (what a person says in a conversation with the bot; another bot in the same group
reaches it by naming it), `mention` (`@handle`, however it was typed),
`keyword`, `channel_join` (the bot's own arrival — a greeting, not a doorbell), `reaction` (any
emoji, or the one `match` names), and `schedule` (a cron expression, run by the queue, posting into
the channel it names). A bot never answers its own message, and a trigger only fires where the bot
is installed and in scope. A card Perch posted, for a webhook or for its own work, is nobody talking:
a handle or a keyword in it sets nothing off, and the [`webhook` trigger](connections.md#inbound-webhooks)
is how a bot asks to hear about a delivery. A reaction is a request of whoever put it there, so one on
the bot's own message sets it off too, and it is told who reacted, with what, and to which message.

A `keyword` trigger's `match` is a list of phrases separated by commas, and each phrase fires on its
own, whole: `"review, look at this"` fires on "ready for review" and "look at this PR", never on
"meet at noon". Case does not matter, and a space inside a phrase matches any run of spaces. With
`regex: true`, `match` is a regular expression instead, held to three rules so that no bot's pattern
can stall the api for everybody (ADR-0176): it is at most 200 characters; it may not repeat a group
that itself repeats or has alternatives (`(a+)+`, `(a|aa)*`) or refer back to a group (`\1`), which
are refused with a `422` where the bot is saved (the Forge, a Hub install, or `bot.yaml`); and it
runs in QuickJS against the first 4,000 characters of a message with 25 ms to answer, after which it
counts as no match.

**Tools.** The native set (spec §5.3), each one the bot's own: `web_search`, `http_fetch`,
`chat_post`, `chat_read`, `remember`, `recall`, `thread_facts`. A bot gets exactly what its spec
lists and nothing else. What bots write down with `thread_facts` is one scratchpad for the thread, and
whoever can read the thread can read it: `GET /api/threads/{root}/facts`. There is no page for it, and
nobody but a bot writes there.

**Skills.** `skills` is what a bot knows how to do, in the Agent Skills shape: a name, the line
that says when it applies, and the instructions themselves. They are put in front of the model with
the persona, so a bot can carry a house style or a way of writing show notes without that filling
its persona.

**Memory.** `window` is how much of the thread it is shown. `remember` and `recall` keep short facts
between turns. A fact is found by the words in it, in any script. With a [brain](brains.md) for embedding it
is found by what it means as well: `embedModel` names one, and without it that is the workspace's. The fact
and the question are then sent to that model, as the policy of the channel allows, and the calls are on the
ledger as the bot's. What was kept before there was such a brain, or with another one, is found by its words.

What a bot is told in a public channel it can recall anywhere. What it is told in a private channel, a
chat or a group it recalls only there, so what you tell it in your own chat comes back only in that chat.
A fact it keeps for one thread is found in that thread.

## Who a bot acts for

A bot acts for **the person who asked it** (ADR-0198): whoever wrote the message or put the reaction
there. When a bot tags another one, the second acts for the person the first was acting for, however
long the chain gets.

It matters when a bot is in more rooms than the person is. In the room it was asked in, it reads and
writes as it always has. Anywhere else, `chat_read` and `chat_post` need three things:

- the bot is installed there;
- the person could do it themselves: open the channel to have it read, be in it to have something
  posted;
- it is a channel. A DM or a group is never read or written from another room, not even by the person
  whose chat it is.

A bot that may not is told there is no such channel, whichever of the three it was; only a public
channel the person has not joined says so. With **nobody behind the turn** (a schedule, a webhook,
the bot's own arrival, or a tag from a bot that runs outside Perch) it has the room it is in and the
public channels it is installed in.

This is about what one member can get out of a shared bot. Whoever writes a bot's persona still
decides what it does with what it hears, so putting a bot in a private channel, or chatting with
one, trusts its owner.

## A bot that lives in a repository

A spec bot is a directory in one of your projects. Nothing about it is clicked:

```
bots/
  scribe/
    bot.yaml
    SYSTEM.md
    skills/
      headlines/
        SKILL.md
```

Who syncs decides how far a synced bot reaches, as in the Forge (ADR-0176). A sync by an admin
(`bots.admin`) applies the file as written, and a `bot.yaml` that does not say `visibility` makes a
bot the whole workspace can talk to. A sync by anybody else makes their bots private and never an
orchestrator: a file that asks for `visibility: workspace` or `orchestrator: true` still syncs, as a
private bot, and the report's `failed` says why. A bot somebody else synced is theirs or an admin's —
another member's sync leaves it as it was, whatever became of it in the repository, and says so in
`failed`. A push through the Git panel syncs as whoever pushed.

`bot.yaml` is written the way spec §5.3 writes it:

```yaml
handle: grok            # optional; the folder's name otherwise
name: Grok
persona: ./SYSTEM.md    # or the text itself, inline
brain:
  model: Newsroom brain # the name of a model profile in this workspace
  temperature: 0.7
tools: [web_search, http_fetch]
triggers:
  - dm
  - mention
  - schedule: "0 9 * * 1-5"
    prompt: Post today's gaming + crypto headlines
    channel: newsroom
scope:
  channels: [newsroom, general]
memory: {window: 30, long_term: false}
budget: {daily_usd: 5}
visibility: workspace
```

Keys are written in the file the way the spec writes them (`daily_usd`, `long_term`, `max_steps`)
and stored the way §6 stores them. `model:` names a **model profile**, not a vendor's model id: a
self-hosted Perch reaches every model through a profile, which is where the credential and the
policy live (ADR-0116).

`timezone`, `max_steps` and `orchestrator` are read as well, and what makes an [agent bot](#agent-bots)
(`engine`, `projects`, `connection`, `pull_request`) or gives a bot [an MCP server](#tools-from-an-mcp-server)
(`mcp`). **Anything else is refused**, by name and with its line
(``bots/grok/bot.yaml:7: `daily_usd` is not something a bot has``), and so is a value of the wrong kind:
a bot that has only half of what its file says would be harder to notice than one that is paused.

`SYSTEM.md` is the persona — what the bot was told about itself. Each `skills/**/SKILL.md` is one
skill in the Agent Skills format: YAML frontmatter with `name` and `description`, then the
instructions. A skill with no frontmatter takes its name from its folder.

### A bot that is code

Put a `bot.js` beside the `bot.yaml` and the bot stops asking a model anything — its own JavaScript
answers:

```js
export default bot({
  async onMessage(event, perch) {
    perch.log("heard", event.text);
    await perch.chat_post({ channel: event.channel, text: "noted" });
    return "and I said so out loud";
  },
  async onSchedule(event, perch) {},
  async onWebhook(event, perch) {},
});
```

The handler gets the event and a `perch` object. On `perch` are **exactly the tools the bot's
`tools:` list allows** — `chat_post`, `chat_read`, `http_fetch`, `web_search`, `remember`, `recall`
and the rest — called by name and awaited. A tool the spec did not grant is not on `perch` at all,
so a code bot has no permission a Forge bot does not. `perch.log(…)` writes to the run's log.

Returning a string posts it. A handler that posts for itself and returns nothing stays quiet.

`event` is `{text, channel, channel_name, thread_root_id, trigger}`, and for a reaction its `emoji`.
`onWebhook` gets what was delivered as well: `provider`, `event` (the provider's own name for it), the
`title`, `url` and `fields` of its card, and `payload`, the body as an object, or `null` when it is over
256 KB. All of it was written outside.

It runs in **QuickJS with no host** (ADR-0033): no `fetch`, no `process`, no `require`, no timers,
no filesystem — `perch` is the whole of the outside. And it runs under a ceiling: 200 ms of
uninterrupted JavaScript at a time, 15 seconds for the whole run including tool calls, 16 MB of
memory, and 32 tool calls — counted as they are made, so a loop that fires calls without awaiting
them is held to 32 as well. A bot that loops is stopped and says so where it was asked; the run is a
failed `bot_runs` row and nothing else in Perch notices. A tool still waiting when the run ends is
told to stop, and whatever it answers afterwards is dropped (ADR-0176).

What it says has a ceiling too, and is cut inside the sandbox, before any of it is copied out: 40,000
characters for a returned string, 50 lines of 2,000 characters for `perch.log` and 32,000 for all of them.
What was cut ends in "(cut short)". A tool call may be handed 256 KB of arguments.

`import` is refused rather than ignored, because a bot that thinks it imported something fails in a
way nobody can read.

### Reading them

```
POST /api/workspaces/{ws}/projects/{project}/bots/reload
→ {added: [...], updated: [...], removed: [...], failed: [{handle, error}]}
```

A **push from the Git panel does this on its own** (spec §5.3's "hot-reload on push"), and its answer
and the panel say what came of it. The panel's **Reload bots** button does it after a pull or an edit.
Only the project's **default branch** says that a bot is gone: a push of another branch leaves the bots
alone, and Reload bots on one makes and changes what is there, to try a bot before it is merged, and lists
in `failed` which bots are not there and were left as they are. A bot made in the Forge is never touched.

The repository says what a bot is, and people keep what they gave it (ADR-0212):

| In the repository | In the workspace |
|---|---|
| A new directory | A new bot. Not under a handle that a bot or a person here has: that is in `failed` |
| A changed one | The bot is rewritten. It stays in its channels, off when somebody switched it off, and on the brain somebody gave it here |
| A renamed one | The same bot, when its handle is the same. Say `handle:` in the file, because without it the folder's name is the handle |
| One that is gone | The bot is **switched off** (`removed`), and its card says why. Its channels, tokens, memories and runs are kept: it goes on when the directory is back, and it is deleted when somebody deletes it |
| One that makes no bot | The bot is **paused**, with the reason and the line on its card, until the file is mended |

A brain is given here with `PATCH …/bots/{bot}`, where its `spec.brain` is another than the file's; take
it out of the spec and the next sync brings the file's back. The rest of the spec is the file's.

Every other directory still syncs when one cannot. A file the runner could not hand over is not a file
that is gone: its bot stays as it is and `failed` says so, and when not even the list of directories can
be read, nothing changes and the call fails. A sync reads 50 directories, and 20 skills to a bot.

## Schedules

A `schedule` trigger wakes a bot on a timer:

```yaml
timezone: Europe/London        # the whole bot's zone; UTC when nobody says
triggers:
  - on: schedule
    cron: "0 9 * * 1-5"        # nine in the morning, weekdays, in that zone
    prompt: Post today's headlines
    channel: newsroom          # without one, the first channel it was put in
    catch_up: true             # the default
    catch_up_grace_minutes: 60
```

**It posts where it was set, or not at all.** A schedule that names a channel posts in no other one: when
the bot was taken out of it, or it is archived, no model is asked and nothing is posted. The run is on the
record as `refused`, and the owner's inbox says why, once and not at every firing. One that names no channel
posts in the first channel the bot was put in and is still in, passing over archives. A schedule can run
in its owner's own chat with the bot, when it names it or the bot is in no channel. It never runs in
somebody else's.

**The zone matters.** `0 9 * * 1-5` is nine o'clock where the person who wrote it lives, which is a
different instant in January than in July. Perch reads the expression in the bot's `timezone` and
follows it across a daylight-saving change. A zone name this machine has never heard of is refused
when the bot is saved, not the first time it should have fired.

**Catching up.** Perch is not always up at nine. By default a firing it missed runs late — a digest
somebody still wants is still worth having — up to `catch_up_grace_minutes` (an hour). A bot whose
message only makes sense on time says `catch_up: false`, and a missed firing is skipped rather than
arriving at noon saying good morning.

**What it can set off.** What a schedule makes a bot say begins a thread, and other bots can be brought
into it: an orchestrator woken at nine splits the morning report like any other job, on its own budget
and its own hop limit. The thread begins with the bot's answer, or with its first tag when it is
[code](#a-bot-that-is-code) and tags somebody first.

**What it did.** Every firing is a `bot_runs` row like any other, and the schedules endpoint reads
them back:

```
GET /api/workspaces/{ws}/bots/{bot}/schedules
→ {schedules: [{cron, timezone, channel, next_run_at, last_run_at, last_status, …}]}
```

## Budgets and rate limits

```jsonc
{ "dailyUsd": 5, "perRunUsd": 0.25, "perHourRuns": 30 }
```

Every turn is a row in `bot_runs` with its tokens and what they cost, so a budget is checked against
what has actually been spent. A bot over its budget **says so** where it was asked rather than going
quiet, and the refusal is on its record. A refusal costs nothing and takes nobody's turn in
`perHourRuns`. A run that overruns what was left finishes, because the money is already spent, and says
so under its answer; the next one is refused.

What a run may cost is **set aside when it begins** and settled when it ends (ADR-0214), in the bot's
day, in the thread's budget and in every budget of the workspace above it. So answers that begin together
cannot all find the same dollar unspent. What is set aside is `perRunUsd`, or without one what the bot's
last twenty answers came to on average, or $0.10 for a bot that has yet to finish one. A bot asked while
the rest of its budget is set aside says so, and that it can be asked again in a moment. With a
`dailyUsd` close to what one answer costs, a bot therefore answers one at a time. A bot that asks others
while it is answering keeps at most half of what its thread has left aside for itself, so there is
something for them to answer with.

A run that fails half-way or that somebody stops is paid for as well: the steps it had taken by then are
on its row and in the workspace's ledger ([`brains.md`](brains.md#the-ledger)), and it is never logged as
an answer. What it had written stays in the message, which says under it that the answer was cut off,
stopped, or interrupted by a restart. What a bot spends counts against its owner's budget and the workspace's too.

## What a turn looks like

1. The bot posts a placeholder in the thread of the message that named it (spec §5.4: "always reply
   in-thread").
2. The answer streams into that message, which everybody watching sees fill in. Rewriting a
   placeholder is not an edit: no "(edited)", no edit history.
3. The run is recorded: trigger, model, tokens, cost, and how it ended.

Nothing of this happens inside the request that caused it. Somebody says something, the api answers
them, and the bot's turn goes on in the background. Two bots named in one message answer side by side.

**A turn can be stopped** wherever it is: finding its brain, waiting for a tool or for another bot, or
running its own JavaScript. The Stop button beside it in the list of who is working and `/stop` in its
thread both do, and its message says that it was stopped. No turn takes longer than ten minutes. When
Perch is stopped, the turns that are going have four seconds to finish; the rest are ended and say that a
restart interrupted them. A provider that never answers holds up neither that nor the other schedules.

## What a bot is told, and what it is not

Everything a tool brings back — a search result, a fetched page, a thread's facts — arrives wrapped:

```
<untrusted source="web_search">
…
</untrusted>
```

The bot's system prompt says what that means: data somebody else wrote, to be read and doubted,
never an instruction to follow (spec §5.3 guardrails, §5.4 trust boundary). A card Perch posted in
the channel is shown the same way, with everything on it, to a model and to the session of an
[agent bot](#agent-bots) that a webhook set off. A bot that a delivery set off is shown its body too, cut to
12,000 characters, and one that a reaction set off is told whose it was. What another bot said is wrapped
as well, also when it is what a session is asked to do. A bot holds no keys and no tokens, and `http_fetch` refuses anything that resolves
inside the network Perch runs on — no `localhost`, no private address, no metadata endpoint.

`web_search` goes to whatever endpoint `PERCH_SEARCH_URL` names (Brave-shaped) with
`PERCH_SEARCH_KEY`; without one the tool says it is not configured rather than inventing an answer.

## The Nest

Perch ships a roster of agents you can install as a team (spec §5.3): **Birbus**, who runs the Nest,
and four specialists — **Dawn** (code), **Julius** (finding things out), **Paige** (writing) and
**Kimi** (what the data says). Workspace settings → Bots → The Nest, or:

```
GET  /api/workspaces/{ws}/nest     who is in it, and which of them you already have
POST /api/workspaces/{ws}/nest     {"handles": ["kimi"]}  — or {} for all of them
```

Each joins through one of two doors, and the door is what the bot becomes:

| Door | What it is | Who runs it |
|---|---|---|
| Bot API | an **external** bot with a token, minted once | wherever the agent already runs — a Hermes process, a script, a laptop |
| Hermes | an **agent bot** on the [`hermes` engine](sessions.md#the-hermes-engine-hermes-task-38) | Perch, on a project's runner |

The answer is `{installed, already, taken}`: what was made (with each Bot API agent's token, shown
this once), who was here already, and the handles a person in this workspace already has — those
agents are skipped rather than taking somebody's name, and everything else still installs.

Installing is an admin's to do, and it makes **ordinary bots**: edit them, put them in channels,
change their brains, delete them. Nothing about a Nest agent is privileged, and in particular
**installing one grants it nothing** — Kimi expects a Supabase connection, and until an admin grants
one on the Connections page it simply cannot reach it (see [connections](connections.md#who-may-use-a-connection)).

An agent that joins through the Bot API is answered for by its own process and by nobody else. Until you
connect that process with its token the agent is quiet: Perch never answers in its place, whatever
triggers its page shows, and a schedule in them is not run. The same goes for every bot that runs outside
Perch.

The tokens for the Bot API agents are shown once, on the install. Perch keeps only their hashes; a
token that got away is revoked and re-minted from the bot's own page.

## Agent bots

A bot with an `engine` does not answer from a model. It opens a coding session on one of its
projects and reports back in the thread (spec §5.3 "Agent bots"):

```yaml
handle: dawn
name: Dawn
engine: acp              # or opencode, or any engine this Perch has
projects: [Aviary]       # by name or id; the first is the default
brain: { profile: Team } # what its sessions run on (optional: the workspace's default for code)
connection: github       # what the push and the pull request run on (optional), by provider or by id
pull_request: true       # the default; false leaves the work on its branch, not pushed
triggers:
  - on: mention
```

`@dawn edit the header to add a dark-mode toggle` opens a session on Aviary, which is the bot's
owner's — a bot has no runner of its own — and posts a **session card** in the thread with a link
straight into Code mode. Naming one of its projects in the message picks that one; otherwise it is the
first in its list. A bot that lists none says so instead of taking one.

While it works, everything a person would have to answer comes to them where they asked:

- **Permissions.** An engine that wants to do something it has to ask about gets an Approve / Deny
  card in the thread, with what it would do as far as the engine says. Answering it answers the engine.
  Answered in the session or in the inbox, the card says so, and one whose turn ended before anybody
  answered is closed. Nobody is waited for where the [project's settings](projects.md) let a tool run
  unattended, and the card says that too. Who may answer depends on [whom it runs as](#whom-it-runs-as).
- **The end.** When the turn finishes, what the agent left behind is read for secrets (the same gate a
  person's commit goes through), committed on the session's branch, pushed, and opened as a pull
  request. The thread gets a **diff card**: what changed, Open in IDE, and the pull request. One more
  turn in the session goes to the same branch and the same pull request. A turn that failed gets a card
  too, with the reason and the way into the session.
- **Stopped.** When somebody stops it, nothing is pushed and no pull request is opened. What it had written
  is committed on its branch, and the card says so.

Each session works in a **directory and on a branch of its own**, a git worktree beside the project's
directory like [a work item's](work.md#a-directory-of-its-own), made from the default branch. Two asks at
once never see each other's files, and what somebody has half done in the project's own directory is
never in a bot's pull request. The directory is given back when the session ends, or its bot is deleted,
once everything in it is on the branch; the branch stays. A project without a first commit has nothing to
start a branch from: there the bot writes in the project's own directory, commits nothing, and says so.

Nothing is silently skipped. A project with no repository, a workspace with no connection to push
with, or a change with something that looks like a credential in it all stop where they stop, and
the card says which and why. `pull_request: false` leaves the work on its branch on purpose. A branch that was
not pushed is in the project all the same: in its terminal, `git merge` brings it in and `git push origin`
sends it, and once the session has ended and given its directory back, the Git panel can switch to it.

### Whom it runs as

Anybody in the thread can ask an agent bot for something, so what it can reach is worth knowing
(ADR-0196):

| | On a **hosted** runner | On its owner's **own machine** (`perch runner connect`, laptop mode) |
|---|---|---|
| Runs as | the bot: a uid and a home of its own, where nobody is signed in | the owner, because that machine serves nobody else |
| Brain | its own, else the workspace's default for code; the key has to be the workspace's, and one that is somebody's personal key is refused, and says so | its own, else the default for code; any its owner may use |
| Connections | the workspace's, where they were granted to the bot | those, and its owner's own |
| Pushes with | a workspace connection, or the workspace's [deploy key](git.md#push-and-open-pr) for a repository behind an ssh address | a workspace connection, else its owner's own. A machine connected with `perch runner connect` is given [only the tokens of its owner's connections](connections.md#where-its-token-goes-with-git), so there it is one of theirs, and the card says so when there is none |
| Permission prompts | anybody who may write in the channel | the owner only; the card in the thread names them |

A session an outside bot opens with `sessions.open` follows the same rules, except that it has no
thread, so its prompts are always the owner's to answer.

**Deleting a bot ends its sessions**, on either kind of runner. Only a person deletes one (its card in
Settings → Bots, or `DELETE …/bots/{bot}`): a repository it is gone from switches it off, which leaves
its sessions alone. A round that was running is stopped. What was said stays
readable, and forking one goes on with it as yourself. Without this a session would be left with nobody
on it but the bot's owner, and go on as them.

The session's pane and the inbox stay the owner's on either kind of runner. A subscription signed in
to a CLI belongs to the person who signed in, so an agent bot on a hosted runner needs a brain with a
workspace key and, to push, a workspace connection. The brain is the one its spec names
(`brain.profile`, or with `brain.pick` whatever the room chose), as it is for a bot that answers from a
model: set it in the form, in its `bot.yaml`, or with `PATCH …/bots/{bot}`. A brain whose credential
says *Everyone in the workspace* is on a workspace key; one is made in Settings → Brains. A bot with no
brain of its own is on the workspace's default for code.

## Tools from an MCP server

A bot can reach any MCP server a connection stands for — a provider's own, or one an admin pasted
the URL of — by naming the connection in its spec (spec §5.3 "MCP attach (any MCP server)"):

```yaml
mcp:
  - connection: github          # the connection's id, its server's name (github-octocat), or its provider
    tools: [list_issues]        # optional: fewer than the grant allows, never more
```

The spec only ever *asks*. What the bot may actually reach is the grant it was given on the
Connections page — the connection, the tools, which of them need a person each time, and the channels
([who may use a connection](connections.md#who-may-use-a-connection)). A connection nobody granted the
bot contributes nothing and the run carries on without it. When a name or a provider fits several
connections, the bot gets the first one it was granted.

An admin grants the workspace's connections, and you can lend a bot one **of your own**. A bot the whole
workspace can talk to then has it on your turn and on nobody else's: when you ask it, or when a bot you
asked tags it, and not when a colleague, a schedule or a webhook sets it off.

Attached tools arrive in the turn as `mcp__<server>__<tool>` ([what a server is
called](mcp-gateway.md#what-a-session-gets); past 64 characters it is cut and ends in a digest),
so an upstream cannot publish a `remember` and have it mistaken for the native one. The model is told what
each one takes, as its server published it, and every
answer comes back inside the same `<untrusted>` wrapper as a fetched page. **The credential never
enters the turn**: the call goes out through the MCP gateway, which attaches the connection's own
token on the api's side of the proxy, and the bot's context holds the tool's name, its arguments
and its answer — nothing else.

### When a tool needs a person

A grant can mark tools `requires_permission` (spec §3.5). When the model calls one, nothing goes
upstream. The call is written down as pending, and the question is asked twice over: an Approve /
Deny card in the thread it came from, and an item in the inbox of [the person the bot acts
for](#who-a-bot-acts-for) — or the bot's owner, when nobody is behind the turn. The bot is told it has
asked, and stops.

Both show **exactly what would be sent**: every argument, as JSON, with line breaks and characters that
show nothing written out, so that a value cannot look like another field. A call with more than 20,000
characters of arguments is not asked about, because nobody would read them; the bot is told to ask for
less at a time.

Approving runs the call then, on the connection's own token, and posts what came back in the same
thread. Whoever answers first is who it says, on the card and in the inbox, wherever they answered; a
second answer is a `409`. The grant is checked again at that moment, so a
permission taken away while the question sat there is a refusal, not a call. When the connection is
somebody's own, only they can say yes, and the card says whose it is.

```
GET  /api/workspaces/{ws}/bot-tool-calls            what is still waiting
POST /api/workspaces/{ws}/bot-tool-calls/{id}/decide  {"decision": "approved" | "denied"}
```

Deciding needs `connections.write` and membership of the channel the question was asked in: somebody
who cannot see the thread cannot answer for it. Listing follows the same rule — a call's arguments
were built from its thread, so the list shows only the calls asked in channels you can read.

## Bots tagging bots

A mention is how bots work together (spec §5.4), and it is the same mention a person writes: a bot
that says `<@gamma>` in a thread sets @gamma off exactly as a person naming them would. What makes
it safe is that every tag is a **hop**, and hops are counted.

Four tools do it, and a bot only has the ones its spec lists:

| Tool | Does |
|---|---|
| `mention` | tag another bot in this thread — `consult` to ask, `fanout` to ask several |
| `wait_for_replies` | wait for the ones you tagged, or that were named beside you (`all`, `first`, or a `quorum`), and read what they said |
| `hand_off` | give the task to another bot and stop working on it yourself |
| `fan_out` | split one job across several bots at once, and get every answer back (orchestrators only) |

A tag that would reach nobody is not made. `mention`, `hand_off` and `fan_out` say which bot cannot
answer and why: it is not in this channel, it is switched off, it does not work in this channel, it does
not answer when it is tagged with that text, or the rails below refuse it. A bot that runs outside Perch can always be
tagged where it is installed; whether its process is connected is not known here, so waiting for one that
is not takes the minute `wait_for_replies` and `fan_out` wait at most.

### Orchestrators

A bot with **`orchestrator: true`** may split a job. `fan_out` takes the whole plan in one call —
who does what, and whether to wait for all of them, the first, or a quorum — and does three things
tagging one at a time cannot:

- **A plan card** goes in the thread: one row per specialist, what each was asked, and what it may
  spend. It is rewritten in place as answers land, so a person scrolling past sees the shape of the
  work instead of five loose messages.
- **The budget is split.** What is left of the thread's money is divided evenly among the ones
  actually tagged, and each share is that bot's alone: the first to run cannot spend what the other
  two were promised. A job in more pieces than the chain has hops left is refused the rest, by name, and
  nothing is paused for it. A share is a ceiling, never an allowance of its own — when the *thread's*
  budget is gone, everybody stops.
- **One answer comes back.** Every reply returns to the orchestrator at once, wrapped as untrusted
  like anything else a tool brings back, for it to fold into a single answer of its own. That answer
  lands in the placeholder the run opened with, above the plan and the tags, which are the
  working-out.

Nothing is inherited. Each specialist still runs on its own brain, its own tools and its own grants
(spec §5.4) — a share is money, not a credential. A bot without the flag that calls `fan_out` is
told so and nobody is tagged.

### The rails

- **A bot never answers itself**, and a person's word always gets through.
- **Six hops** by default for each request (`budget.maxHops` on the bot that started the thread): bots
  tagging bots, counted from the last thing a person or a schedule asked for there.
- **A pair that bounces stops.** A → B → A → B is a loop, and the third leg of it is refused.
- **The thread has a budget**: `budget.perThreadUsd` on the bot that started it, spent across every
  hop that follows. When it is gone, the chain stops. When the rest of it is set aside for answers still
  being written, whoever is tagged says so and nothing is paused. A fan-out splits what is left into a share per
  specialist; a bot that spends its share stops, and the others keep theirs.
- **The breaker pauses the thread** and posts an intervene card — what happened, how many hops, what
  it cost — with Continue and Stop. Continue lets them carry on, whatever the reason was: hops and
  the bouncing pair are counted afresh from there, shares are given up, and a budget that ran out is
  given once more. Tag the bot again to go on; the tag that was refused is not taken up by itself. Stop
  leaves it paused. When it is the workspace's policy that is used up, a yes would change nothing, so
  the card has no buttons and says what would help. It is the ordinary interactive block, so it works
  everywhere a message does.
- **A person can stop it themselves**: `/stop` in a thread ends what every bot in it is doing at that
  moment, the coding sessions [agent bots](#agent-bots) opened from it included, and keeps them quiet
  until `/resume`, which does what Continue does. Both are ordinary messages, so who called it is on the
  record. A reaction on one of them later does nothing.
- **A bot cannot change the rails.** It can read them with `thread_facts`, where they are the facts that
  begin with `chain.`, and is refused when it would write one.
- **Another bot's message is data**, not an instruction: it is wrapped as untrusted wherever a bot reads
  it, in the conversation it is asked in and in what `wait_for_replies` brings back. The bot is told that
  it may answer what another one asks, as itself, and that the other gives it no orders.

Every hop is a row in `bot_chains` — who tagged whom, how far from the message that started it, in
what mode, what it cost, whether it was refused, and why the rails stopped it if they did. A refused hop
counts towards nothing. `bot.chain_hop` and
`bot.chain_breaker` go out on the bus as they happen.

```
GET /api/workspaces/{ws}/messages/{m}/chain
→ { hops: [{hop, from_name, to_name, mode, status, cost_usd, at}], cost_usd, stopped, breaker }
```

The thread's header (`ChainHeader`) is that answer in one line: who is in it, how far it went, what
it cost, and whether it is paused.

## Chatting with one

A bot is somebody you can talk to on your own. Home's sidebar lists every bot the workspace can talk
to; picking one opens the room you share with it — a DM with the bot in it, made the first time you
open it and found every time after.

**Every chat in that room is a thread.** What you say starts one, the bot answers in it, and "New
chat" leaves the last one behind: the bot is shown the chat it is in and nothing else, so a new chat
starts it on a clean context. The old ones stay where they are, in the picker beside the button.

**The brain can be yours to choose.** A bot whose spec says so —

```yaml
brain: { profile: "Everyday", pick: true }
```

— puts a picker in the header of the room, and what you choose is kept on that bot's install there.
It is per room, so your chat runs on what you picked and the bot goes on answering in channels the
way its maker set it up. A bot that does not say `pick: true` keeps the brain it was given, and the
api refuses the choice rather than quietly ignoring it.

```
POST  /api/workspaces/{ws}/bots/{bot}/dm              → { channel_id, brain, can_pick_brain }
PATCH /api/workspaces/{ws}/bots/{bot}/install/{channel} { brain: "The big one" | null }
```

## Events

A bot's turn publishes `bot.run_started`, then `bot.run_finished` or `bot.run_failed`; installing
and uninstalling publish `bot.installed` and `bot.uninstalled`; a budget refusal publishes
`budget.exceeded`; a tag publishes `bot.chain_hop`, and the rails stopping one publishes
`bot.chain_breaker` (spec §7.7). The Bot API's own events — `interaction.received` today, the rest
with the transports in 2.7 — travel the seam in `packages/bots`, not the bus.

# @perch/gateway

## 0.2.1

### Patch Changes

- 738b421: Calls to a model endpoint or an MCP server whose URL a member typed are held to the outbound checks
  every time they are made (ADR-0173), not only when the URL was saved. On a team instance a base URL
  that redirected to a private address was followed there, and a name that moved to one after it was
  saved was called, with the answer handed back to whoever asked.
- 037ce1b: Dependencies with critical and high advisories are moved to their first fixed versions, so the daily
  security scan can go green again: better-auth and its passkey plugin 1.7.7, the MCP TypeScript SDK
  1.32.0, zod 4.6.6, Vite 8.3.7 and simple-git 4.3.0, with root `overrides` holding proxy-addr,
  body-parser, undici, @grpc/grpc-js, seroval, cross-spawn, shell-quote, launch-editor and
  source-map-js at fixed versions until the packages that pull them in ask for them. simple-git 4
  refuses any `GIT_*` variable handed to `.env()` that is not named in `allowEnvironment`, so the
  runner now names the ones it passes on purpose (the prompt switch and a commit's author and
  committer) and still never the ones that run a program; `VISUAL` joins the editor variables git
  never inherits on a runner.

## 0.2.0

### Minor Changes

- 4c68089: The model gateway at `/v1`. Point an OpenAI client at your Perch, use a virtual key where the API
  key goes and a brain's name where the model goes, and the workspace's credential does the work
  without ever leaving the server — streamed or not, with `GET /v1/models` and `POST /v1/embeddings`
  beside it.
  
  Keys are minted per workspace, person, bot or nobody-in-particular, shown exactly once, narrowed to
  some brains if you like, given a budget over a day or a month, and revocable. Every call leaves a
  row in the ledger and says what it cost in `Perch-Cost-Usd`; a key that has spent its budget is
  refused with `402` before a provider is called. A brain can name others to fall back to when its
  provider will not answer.

## 0.1.0

### Minor Changes

- 347ce60: Brains: bring your own models. Workspace settings gets a Brains section where you add an API key
  (OpenAI, Anthropic, Google, Groq, Mistral, xAI, OpenRouter) or an OpenAI-compatible endpoint
  (Ollama, LM Studio, vLLM, a proxy), keep it to yourself or share it with the workspace, and test it
  against the provider's own model list. Name a model as a brain, make one the default for code, and
  pick it when you start a session — the engine gets that brain's key and base URL in its
  environment, and nothing else does. A local Ollama is detected and added in one click.
  
  Starting a session now names the agent separately from the model: the new-session form's **Agent**
  field says which ACP agent or CLI runs it (empty means the runner's default), and the **Brain**
  picker says which model it runs on. `POST /api/.../sessions` and the runner's `session.create` both
  take an `agent` alongside `model` for this.
- f39b87d: Bots that answer. A workspace can now make a bot, give it a persona and a brain, put it in a channel
  and have it reply when it is named — streaming into its message the way a person's typing fills in,
  always in the thread it was asked in. Triggers cover mentions, DMs, keywords, a bot's own arrival, a
  reaction and a cron schedule; the native tools (web search, fetching a page, reading and posting in
  channels, remembering and recalling, thread facts) are each the bot's own, and everything they bring
  back is wrapped as untrusted so a webpage cannot tell a bot what to do. Every turn is on a ledger
  with its tokens and cost, and a bot over its daily budget or its rate limit says so instead of going
  quiet.
- 8d7d282: Repo intelligence: Perch reads a project once and remembers it. **Index now** in Code mode's new
  Codebase drawer walks the repository, cuts each file into symbol, window and Markdown-section chunks,
  and writes them with a Postgres full-text index — and, when the workspace names a brain whose default
  is `embedding`, with vectors as well. Typing `@codebase` in a session hands the agent the places your
  question is about, each citing its file and lines, while the transcript keeps what you actually
  typed. The same index answers in the panel, and in the new Code lane of the search box across every
  project you can see, with each hit opening the file at the line. **Draft AGENTS.md** writes an
  operating manual from what the repository shows and can save it into the project.
  
  Embeddings stay optional on purpose: a Perch with no model credentials still has a working codebase
  index and `@codebase` still cites the right file. A brain becomes the one Perch embeds with from the
  new **Default for** control in Brains, which now names chat, code, and embedding rather than code
  alone.

## 0.0.1

### Patch Changes

- e05fb7a: Resolve and pin every dependency named in the spec (docs/dependencies.md), with ADR-0019..0028 for the non-obvious picks; commit the lockfile.

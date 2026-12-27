# @perch/gateway

AI SDK provider registry, model catalog, /v1 handlers, cost tables (spec §3.4).

## What is here

- `PROVIDERS` — the providers a brain can run on: the base URL its API lives at, the environment
  variable an engine reads its key from, and whether it publishes the OpenAI-compatible model list.
  `custom` is an OpenAI-compatible base URL the person types, which covers LM Studio, vLLM,
  llama.cpp, a proxy, and whatever ships next.
- `listModels({provider, baseUrl, apiKey})` — what a credential can actually reach, asked of the
  provider's own `GET {base}/models`. Perch ships no model table, so the list is never stale
  (ADR-0081). Throws `CatalogError` with the HTTP status when the provider refuses.
- `detectOllama({urls})` — the first URL that answers, so a laptop's Ollama is one click away.
- `modelFor(request)` — a brain as something the AI SDK can call.
- `complete(input)` and `streamCompletion(input)` — one answer, whole or as it is written. A stream
  throws when it breaks, ends unfinished or is stopped, and `usage()` says what was used by then: the
  provider's count, or an estimate marked `estimated` (ADR-0206).
- `embed(request)` and `embedCounted(request)` — text as vectors of 1024, without and with what it used.
- `costOf({provider, modelId}, usage)` — what that comes to. A local provider's models cost nothing.
- The OpenAI shapes of `/v1` (`openai.ts`): a request in, an answer out, and `unsupported(request)` for
  what cannot be passed on. The routes, the virtual keys and the ledger are the api's.

Nothing here logs, stores, or returns a key: it goes out in one header and never appears in a result
or an error (AGENTS.md §1.6).

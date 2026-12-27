---
"@perch/api": minor
"@perch/web": patch
"@perch/ui": patch
"@perch/gateway": minor
"@perch/bots": minor
"@perch/events": patch
"@perch/api-client": patch
---

**Spending now shows what was really used, so expect higher numbers and check your budgets.** Bots and
streamed `/v1` calls on OpenRouter, Ollama, vLLM, LiteLLM and other OpenAI-compatible endpoints were
recorded as 0 tokens and $0, so no budget ever stopped them. They are recorded now, and so is what a call
or a bot's run had used when it failed or somebody stopped it, and embedding a repository for the codebase
index. Where a provider does not say what a call used, Perch estimates it and says that it did. A
person's budget now counts what their bots spend, and still does when a bot is deleted. Input from a
provider's cache is charged at the lower rate, and a model on Ollama costs nothing whatever it is called.

When a provider fails in the middle of an answer, that is now an error: a `/v1` stream ends with an
error chunk and without `finish_reason` or `[DONE]`, and a bot says under what it had written that the
answer was cut off, or stopped, instead of leaving half a reply as if it were done. `finish_reason` says `length` or `content_filter` when that is
why an answer ended. A streamed request uses a brain's fallbacks like any other, and gets a 502 with the
reason when none of them answers.

**A virtual key an admin minted in somebody else's name no longer reaches that person's own provider
key.** It goes on working with the workspace's credentials; a person who wants a key on their own account
mints it themselves. A key for somebody who is not in the workspace, or for a brain that does not exist, is
refused when it is made. `/v1/models` lists only the brains a key can use.

`/v1` now answers 400 and names the field for what it cannot pass on: images, `response_format` other than
text, and `n` above 1. They used to be left out without a word. `stop` works on OpenAI and xAI brains.
Embeddings answer 404 for a model that is not there, and carry the same headers as a chat.

Google brains work without a base URL of their own, for embeddings as well. A provider key no longer
follows a redirect to another host, and a failed model call no longer writes the conversation to the
server's log. A budget's warning is sent once instead of on every call. The total on Spending is that of
the last 30 days, as it says, and the same however it is grouped. Making a brain that was just deleted the
default no longer leaves the workspace without one.

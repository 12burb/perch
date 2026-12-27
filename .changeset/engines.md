---
"@perch/runner": minor
"@perch/api": minor
"@perch/web": minor
"@perch/gateway": patch
"@perch/engines": patch
"@perch/events": patch
"@perch/db": patch
"@perch/ui": patch
"@perch/api-client": patch
---

**A session now runs on the brain you picked, on every engine.** Claude, Codex and Gemini used to run on
their own default model whatever the session said. An agent that does not have the model refuses the
session and lists what it has; pick another brain, or the new choice *The engine's own choice*. If your
workspace has a default brain for code that an agent you use cannot run, its sessions stop with that
message until you pick one it can.

OpenCode sessions work as they should: tools your `opencode.json` marks `ask` ask you in the pane, the
reply no longer starts with your own question (which broke AI commit messages and ⌘K edits), tool cards show
what was run, every file the agent changed is counted, and so is every step's cost. A model that does not
answer ends the round with the reason instead of ten minutes of silence. A person's first OpenCode session
no longer goes silent for minutes while OpenCode audits a package it installs for itself.

Brains on Ollama and on your own OpenAI-compatible endpoint run on OpenCode, with the endpoint's key if it
has one; the settings form has a field for it now. A base URL for Anthropic or Google reaches the agent.
Codex runs on a brain's key without signing in. Claude's, Codex' and Gemini's agents and CLIs refuse
another provider's brain, where they used to answer on their own login; OpenCode runs on every provider.

OpenCode sessions have your connections and the preview's browser, as ACP sessions do, and a preview
that comes up while a session is open, or a connection it is granted or loses, counts from its next
turn. An OpenCode session that has any runs a server of its own, which takes about 600 MB while it is
open. The CLIs on their own have neither, and say so.

Removing a credential no longer turns its brains into ones on the engine's own login: they are marked and
refused until you add them again on another credential.

Also: the cost and tokens of ACP and Codex sessions are counted once, a warning from Codex no longer ends the
turn, plan mode works on Codex, rejecting one edit of a renamed file leaves the new name, and a large
lockfile no longer freezes the runner. Pull the runner image together with the api's.

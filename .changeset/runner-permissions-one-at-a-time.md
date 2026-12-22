---
"@perch/runner": patch
---

An agent that asks for several permissions at once (tools running in parallel) no longer hangs.
Only the last request was kept, so answering the first was refused and the round waited forever;
they are now asked one after the other, for ACP agents and OpenCode alike. And a Deny is never
turned into an agent's Allow when the agent offers no way to say no.

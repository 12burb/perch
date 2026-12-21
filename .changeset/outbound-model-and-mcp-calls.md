---
"@perch/api": patch
"@perch/connect": patch
"@perch/gateway": patch
---

Calls to a model endpoint or an MCP server whose URL a member typed are held to the outbound checks
every time they are made (ADR-0173), not only when the URL was saved. On a team instance a base URL
that redirected to a private address was followed there, and a name that moved to one after it was
saved was called, with the answer handed back to whoever asked.

---
"@perch/api": patch
---

Calling a tool on a runner-local MCP server at `/mcp/{id}` with an api token needs the `tools:call`
scope (which `write` and `admin` carry). A token made to read the chat could run the server's tools
on the runner. Listing the tools is as it was.

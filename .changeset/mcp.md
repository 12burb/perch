---
"@perch/api": minor
"@perch/bots": patch
"@perch/web": patch
"@perch/ui": patch
"@perch/connect": minor
"@perch/db": patch
"@perch/events": minor
"@perch/api-client": patch
---

**Agents see every tool a provider has, and a slow one gets to finish.** Only the first page of a
provider's tools used to reach an agent, and anything over a minute was called a failure while the provider
carried on, so agents asked twice. A tool may take ten minutes now, or what you set with
`PERCH_TOOL_CALL_MINUTES`. Past that Perch tells the provider to cancel and the agent that it may have
been done. A provider that hangs up in the middle is not waited for.

**The audit log says what became of a call**: answered, refused by the provider, unreachable, timed out, or
denied by Perch. Calls to a provider that could not be reached are in it as well. If you filter the log or
read it over the API, `error` is now `refused`, `unreachable` or `timed_out`. An agent whose connection
has a key the provider no longer takes is told to have it connected again.

**Two connections to one provider have a name each.** The first stays `github`, the workspace's before
your own, and the next is `github-octocat`, after its account. A name stays with its connection, and a bot can name either in its
spec. A second one's tools get new names in a bot (`mcp__github-octocat__list_issues`).

**Perch's own tools at `/mcp/perch` refuse what they do not understand**, by name, where they used to drop it
and report success: a state the board does not have, a channel's name in place of its id, an
argument there is no such thing as. Their limits are those of the REST API. A pull request link on a work item has
to be an `http` or `https` address, over REST too.

A session's access to your connections ends with the session, and Settings shows how many open sessions have
a connection where it listed each by a number nobody knows. An agent with nothing to do no longer asks Perch once a second whether something changed: it is
told. An api token made for no workspace works on a project's own MCP server. Two servers of a workspace can
no longer share a name.

If you write connectors: `mcp_token_header` and `mcp_token_scheme` say how the provider's MCP server takes
the token, where it is not `Authorization: Bearer`.

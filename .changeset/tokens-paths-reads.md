---
"@perch/api": minor
"@perch/runner": minor
"@perch/cli": patch
"@perch/desktop": patch
"@perch/connect": minor
"@perch/connectors": minor
"@perch/events": minor
"@perch/ui": patch
"@perch/web": minor
---

Security fixes; upgrade the runner image together with the api.

A connection's token now goes with git only to the hosts that connection is for. Cloning, pushing or
opening a pull request for a repository somewhere else is refused with both hosts named, and so is
using a connection to a service that hosts no repositories. The token goes over https: a project known
by its ssh address can still be pushed on a connection when the checkout's `origin` is the https one,
and a refusal says which address to change. The Git panel shows a project's repository address and lets
you change it, and the Pull requests tab says why a list was refused instead of that nothing is open.

The workspace's connection and deploy key are no longer given to a machine a member connected with
`perch runner connect`: clones that use them run on the workspace's runner, and a push from your own
machine uses a connection of your own or that machine's git sign-in. If you wrote a connector for a git
host yourself (a GitLab, a Gitea), add `git_hosts: [your.host]` to its manifest, also when its
connections have an API base of their own; `perch connectors check` notes a manifest without it. A
runner older than this release refuses a push through a connection until its image is updated.

The database panel runs only statements that read: one that calls a function other than PostgreSQL's
own reading ones is refused, and the message names the function and says what to write in its place.
All the functions PostgreSQL documents that only compute or look something up are allowed, and so is
`explain analyze` of a statement that reads. Words like `delete` inside a quoted text no longer get a
query refused. Supabase is also asked for its own read-only mode.

On a hosted runner, a project's directory, its worktrees and its config files can no longer lead
Perch outside the project through a link, and a pipe or a device in a project no longer stops the
runner. Perch keeps only the `name` and `postCreateCommand` of a devcontainer.json.

The `perch` and `perch-desktop` programs no longer read `.env` or `bunfig.toml` from the folder they
are started in. If you kept Perch's own settings in such a file, load it in your shell first; `perch`
says so when it finds `PERCH_*` settings in a `.env` it did not read.

# Projects

A project (spec §5.1, task 1.4) is a row in a workspace and a directory on a runner. The row exists
the moment you create it; the directory is set up asynchronously on a runner the workspace may use,
and the row's `status` follows: `pending` → `setting_up` → `ready` or `error`, each step a
`project.updated` event on the workspace topic (the Code page updates live).

## Creating one

From Code mode ("New project") or the API:

| Source | Route | What happens on the runner |
|---|---|---|
| Empty | `POST /api/workspaces/{ws}/projects` `{name, key?, default_branch?}` | `git init --initial-branch <branch>` (default `main`) |
| Upload | `POST …/projects` `{name, source: "upload"}`, then `POST …/projects/{p}/files` (multipart) | `git init`, then each part is written at the path its filename carries |
| Clone | `POST …/projects/clone` `{name, key?, repo_url, branch?, auth?}` | `git clone`, with credentials through git's own helpers (below) |
| Template | `POST …/projects/template` `{name, key?, template, default_branch?}` | `git init`, then the starter stack's files are written in ([templates.md](templates.md)) |

From Code mode an upload is a folder, loose files, or both. What is in the folder becomes the project:
its own name is left off, and so is its `.git` (clone the repository to bring the history). A large one
goes up in several requests, since one takes 128 MB at most.

A script sends each file as a part named `file` whose filename is the path in the project. A path under
`.git/` is refused with a `451` before anything of that request is written. When the runner refuses a
file further on, the error names it (`details.path`) and says how many went before it
(`details.written`).

`key` is the project's slug in the workspace (`[a-z0-9-]`, unique, case-insensitive); it is derived
from the name when omitted. Every route needs `projects.read` / `projects.create` / `projects.update`
(all roles) or `projects.delete` (owner, admin).

### Clone credentials

- **Public** repositories need no `auth`.
- **Token** (`auth: {kind: "token", token, username?}`, for `https://` remotes): the token travels
  from the request to the runner over the control channel and reaches git through a credential
  helper that reads it from the environment. It is never stored, never logged, never on a command
  line, and never in the clone's `.git/config`. The username defaults to `x-access-token` (GitHub;
  GitLab and others accept any username with a token).
- **Connection** (`auth: {kind: "connection", connection_id}`): the service this workspace is already
  connected to (see [`connections.md`](connections.md)) mints a token for that one clone, which is
  handed to git the same way a pasted one is and forgotten afterwards. The repository has to be on a
  host the connection is for; anything else is a `422` and no project
  ([where its token goes](connections.md#where-its-token-goes-with-git)). Nothing is stored in the
  project, and nobody types a token twice. In Code mode this is the "A connected service" choice
  under Authentication.
- **Deploy key** (`auth: {kind: "deploy_key"}`, for `ssh://` and `git@host:owner/repo.git` remotes):
  every workspace has one Ed25519 key, minted on first read of `GET /api/workspaces/{ws}/deploy-key`.
  Add the public key to the repository's deploy keys, then clone. Read access is enough to clone;
  [pushing](git.md#push-and-open-pr) goes on the same key and needs write access. The private
  half is vault-encrypted at rest and decrypted only to hand the runner its key file for one clone or
  one push (`GIT_SSH_COMMAND` with `BatchMode=yes`; the file is deleted afterwards). Admins rotate it with
  `POST …/deploy-key/rotate`; the old key stops working at once.

A `repo_url` with embedded credentials (`https://user:token@…`), a `file://` URL, or a local path is
refused with 422.

A credential is only ever offered to the host the clone URL names, over https (a token) or ssh (the
deploy key), with no repository hook running and no other credential helper asked; later pushes
with a credential must go back to that host, and one that would go elsewhere (a changed remote, an
`insteadOf` rewrite) is refused before git runs ([runners](runners.md#projects-on-a-runner),
ADR-0171).

## Changing one afterwards

`PATCH /api/workspaces/{ws}/projects/{project}` takes `name`, `default_branch`, and `repo_url`.

`repo_url` matters beyond bookkeeping: it is what a git-based deploy builds and what Open PR opens
against. A cloned project has it from the start; a project created empty and pushed somewhere later
can say so here, and the Deploy panel asks for it rather than refusing (see
[shipping](./shipping.md)). An empty string or `null` forgets it. Changing it does not move the
directory on the runner — it says where the project belongs, not where it is.

## What the runner reads back

After the directory exists the runner reads two files and reports them; the api validates and
applies them:

- `.perch/project.json` is validated against the config schema (`packages/db` `projectConfigSchema`:
  `engine`, `modelProfile`, `permissionPolicy`, `run`, `actions`, `envFile`, `preview`,
  `background`). A valid file becomes `config` and sets the project's defaults (`default_engine`
  from `engine`). An invalid or unparsable file leaves `config` at `{}` and explains why in
  `config_error`.
- `devcontainer.json` (`.devcontainer/devcontainer.json` or `.devcontainer.json`, JSONC: comments
  and trailing commas allowed) is read for what Perch uses of it, its `name` and its
  `postCreateCommand`; those two are kept in `devcontainer`, and the rest of the file stays in the
  repository. The `postCreateCommand` (string or array) runs once after a clone, and in an uploaded
  project after each upload that brings the file, with a 10-minute budget; a non-zero exit, or a runner
  that went away meanwhile, is reported in `status_message` and the project is still `ready`. Where an upload takes several requests, send
  the devcontainer in the last of them, as Code mode does: the command needs the other files. The image
  and features it names are honored when the supervisor builds per-project images (later task).

Both have to be files in the project, of 256 KB at the most. A link that leads out of the project, a
directory, a pipe or a larger file is not read, and the reason is in `config_error` or
`status_message`; a link from one place in the project to another is fine.

`head` is the checkout's commit and `default_branch` the branch git checked out (a clone's default
branch, or the branch you asked for).

Both are read again whenever they change, whoever changes them (ADR-0216). One that is saved in the
editor or uploaded has been read by the time the request is answered. Of any other change (an agent's, a
pull, another branch, a command in the terminal) the runner tells the api within a few seconds.
`POST .../projects/{p}/config/reload` reads them on request; no re-clone. When the file cannot be
applied, the project's page says why, with a button that has it read again.

One part of the file takes a person. An agent can write it, so names that are new in
`background.unattended`, and a `background.testLoop` that was not on, wait until somebody saves
`.perch/project.json` in the editor, uploads it, or has it read again; until then `config_error` names
them, and the rest of the file holds.

## Quick actions (task 2.18)

A project says what its buttons are, and Perch draws them in the session pane and puts them in ⌘K:

```json
{
  "run": { "test": "bun test", "dev": "bun run dev" },
  "actions": [
    { "id": "review", "name": "Review my changes", "prompt": "Review the working tree and say what you would change.", "mode": "plan", "reasoning": "high" },
    { "id": "dev", "name": "Start the dev server", "run": "dev" }
  ]
}
```

Every key of `run` is already an action; `actions` adds named ones, and an action that reuses a run
key's id takes it over. An action is either a **prompt** — sent to the session as a turn, in the
action's own `mode` and `reasoning` — or a **run**, typed into the project's terminal where its
output belongs. Never both.

## The background policy (task 2.18)

```json
{
  "background": {
    "unattended": ["Read *", "Run tests*"],
    "autoSettle": true
  }
}
```

`unattended` names the tools that may run with nobody watching: a literal name, or one with a
trailing `*`. Perch answers those permission prompts itself and writes into the transcript that the
project allowed it, rather than leaving a record that looks like somebody pressed Allow. Everything
else still waits in `needs_you` and reaches the inbox. The name is what the prompt shows: an ACP agent's
own title (`Edit notes.txt`), and on OpenCode the permission it is asking for (`edit`, `bash`).

This never weakens `.perch/policy.yaml` (see [`policy.md`](policy.md)): what the tool then does is
still governed by the policy engine, and a denied command is still denied.

`autoSettle` ends a session once a round finishes with nothing waiting on a person, so a background
run does not hold a runner open for a conversation nobody is having.

## Where the directory lives

`<projects root>/<workspace id>/<project id>`:

| Runner | Root |
|---|---|
| Hosted (the runner image) | `/data/projects`, the compose `projects` volume mirrored into every runner container |
| Laptop mode (`perch dev`, the desktop app) | `<data dir>/projects` (`~/.perch/projects`) |
| Your own machine (`perch runner connect`) | `~/.perch/projects`, or `PERCH_PROJECTS_DIR` |

Deleting a project (`DELETE …/projects/{p}`) removes the row and the directory, with its worktrees, on the
runner that holds it. **Delete** asks first and says what goes: what nobody has pushed, for everybody, and
the project's sessions and work items. The API does not ask. What runs in it ends first: its dev server, everybody's terminals there, its
agents and MCP servers, and on a Linux runner any other process it has in the directory (on somebody's
own machine only what the runner started). When that runner is away the removal is written down and carried out when it is
next there; a hosted runner is started for it (ADR-0205). A directory on somebody's own machine is removed
only when they delete the project themselves: their machine does nothing for anybody else.

## Which runner

A new project goes to the workspace's runner: its own hosted one first, then the shared or in-process
one. With none connected the api asks the supervisor for one (`supervisor.ensure`) and waits, and the
project's `status_message` says what for. It is marked `error` ("no runner is available") after two
minutes with nothing new; while the runner image is being downloaded it goes on waiting.

`runner_id` on the three create routes puts it on a machine of your own instead, **Runs on** in the form
(ADR-0205). Only you can open it there, and only while the machine is connected; the project list says
which projects are on one. The machine has to be online, and a clone with a credential of the
workspace's (its connection, its deploy key) is refused: those are not given to one person's computer
(ADR-0200).

From then on the project is on that runner and no other. A hosted runner that has been stopped is
started by whatever needs it ([runners](runners.md#the-supervisor-hosted-runners)). When the project is
on somebody's machine and that is away, every call is a 409 that names it (`details.reason:
"runner_offline"`), and nothing is done anywhere else. A machine that is removed from the workspace takes
its projects' files with it, and they say that; a hosted runner that is removed is made again on the
same volume, where its projects are found.

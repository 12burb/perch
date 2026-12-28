---
"@perch/cli": minor
"@perch/desktop": minor
"@perch/api": minor
"@perch/db": minor
"@perch/web": patch
"@perch/ui": patch
"@perch/templates": patch
---

**The desktop app finds your agents.** Opened from Finder, the Dock or a launcher, it did not see
Claude Code, Codex, node or bun where Homebrew and npm put them. It now asks your login shell where your
programs are.

**When Perch cannot start, it says why.** The desktop app opens a window with the reason in place of doing
nothing, and names the port only when it was the port. `perch dev` says it in one line, with
`--port` when another program has the port, and so do the containers of a team instance.

**An older Perch leaves a newer one's database alone, from this version on.** It says that the database is
from a newer release and changes nothing. That can happen when the desktop app and `perch` are not updated together, or when
`PERCH_IMAGE_TAG` is set back.

**Ending the desktop app ends everything it started**, also with Quit on macOS, a logout or `kill`: no
dev server is left with its port taken, and the database is closed properly.

**`perch restore --force` puts everything back when it fails**, and keeps the `master.key` it replaces
beside the new one, because your earlier backups need it.

Also:

- `perch dev` works at `http://localhost:3000` as well as at `127.0.0.1`: setting up, signing in,
  previews, and passkeys, which a browser keeps only for a name. Settings → Security says where to add one.
- `~/.perch` is readable by your account and no other.
- After a power cut or a restart on macOS or Windows, Perch no longer takes another program for
  itself, and two that start at the same moment no longer both get the data.
- `perch demo` shows the account's password as soon as it has made the account, and refuses a template
  that does not exist before it makes anything.
- `perch doctor` no longer makes an empty database, which `perch restore` then would not replace.
- The static-site starter works in a folder whose path has a space or an accent.
- The log of the desktop app on Windows is written as things happen, not when the window closes.
- Every line of `.env.example` works when you uncomment it; remarks used to become part of the value. If
  your `.env` has `PERCH_SESSION_SECRET=(derived from the master key when unset)`, remove that line:
  everybody signs in once more.
- With Docker Compose, Brains finds the Ollama of `--profile local`, and visitors through
  `--profile tunnel` have their own addresses in the audit log and their own sign-in limits. Take the new
  `docker-compose.yml`, and lead the tunnel to `http://api:3000`.
- `perch init` says when a DNS provider needs a Caddy image of your own, and `PERCH_CADDY_IMAGE` names it.

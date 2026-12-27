---
"@perch/api": minor
"@perch/web": minor
"@perch/runner": minor
"@perch/cli": minor
"@perch/events": minor
"@perch/ui": patch
"@perch/api-client": minor
---

A workspace's runner container is no longer stopped while something is going on in it: a session, a
terminal, a dev server, or a command left running in one. When it has been stopped, the next thing that
needs it starts it again and waits for it, and the project's page says so. Projects no longer go offline
overnight.

New projects go to the workspace's runner. To put one on a machine you connected yourself, choose it under
"Runs on" in the New project form; the list says which projects are on one. A project stays on the runner
its files are on: when that is somebody's machine and it is away, Perch says which machine, and does
nothing anywhere else. Deleting a project whose runner is away removes its files when that runner is back.

A round that a restart of Perch interrupted is stopped on its runner too, rather than going on unseen.

A machine you connected with `perch runner connect` keeps its token for as long as you use it, and the
Environments page names the day it ends while the machine is away. A token is for one machine: run the
command on a second one, and the first stops and says so. A machine whose clock is off works.

For operators: the supervisor fetches the runner image when it starts, so the first project does not run
out of time, and moves each workspace's container to the new image once it is idle. Two Perch deployments
on one Docker host leave each other's containers alone. The supervisor has a health check of its own; take
the new `docker-compose.yml` for it.

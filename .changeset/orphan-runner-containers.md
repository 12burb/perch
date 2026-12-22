---
"@perch/api": patch
---

The supervisor takes away the container of a removed hosted runner within a minute, where it used to
run on until the supervisor restarted, and a container Docker would not start no longer blocks every
later attempt by holding on to the runner's name.

---
"@perch/cli": patch
---

The Docker Compose quickstart in the README now says to set `POSTGRES_PASSWORD` as well, and the
compose file refuses to start with a clear message when it is empty, instead of leaving postgres
exiting on start and the api waiting on it. `perch init` already writes a generated password, so
deployments it made are unaffected.

---
"@perch/cli": patch
---

`perch init --force` keeps an existing deployment's `PERCH_MASTER_KEY` and `POSTGRES_PASSWORD` and
leaves the old file as `.env.old`. It used to write new ones over them, after which no stored
credential could be decrypted and the api could not sign in to its own database.

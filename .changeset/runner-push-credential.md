---
"@perch/runner": patch
---

A push that carries a connection token no longer gives it to a program the repository names. Git
pushes to every `pushurl` a remote has and only the first was checked, so a second one on another
host made git ask the repository's own `core.askPass` for a password with the token in its
environment; a signed push (`push.gpgSign`) ran the repository's `gpg.program` the same way. Every
push URL is now checked against the host the project came from, and the askpass and signed pushes
are off while git holds a credential.

---
"@perch/api": patch
---

`/api/ws` holds a socket to the credential that opened it and to the membership behind each topic. An
api token bound to one workspace, or without the `read` scope, could subscribe to every workspace its
owner is in; it now gets the `not_found` the REST routes give (ADR-0162). Somebody removed from a
workspace kept hearing it, live session output included, for as long as their tab stayed open; their
subscriptions there now end with the membership.

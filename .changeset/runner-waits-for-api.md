---
"@perch/runner": patch
"@perch/cli": patch
---

A runner no longer gives up on an api that is only down. `perch runner connect` and hosted runners
counted every failed reconnect as a refused token, so an api restart or upgrade longer than about
seven seconds disconnected the machine for good, with nothing said. After its first registration a
runner now stops only when the api answers 401 or 403 to its token, says so, and exits with code 1;
a socket dropped in the middle of registering is retried.

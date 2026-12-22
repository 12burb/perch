---
"@perch/api": patch
"@perch/cli": patch
---

Team mode's supervisor can open the Docker socket on a stock Docker Engine, so hosted runners
start. It ran as uid 1000 against a socket only root and the docker group may open, exited with
EACCES and restarted for ever; the compose service now joins the socket's own group when it starts
(ADR-0179). An existing deployment has to take the new `supervisor` section of
deploy/docker-compose.yml.

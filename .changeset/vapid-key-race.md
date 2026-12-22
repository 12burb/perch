---
"@perch/api": patch
---

The first devices to turn on notifications at the same moment are given the same push key. Each
request used to make its own pair and the last write won, so a device could be subscribed with a
key Perch no longer had and never be notified.

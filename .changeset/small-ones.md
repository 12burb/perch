---
"@perch/ui": patch
"@perch/web": patch
"@perch/runner": patch
---

Everything that scrolls in its place, such as what a tool was given, its output and a check's log, can be
reached and scrolled with the keyboard.

A dev server that starts just as the runner looks at the open ports is no longer listed, for a moment, with
the previews of other projects.

A commit no longer fails because Perch, an agent or a terminal was looking at the repository at that very
moment: Perch's own look takes no lock any more, and a commit waits up to three seconds for somebody
else's.

Stop ends what a round's tools left running also on a busy machine, where the runner hears of a tool after
it has begun.

A link to a message ends at that message on a slow connection too, where older messages could arrive while
the page was on its way there and take it somewhere else. "Jump to the latest" always takes the link out of
the address.

---
"@perch/api": minor
"@perch/runner": minor
"@perch/engines": minor
"@perch/events": minor
"@perch/db": minor
"@perch/ui": patch
"@perch/web": patch
"@perch/cli": patch
"@perch/api-client": patch
---

A session goes on after lunch. Its agent is closed after half an hour without a turn, can run out of memory,
and loses its connection when a laptop sleeps or the api is upgraded; the next message starts it again and
carries on with the conversation where the agent can. Where it cannot, the transcript says so. A runner that
is back within two minutes finds its round where it was, with everything the agent said in between.

**Stop always stops.** Within a few seconds the session is **Stopped**, a state of its own, whether the agent
reacts or not, is still being started, waits for your answer, or has finished and the project's tests are
running. What it had started in the background ends too, and nothing follows a stopped round: no tests, no
push, no pull request, no place in a race. The button is there from the moment you
send, also while the agent is still being fetched. Closing the terminal of `perch dev` or `perch runner
connect` ends the agents in it, as Ctrl-C does.

Whatever waits has an end and says why: an agent that says nothing (ten minutes, and it is an error now, not
"done"), a runner that has gone (two minutes), a permission nobody answers (three days), and the inline editor
and the AI commit message (two minutes at most).

An old permission card can no longer answer a new question, and a background run's second question reaches your
phone like the first. A turn, a restore and a rejected hunk wait for each other. The answer to a pull request's
review is pushed even when the api was restarted meanwhile.

Over the API, a turn's `attachments` now reach the agent: text files, and pictures for agents that take them.
Anything else is refused by name. Scripts that wait for a session to be `idle` after a cancel should wait for
`stopped`.

---
"@perch/api": minor
"@perch/web": minor
"@perch/runner": minor
"@perch/cli": patch
"@perch/db": minor
"@perch/events": minor
"@perch/policy": minor
"@perch/ui": patch
"@perch/api-client": minor
---

**Only an admin deploys now, unless your policy says otherwise.** The documentation has said so all along;
the button let any member build production. To let members deploy previews, an admin adds
`deploys: { preview: members }` under Settings → Policy, and `production: members` for production. The panel
says why its button is off. A deploy's card is only changed by its own deploy, through the connection it
went through, and a card cannot be posted into a channel that is archived or that you are not in.

**A project's policy narrows the workspace's, always.** Only an admin may write one, and nothing it allows
lets in what the workspace keeps out. A project can no longer leave everything out of the secret scan, nor a
rule the workspace keeps. A policy with something in it that cannot be read, such as a regular expression with
a bracket missing, is not saved, and the answer names the line. `**/name` no longer matches a name that merely
ends that way.

**A rule for a channel stays with the channel** when somebody renames it, and the policy shows the new name.
Channels that were renamed before this version lost their rule then, so look the document over once: a rule
for a name no channel has says so.

**The secret scan reads what is really committed**, whatever the file is called, however it was staged and
whatever `.gitattributes` says of it, and it knows names such as `SESSION_SECRET=`, `"clientSecret":` and
`DB_PASSWORD:`. Expect a finding or two in places it used to pass over. When it is wrong, an admin presses
**Commit it anyway** on the card and says why; the same goes for a push to a protected branch. It is for that
one time, and the reason is in the audit log.

**Ask the agent to address it** works for a review that is only words, which is what Request changes writes.

A runner now refuses publishes and force pushes on a script's second line, too, and with options in between.

Pull the runner image together with the api's, and update `perch` on connected machines: the Git panel cannot
commit through an older runner, and says so.

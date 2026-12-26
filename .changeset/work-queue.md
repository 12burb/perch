---
"@perch/api": minor
"@perch/runner": minor
"@perch/web": minor
"@perch/events": minor
"@perch/db": minor
"@perch/ui": patch
"@perch/api-client": patch
---

What an agent writes on a work item is no longer lost when the card is closed; upgrade the runner image
together with the api.

When an agent's round on an item ends, whatever it left uncommitted is committed to the item's branch,
after the same check for secrets as every other commit. If it cannot be committed, the card says why and
in which directory it is, and that directory is kept, also when you press Done or Cancelled. A runner
older than this release cannot do this: items say so, and their directories are kept until it is updated.
More than 4 MB of changes is not committed for you, nor is a git repository an agent made inside its
worktree: the card says so and nothing is removed.

The merge queue lands only what is committed. A branch with uncommitted work, with nothing to land, or
whose agent is still working is refused with the reason instead of being called landed. Landing no
longer switches the project directory to the default branch: you stay on the branch you have open, and an
uncommitted edit of yours no longer stops somebody else's branch, unless it is in a file that branch
changes. Cancelling an item takes its branch out of the queue, `DELETE …/merge-queue/{entry}` takes out
any branch that is still waiting, and a branch you queued by name can be checked out again afterwards.
When a branch does not rebase or its checks fail, an agent is now really asked to fix it, in a new
session on the same item, and the card says so.

An item whose agent failed, or that was closed while its agent worked, can be handed to an agent again.
Cancelling an item also stops an agent that works in the project directory, and one whose tests are
running or that has given up on them. The board and bots hear about items moved by the queue, by a race,
or by closing or removing a cycle or a module, and an item taken up again after it was finished gets a
new finish date.

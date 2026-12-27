---
"@perch/api": minor
"@perch/web": minor
"@perch/db": minor
"@perch/api-client": minor
"@perch/bot-sdk": patch
"@perch/ui": patch
"@perch/cli": patch
"@perch/desktop": patch
---

**Work mode shows all of a project.** The board stopped at 200 items, finished ones included, so in an older
project what you had just added was nowhere. Every column now shows its first 50 and the rest on
request, with the whole number above it, and the other layouts do the same. **Find** looks for words in
the title or for one `KEY-123`. The calendar opens on this month, says which one it is and goes to the
others.

**The item panel changes everything on an item**: title, type, priority, assignee, labels and parent as
well. The add line reads `fix login redirect @dawn p1 cycle:12`, and says so when nobody and no cycle here is
called that. An item in review has **Queue its branch** on its card, and **Race several engines** is in the
panel, with the comparison and Pick under it.

**A description is no longer lost or written over.** What you are writing stays when the panel folds, the
sheet closes or you open another card, and the page asks before it goes. What an agent or a colleague
writes appears in an open panel; if you were writing too, you see both and choose. A description that an
agent changed is the one everybody sees.

**A closed cycle keeps its burndown.** Unfinished work goes on to the next cycle, and the chart no longer
says afterwards that everything was done. The even pace is drawn, and runs to the last day of the cycle.
A cycle can have its days when you make it.

**What a bot raises over the Bot API waits in Intake** and is on the board once somebody accepts it, where it
used to go straight onto the board. If you run a bot that calls `work.create`, tell the people who
look after its project to look in Intake.

Reload Perch in tabs that were open during the update: the page they hold expects descriptions in the list, and
would show an item as having none.

Also:

- A sub-item, a relation or a link to an item opens it, also when the list on screen does not hold it, and
  changing the cycle of an open item no longer closes the panel.
- The burndown, the count in Intake, and cycles, modules and views that somebody else adds change while you
  look.
- Tabbing through the estimate no longer sends the old one back, and somebody else's change to a field shows.
- A saved view can be deleted, beside its name.
- An item with sub-items cannot become a sub-item, two items cannot block each other, and nothing is carried
  over into a closed cycle.

For scripts: the list of work items and the intake answer a page at a time, with `total` and `next_cursor` (ask
again with `cursor`), take `q`, `due_from`, `due_to`, `order` and `direction`, and no longer carry
`description` and `description_doc`, nor do an item's relations; read those with `GET
/api/work-items/{id}`. Finished items come last. A query beside `view` narrows the view in place of
replacing its filters. A new `description` without a `description_doc` removes the document, a document is
at most a million characters, and `description_version` makes a change conditional. An item that is refused
for its cycle, module or parent has not been made.

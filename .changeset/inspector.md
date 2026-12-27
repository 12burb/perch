---
"@perch/web": minor
"@perch/api": minor
"@perch/inspector": minor
"@perch/preview": patch
"@perch/runner": patch
"@perch/events": patch
"@perch/ui": patch
"@perch/cli": patch
"@perch/desktop": patch
---

**A change you make in the inspector reaches the file.** Pick an element in the Preview, change its words or
its classes and press **Write to source**. The button used to stay off, spaces went as you typed them,
and a long text was cut short.

**The inspector's dev plugin no longer breaks your build.** It put its attribute into TypeScript such as
`useRef<HTMLDivElement>(null)`, and the file stopped compiling. It parses the file now and touches nothing
but elements. It can be installed in any project, from a Perch checkout: it is not on npm yet, and
[the docs](docs/inspector.md) say how.

**A page's own security policy goes on working in the Preview tab.** A page that allows its inline scripts
lost them there.

**Preflight and Screenshot say when a page did not open.** They took the browser's own error page for the
page, and preflight let the push through. A request that nobody answered fails a route as well.

**Start answers as soon as the dev server has ended**, with its exit code and what it printed, and does not
wait for a port that the project does not name.

Also:

- When a dev server comes up while you are in the editor, Perch says so and opens the Preview for you.
- What you typed about one element is still there to write after a look at another, and it goes to where
  the element is now when lines were added above it.
- Where an element was written is a button that opens the file at that line.
- The Elements tree works from the keyboard and by touch: pressing a row selects the element.
- ⌘⇧C pressed inside the page opens the panel too, and Inspect stays on when the page reloads.
- The console strip shows what an error was, where it said `{}`, and also lists the XMLHttpRequests, images,
  scripts and styles that failed.
- Stop shows at once, says why when it did not work, and says when the port is still serving something Perch
  did not start.
- A route that failed on a logged error says which error.
- The runner no longer leaves browser profiles in its temp directory.

If you use preflight with `block`, a route that calls a service your runner cannot reach fails now, where
it passed before.

If you copied the plugin from this repository, its `enabled` option is gone; it did nothing.

# The inspector: pointing at the thing you mean

Open a project's **Preview** tab, press **Inspect** (or ⌘⇧C), and click something in the page. Perch
tells you what it is, where it came from, and lets you hand that to an agent — so "make this
primary" edits the right file instead of the one the agent guessed (spec §5.6; task 2.16).

## How an element knows where it came from

The dev plugin tags every JSX element with the file, line and column it was written at, in
development only: `data-perch-src="src/components/Button.tsx:42:7"`.

**It is not on npm yet.** `npm install perch-inspector` answers 404 today, and Perch's starters do not
bring it. Until it is published, build it from a Perch checkout and install the directory:

```bash
bun run build:inspector -- --out ./perch-inspector   # in a Perch checkout: JavaScript, types, no dependencies
npm install --save-dev ./perch-inspector             # in the project you preview (or bun add -d)
```

```js
// vite.config.js
import { perchInspector } from "perch-inspector/vite";
export default { plugins: [perchInspector()] };
```

```js
// next.config.mjs, for `next dev --webpack`: Turbopack does not run it
import { withPerchInspector } from "perch-inspector";
export default withPerchInspector({ /* your config */ });
```

```js
// webpack.config.js, in development — the loader is the same one Next uses
module.exports = {
  module: {
    rules: [
      { test: /\.(jsx|tsx)$/, exclude: /node_modules/, enforce: "pre", use: ["perch-inspector/webpack"] },
    ],
  },
};
```

The path starts at Vite's or webpack's root. When that is a directory of the project (`apps/web` in a
monorepo), say where the project is, or Perch looks for the file in the wrong place:
`perchInspector({ root: "/path/to/project" })`.

Without the plugin the inspector still works. It describes the element by its place in the DOM instead
of by file, the agent has more searching to do, and there is no file to open or to write a tweak to; the
panel says so.

A file is parsed, so what is tagged is an element and never a type argument, a comparison or a string
(ADR-0217). Components and the DOM's own elements get a tag. A fragment gets none, because React refuses
it one, and neither do the elements of other renderers. A file that does not parse is left as it is.

## What gets injected, and where

The preview proxy inserts a small script before `</head>` — but only for a page a **member of the
workspace** asked for through the Preview pane. A share link never carries it (§5.6): a shared
preview is the dev server's page and nothing else.

The script is nonce-bound: the proxy mints a nonce per response, the script signs every message with
it, and the pane only believes messages that came from the iframe it is showing while that is still on
the preview's own origin, which is never Perch's (ADR-0197). If the dev server
sets its own `Content-Security-Policy`, Perch lets that one script into it rather than relaxing the
rule: by the nonce, or by its address where the policy allows inline scripts, since a nonce would have the
browser refuse those. What the page may do itself stays as it was. A policy in a `<meta>` tag is left
alone, so a page whose own does not allow scripts from its own address has no inspector.

A page with the script in it is not kept by the browser, so every reload is a new one, and Inspect stays
on through it. The shortcut works with the focus in the page as well as beside it.

## What you can do with a selection

- **Use as context** turns it into a chip on the session composer. The next turn carries "the button
  at src/components/Button.tsx:42:7 reading 'Subscribe'", and the chip is spent once it has ridden.
- **Where it was written** opens that file in the editor, at the line.
- The **Elements** tree lists the page's structure. Hovering a row, or moving to it with Tab, highlights
  it in the page; pressing it selects the element, as a click in the page does.
- The **console and failed requests** strip collects what the page logged, an error with its message and
  stack, and every request that came to nothing: `fetch`, `XMLHttpRequest`, images, scripts and styles.
  One the page called off itself is not there. **Send to agent** makes any of them a chip.
- **Screenshot** asks the runner's own headless browser for a picture of the page. It becomes a file
  either way: attached to the next turn as a chip, or posted straight into a channel you pick.

A screenshot needs a browser on the runner. The hosted runner image ships one; a local runner uses
whatever is installed — including a Chromium that Playwright downloaded, which is why a machine that
has run `playwright install chromium` already has everything preflight and the agent's eyes need.
`PERCH_CHROMIUM` names one explicitly. A page that does not open is an error with the browser's reason,
and never a picture of the browser saying so.

## Direct tweaks (task 3.21)

With an element selected, the panel gives you its **Text** and its **Classes**. Typing in either
changes the page as you type — the preview is a page, and changing a page is cheap. Nothing has been
written anywhere yet. **Text** is there for an element that holds one piece of text and nothing else; in
any other there is no one text to change. Look at another element and come back, and what you typed is still
there to write, for as long as the page is.

**Write to source** is the other half:

```
POST /api/workspaces/{ws}/projects/{p}/element-edit  {source, class_name?, text?}
  → {path, changed, diff}
```

It takes the element's own `data-perch-src`, so you never say which file or which line. That is what
makes it deterministic: there is no model, and no guess about which `<div className="p-2">` was
meant. When something was added above the element since you picked it, the page says where it is now, and
that is where the change goes; when the page has another element in its place, nothing is written and the
panel asks you to pick it again. Given the file and the position, it finds the opening tag and changes the one attribute or
the one piece of text it was asked to. The diff comes back with it, and the panel shows it.

**It refuses more than it attempts**, which is the point:

| It will not | Because |
|---|---|
| `className={cn(a, b)}` | that is an expression, not a list of classes to rewrite |
| text in an element holding anything but text | there is no one string to replace |
| text on `<img />` | nothing to put it in |
| a position the file has moved on from | it is not that element any more |
| text containing `<` or `{` | that is markup, not words |

Each refusal is a `422` carrying its reason, which is what the panel shows you instead. A refusal is
something you can work around — open the file, or ask the agent. A guess would be a wrong edit in
your repository.

The edit writes the whole file back, so it happens only while the file is still the one that was read:
a save that lands in between is a `409`, and nothing is written. When the editor holds unsaved changes
to that file, **Write to source** asks before they are lost.

An element written over several lines keeps its indentation: JSX collapses the whitespace either
way, and reflowing a file to change one word is a rude diff.

Without the dev plugin there is no `data-perch-src`, so there is nothing to write to and the button
is disabled. The tweak still shows in the page.

## The agent's eyes (task 3.21)

An agent working on a page should be able to look at it. While the project's **own** preview is
serving — the port `.perch/project.json` names, with something on it — every session on that project
is handed a Playwright MCP server, spawned on the runner beside the agent. It navigates, takes
accessibility snapshots, clicks and screenshots, and it does all of that where the page is.

A session that was open before the preview came up has it from its next turn, and no longer than the
preview is up. An agent that takes its tools only when a session is opened (Gemini) needs a new
session, and the transcript says so; the CLIs have none
([what each engine can do](sessions.md#what-each-engine-can-do)).

It is spawned rather than served over HTTP, which is the one new shape in §7.6's `mcp_servers`: a
browser has to be on the runner, so there is nothing for the api to serve (ADR-0139). Nothing in
that server's configuration is a credential — it is a command line on a machine Perch does not own.

```
PERCH_PLAYWRIGHT_MCP="npx -y @playwright/mcp@0.0.41"
```

Unset means off, and that is the default. Which build of `@playwright/mcp` matches the browser in a
given runner image is that operator's decision; Perch pinning one on their behalf would be Perch
choosing a package manager and a network fetch inside somebody else's container.

"A preview is open" means the project's configured port specifically. Any-port-is-up would be wrong
twice over: a runner has other things listening, and Perch would not know which of them is the page.
A session with nothing to look at gets no browser — a process and a context window spent on nothing,
and an agent offered tools that cannot work is an agent that will try them.

## Preflight before push (task 3.21)

```json
{
  "run": { "lint": "biome check .", "test": "bun test", "build": "bun run build" },
  "preview": { "port": 5173, "routes": ["/", "/pricing"], "preflight": "block" }
}
```

With `preflight` set, a push runs two halves first. So does everything else that pushes: **Open PR**, an
[agent bot](bots.md#agent-bots) shipping its work, and the answer to a
[review](git.md#ask-the-agent-to-address-it).

1. **The project's own commands** — `lint`, `test` and `build`, whichever it has, fast ones first.
   That is what CI would have told you in ten minutes' time.
2. **A look at each route**, in the runner's own browser. A page that does not open, a console **error**
   or a request that was refused or never answered is a failure. This is the half a suite cannot do: a page that throws on load passes
   every unit test ever written.

A request the *browser* made on its own — `/favicon.ico`, an Apple touch icon — is not the page's
failure, and a project with no favicon yet is every project on its first afternoon. Those are
skipped; everything the page asked for counts.

The branch that is pushed is judged by its own files. When it is not the one the project has checked out,
its commands run in its worktree; a branch that is checked out nowhere fails, because there is nothing to
run them on. The preview serves the project's own directory, so the routes are looked at only for the
branch that is checked out there; for one in a worktree the checklist says that they were not.

`block` refuses the push with the checklist (`409`); `warn` pushes and returns it anyway. The Git panel
shows the checklist under the buttons in both cases, for **Push** and for **Open PR**. Absent is
off, because a suite and a browser on every push is a choice a project makes rather than one it
discovers from its bill.

```
POST /api/workspaces/{ws}/projects/{p}/preflight  {channel_id?, thread_root_id?}
```

Run it on its own any time. With a channel it posts the **checklist card** — a row per thing
checked, the reason for each failure, and the picture taken of each route, because a visual smoke
whose evidence you cannot see is a claim.

A route's verdict needs the project's preview to actually be serving; without it, preflight fails that
row and says so rather than quietly passing a check it did not run.

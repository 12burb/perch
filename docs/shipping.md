# Shipping: the Deploy button and the database panel

Two drawer tabs in Code mode, both running on a connection (spec §5.5; task 2.15). **Deploy** asks a
provider to build this project and says so in a channel. **Database** shows what a connection's
database has, and reads from it.

## Deploy

Open a project, open the drawer (⌘J), choose **Deploy**.

| Field | What it is |
|---|---|
| **Through** | The Vercel connection to deploy on. Its token is minted for the call and goes nowhere else. |
| **Announce in** | The channel the card is posted to: one you are in, that is not archived. A deploy nobody can see is not a deploy anyone can act on. |
| **What for** | A preview, or production. |

Perch asks the provider to build the project's repository at its current branch — a git-based
deploy, so the build runs where the provider's builds run and nothing is uploaded from here.

### The card is the record

There is no deployments table. The **card posted in the channel is the deploy**: it carries the
provider, the deployment's id, the branch, where it got to, and the preview URL once there is one.
Perch asks the provider while the build runs and rewrites that same card, whether or not anybody has the
panel open, so the thread fills itself in — the message says *Building* when it is posted and *Ready*
with the URL when the build finishes, without a second message under it.

It asks every five seconds at first and once a minute later, for three hours at most, on the connection
the deploy was made on. It stops when the card is deleted, when that connection is removed, and when
whoever deployed is not in the workspace any more. A restart of Perch does not end it. The panel keeps
the last deploy of each project while the tab of your browser is open, with **Check again** on it.

That means scrolling back to a deploy from last week shows what happened, not what somebody hoped
would happen. It also means a deploy is discussed where everything else is: in the thread under its
own card.

The card is changed by its own deploy and by nothing else. It knows its project and the connection it
went through, and **Check again** asks that connection: whoever can see the card and use the connection
may. A card from before it knew that is asked about through a connection of the whole workspace's.

### Requirements

- A **Vercel connection** (Settings → Connections; the paste lane or the MCP lane both work).
- A **repository**, because a git-based deploy builds one. A cloned project already knows where it
  came from. A project created empty and pushed somewhere later is asked for the URL by the panel
  itself, and remembers it (`PATCH /api/workspaces/{ws}/projects/{project}`).
- The project must already exist on the provider under the same name as its Perch key.

## Database

Choose **Database** in the same drawer. It lists every table in the connection's database with its
columns, and takes one statement. The table list and a statement's rows are drawn a hundred at a
time, with **Show more** for the next hundred, so a schema with thousands of tables or a `select *`
over a big table does not build the whole of it into the page.

Nothing here speaks any vendor's REST API. A provider with a database has an MCP server with tools
for it, and Perch already proxies those with the connection's own token, an allow-list, and an audit
line ([the MCP gateway](./mcp-gateway.md)). The panel is that gateway with two tool names read off
the connector's manifest:

```yaml
db:
  tables_tool: list_tables
  schemas_arg: schemas
  schemas: [public]
  query_tool: execute_sql
  query_arg: query
  read_only_params:
    read_only: "true"
```

So the next provider whose MCP server can list tables needs a YAML file, not a release.

What the provider would not do is an error with its own words (`502`): a mistyped table is not a table with
no rows, and a project the token may not read is not one with no tables. **No rows.** is said only when
the statement ran. A `NULL` is shown as such, apart from an empty string, and `json` as `json`.

### Read-only by default

The panel reads. A statement that is not plainly a read is refused **before the provider is
touched**, with a 451 and the rule that said so (`db.read_only`):

- one statement only — a read followed by a write is not a read;
- it must begin with `select`, `with`, `explain`, `show`, `table`, or `values`;
- no data-modifying word may appear anywhere in it, so a write cannot hide inside a CTE, and no row
  may be locked (`for update`, `for share`);
- and it may call only PostgreSQL's own functions that read: `count`, `lower`, `now`, `date_trunc`,
  `jsonb_agg` and every other one its manual documents that only computes or looks something up (the
  list is `READING_FUNCTIONS` in `apps/api/src/services/read-only-sql.ts`). A `select` runs whatever it
  calls, so a function of the project's own, one from an extension, or one like `setval` is refused by
  name. `log` and `broadcast` need their full name, `pg_catalog.log(total)`, because many projects
  have one of their own.

`explain analyze` runs the statement it explains, so it works for a statement the panel would run
anyway.

The statement is read the way PostgreSQL reads it: comments and quoted text are not part of it, so
`where event = 'delete'` is fine. The word rule is deliberately blunt with names: a `SELECT` with a
column called `comment` is refused until the column is in double quotes. A statement that cannot be
read for certain (a quote after a backslash, a comment left open) is refused as well.

Every refusal says what to write in its place. The ones met most often:

| Refused | Write |
|---|---|
| `select comment from orders` | `select "comment" from orders` |
| `select log(total) from orders` | `select pg_catalog.log(total) from orders` |
| `where name like '%\_%' escape '\'` | the same without the `escape`, which is the default, or `like '%!_%' escape '!'` |
| `where path = 'C:\temp\'` | `where path = E'C:\\temp\\'` |
| `from orders o(id, total)` | `from orders as o(id, total)` |

`read_only_params` is the second layer. A provider whose MCP server has a read-only mode of its own
is asked for it on the panel's calls, as query parameters on the server's URL; Supabase then runs
them as a read-only Postgres user. That catches what no reading of the statement can: a view, an
operator, or a computed column that calls a function which writes. A connector without it has the
first layer only.

Writes are not forbidden forever — they need a session and a permission prompt (spec §5.5 "SQL with
permission prompt for writes"), which is Phase 3's. Until then the honest answer to "can this panel
drop my table" is no, and it is enforced here rather than trusted upstream, because "the server is
in read-only mode" is a promise somebody else made.

## Who may do what

| Action | owner | admin | member |
|---|---|---|---|
| Deploy a project | ✅ | ✅ | ❌, unless the [policy](./policy.md) says so |
| Check where a deploy got to | ✅ | ✅ | ✅ |
| Browse a connection's database | ✅ | ✅ | ✅ |

A member can see a deploy's card like anyone else in the channel. Who may press the button is the
workspace's policy to say, for previews and for production each:

```yaml
deploys:
  preview: members      # admins, unless it says members
  production: admins    # the default
```

A project's own policy can take it back from members, and cannot give it to them. A refusal is a `451`
with the rule (`deploys.production`), and an audit line; the panel says it before anybody presses.

## Not here yet

Build and runtime logs streamed into the thread, runtime-error alerts into `#alerts`, env-var changes
behind a permission prompt, migrations from sessions, edge-function deploys, and advisor findings
into a channel (spec §5.5) arrive with the Phase 3 connector work. The **Build log** link on a card
goes to the provider's own page for the deployment in the meantime.

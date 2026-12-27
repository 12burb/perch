import { afterAll, expect, mock, spyOn, test } from "bun:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { type ReactNode, useState } from "react";
import { api } from "../src/lib/api.ts";
import {
  burndownQuery,
  intakeQuery,
  sessionQuery,
  type WorkItemFull,
  type WorkItemRow,
  workItemQuery,
  workItemsQuery,
} from "../src/lib/queries.ts";
import type { DescriptionProps } from "../src/work/description.tsx";
import { staleOnBoard } from "../src/work/live.ts";
import { button, fire, mount, settled, typeInto } from "./mini-dom.ts";

const description = { ...(await import("../src/work/description.tsx")) };
/** The editor needs a browser; what matters here is that, like it, this keeps what it opened with. */
mock.module("../src/work/description.tsx", () => ({
  default: function Description(props: DescriptionProps) {
    const [opened] = useState(props.item.description);
    return <pre>{opened}</pre>;
  },
}));
/** A link is an address here; where it leads is the router's, and there is none. */
const router = { ...(await import("@tanstack/react-router")) };
const appShell = { ...(await import("../src/shell/app-shell.tsx")) };
// A stand-in for a module is every later file's too, so the real ones go back at the end.
afterAll(() => {
  mock.module("../src/work/description.tsx", () => description);
  mock.module("@tanstack/react-router", () => router);
  mock.module("../src/shell/app-shell.tsx", () => appShell);
});
mock.module("@tanstack/react-router", () => ({
  ...router,
  Link: (props: { children: ReactNode }) => <a href="/session">{props.children}</a>,
  useSearch: () => search,
  useNavigate: () => (to: { search: Record<string, string> }) => went.push(to.search),
}));
/** Where Work mode is, and where it went. */
let search: Record<string, string> = {};
const went: Record<string, string>[] = [];
/** The shell, as far as Work mode uses it: the panel it was given. */
let shown: { title: string } | null = null;
const setPanel = (next: { title: string } | null) => {
  if (next) shown = next;
};
const shell = { state: {}, onStateChange: () => {}, hasPanel: false, hasDrawer: false };
mock.module("../src/shell/app-shell.tsx", () => ({ useAppShell: () => ({ setPanel, shell }) }));
const { ItemPanel } = await import("../src/work/item-panel.tsx");
const { Agents } = await import("../src/work/agents.tsx");
const { Card, WorkMain } = await import("../src/work/board.tsx");

function item(id: string, title: string, estimate: number): WorkItemFull {
  return {
    id,
    identifier: `DEMO-${estimate}`,
    title,
    type: "task",
    state: "backlog",
    priority: 0,
    estimate,
    description: `about ${title}`,
    description_doc: null,
    due_at: null,
    cycle_id: null,
    module_id: null,
    project_id: "p",
    labels: [],
  } as unknown as WorkItemFull;
}

type Asked = { params: { path: Record<string, string>; query?: Record<string, unknown> } };
const answered = (data: unknown) => ({ data, response: new Response(null, { status: 200 }) });
const page = (items: WorkItemRow[], total = items.length) => ({
  items,
  total,
  next_cursor: null,
  states: ["backlog", "done"],
});

/** An api that has these items, and says which lists of them it was asked for. */
function anApi(items: WorkItemRow[]) {
  const lists: Record<string, unknown>[] = [];
  const read: string[] = [];
  const get = spyOn(api, "GET").mockImplementation((async (route: string, init?: Asked) => {
    read.push(route);
    const { path = {}, query = {} } = init?.params ?? {};
    if (route === "/api/work-items/{id}") {
      const found = items.find((one) => one.id === path.id);
      if (found) return answered(found);
      const error = { error: { code: "not_found", message: "work item not found" } };
      return { error, response: new Response(null, { status: 404 }) };
    }
    if (route.endsWith("/work-items")) {
      lists.push(query);
      const cycle = query.cycle ?? null;
      return answered(page(items.filter((one) => !cycle || one.cycle_id === cycle)));
    }
    if (route.endsWith("/relations")) return answered({ relations: [], children: [] });
    if (route.endsWith("/intake")) return answered(page([]));
    if (route.endsWith("/burndown")) return answered({ scope: 0, days: [], throughput: [] });
    if (route.endsWith("/projects")) return answered({ projects: [{ id: "p", name: "Site" }] });
    const lists_ = { cycles: [{ id: "c", name: "Cycle 1", status: "active" }], modules: [] };
    const people = {
      members: [{ user_id: "u", name: "Robin", handle: "robin" }],
      bots: [{ id: "b", name: "Dawn", handle: "dawn" }],
    };
    return answered({ ...lists_, ...people, views: [], entries: [], races: [], id: "u" });
  }) as never);
  return { lists, read, get };
}

test("opening another item shows that item, not what the last one had in its fields", async () => {
  const { get } = anApi([]);
  const client = new QueryClient({ defaultOptions: { queries: { staleTime: 60_000 } } });
  const alpha = item("a", "alpha", 3);
  const beta = item("b", "beta", 8);
  const page = await mount(panel(client, alpha));
  await settled(client);
  const estimate = () => page.all("input").find((one) => one.type === "number")?.value;
  expect(page.all("pre")[0]?.textContent).toBe("about alpha");
  expect(estimate()).toBe("3");

  await page.render(panel(client, beta));
  await settled(client);
  expect(page.all("pre")[0]?.textContent).toBe("about beta");
  expect(estimate()).toBe("8");
  await page.unmount();
  get.mockRestore();
});

const panel = (client: QueryClient, open: WorkItemFull) => (
  <QueryClientProvider client={client}>
    <ItemPanel
      item={open}
      workspaceId="w"
      states={["backlog", "queued"]}
      onClose={() => {}}
      onOpen={() => {}}
    />
  </QueryClientProvider>
);

test("a field follows the item until somebody types in it, and sends only what they typed", async () => {
  const { get } = anApi([item("k", "the epic", 12)]);
  const sent: unknown[] = [];
  let now = item("a", "alpha", 3);
  const patch = spyOn(api, "PATCH").mockImplementation((async (
    _route: string,
    { body }: { body: Partial<WorkItemFull> },
  ) => {
    sent.push(body);
    now = { ...now, ...body };
    return answered(now);
  }) as never);
  const client = new QueryClient();
  const page = await mount(panel(client, now));
  await settled(client);
  const field = (label: string) => {
    const id = page
      .all("label")
      .find((one) => one.textContent === label)
      ?.getAttribute("for");
    return [...page.all("input"), ...page.all("select")].find(
      (one) => one.getAttribute("id") === id,
    );
  };
  // Somebody else has changed it: that is what is there, and passing through changes nothing.
  now = { ...now, estimate: 8, title: "alpha, clearer" };
  await page.render(panel(client, now));
  expect(field("Estimate")?.value).toBe("8");
  expect(field("Title")?.value).toBe("alpha, clearer");
  await fire(field("Estimate"), "onBlur");
  expect(sent).toEqual([]);

  const type = async (label: string, value: string) => {
    await typeInto(field(label), value);
    await fire(field(label), "onBlur");
    await settled(client);
    await page.render(panel(client, now));
  };
  await type("Estimate", "5");
  await type("Title", "alpha, renamed");
  await type("Labels", "docs, chores, docs");
  // A parent by its name, wherever in the project it is.
  await type("Parent", "demo-12");
  expect(sent.splice(0)).toEqual([
    { estimate: 5 },
    { title: "alpha, renamed" },
    { labels: ["docs", "chores"] },
    { parent_id: "k" },
  ]);
  const choose = async (label: string, value: string) => {
    await fire(field(label), "onChange", { currentTarget: { value } });
    await settled(client);
  };
  await choose("Priority", "1");
  await choose("Type", "bug");
  await choose("Assignee", "bot:b");
  await choose("Assignee", "");
  expect(sent).toEqual([
    { priority: 1 },
    { type: "bug" },
    { assignee: { type: "bot", id: "b" } },
    { assignee: null },
  ]);
  // Half a number, or half a date, is nothing a browser can read: what is there stays.
  const before = sent.length;
  await typeInto(field("Estimate"), "");
  Object.assign(field("Estimate") ?? {}, { validity: { badInput: true } });
  await fire(field("Estimate"), "onBlur");
  await settled(client);
  expect(sent).toHaveLength(before);
  // Typed, and the panel folded before the field was left.
  await typeInto(field("Title"), "alpha, folded");
  await page.render(null);
  await settled(client);
  await page.unmount();
  expect(sent.at(-1)).toEqual({ title: "alpha, folded" });
  patch.mockRestore();
  get.mockRestore();
});

test("the board asks the api for what it shows, and opens an item no list of it holds", async () => {
  const here = { ...item("a", "alpha", 3), cycle_id: "c" };
  const elsewhere = item("b", "beta", 8);
  const { lists, get } = anApi([here, elsewhere]);
  const client = new QueryClient();
  search = { project: "p", cycle: "c", q: "login", item: "b" };
  const board = () => (
    <QueryClientProvider client={client}>
      <WorkMain workspaceId="w" workspaceSlug="nest" />
    </QueryClientProvider>
  );
  const page = await mount(board());
  await settled(client);
  // Every column is asked for on its own, narrowed by the api and not here.
  const narrowed = { cycle: "c", q: "login" };
  expect(lists).toContainEqual({ ...narrowed, limit: 1 });
  for (const state of ["backlog", "done"]) {
    expect(lists).toContainEqual({ ...narrowed, state, limit: 50 });
  }
  expect(lists.every((one) => one.cycle === "c")).toBe(true);
  expect(shown?.title).toBe("DEMO-8");

  // Moved out of the cycle on screen, the item that is open stays open.
  search = { ...search, item: "a" };
  await page.render(board());
  await settled(client);
  expect(shown?.title).toBe("DEMO-3");
  here.cycle_id = null as never;
  await client.invalidateQueries();
  await settled(client);
  expect(shown?.title).toBe("DEMO-3");

  // The calendar asks for its month: this one, by name, unless the URL has another.
  lists.length = 0;
  search = { project: "p", layout: "calendar", month: "2026-03" };
  await page.render(board());
  await settled(client);
  expect(page.text()).toContain("March 2026");
  expect(lists).toContainEqual({
    order: "due",
    direction: "asc",
    limit: 200,
    due_from: "2026-03-01T00:00:00.000Z",
    due_to: "2026-04-01T00:00:00.000Z",
  });
  // The timeline has the latest first: what was due years ago is not in front of what is.
  search = { project: "p", layout: "timeline" };
  await page.render(board());
  await settled(client);
  expect(lists.at(-1)).toMatchObject({ order: "due", direction: "desc" });
  search = { project: "p", layout: "calendar", month: "2026-03" };
  await page.render(board());
  await settled(client);
  await fire(button(page, "Next month"), "onClick");
  expect(went.at(-1)?.month).toBe("2026-04");
  search = { project: "p", layout: "calendar" };
  await page.render(board());
  await settled(client);
  const now = new Date();
  expect(page.text()).toContain(
    new Intl.DateTimeFormat("en", { month: "long", year: "numeric" }).format(now),
  );
  await page.unmount();
  get.mockRestore();
});

test("what is typed stays typed: the next item's title, and the words to find", async () => {
  const { get } = anApi([]);
  const answer = Promise.withResolvers<unknown>();
  const post = spyOn(api, "POST").mockImplementation((() => answer.promise) as never);
  const client = new QueryClient();
  search = { project: "p", q: "roof" };
  const board = () => (
    <QueryClientProvider client={client}>
      <WorkMain workspaceId="w" workspaceSlug="nest" />
    </QueryClientProvider>
  );
  const page = await mount(board());
  await settled(client);
  const find = () => page.all("input").find((one) => one.type === "search");
  const title = () => page.all("input").find((one) => one.getAttribute("id") === "work-title");
  const box = find();
  expect(box?.value).toBe("roof");
  // Emptied and typed on, before the URL has caught up: the same box, with what was typed in it.
  await typeInto(box, "");
  expect(went.at(-1)?.q).toBeUndefined();
  await typeInto(box, "n");
  search = { project: "p" };
  await page.render(board());
  await settled(client);
  expect(find() === box).toBe(true);
  expect(box?.value).toBe("n");
  // Changed from elsewhere, it says what the URL says.
  search = { project: "p", q: "nest" };
  await page.render(board());
  await settled(client);
  expect(find()?.value).toBe("nest");

  await typeInto(title(), "the first");
  await fire(page.all("form")[2], "onSubmit");
  await typeInto(title(), "the second");
  answer.resolve(answered(item("a", "the first", 1)));
  await settled(client);
  expect(page.text()).toContain("Added DEMO-1");
  expect(title()?.value).toBe("the second");
  await page.unmount();
  post.mockRestore();
  get.mockRestore();
});

test("an item's branch is queued, and a race is started, from Work", async () => {
  const { get } = anApi([]);
  const sent: unknown[] = [];
  const post = spyOn(api, "POST").mockImplementation((async (
    route: string,
    { body }: { body: unknown },
  ) => {
    sent.push([route.split("/").at(-1), body]);
    return answered({ id: "e" });
  }) as never);
  const client = new QueryClient();
  const open = { ...item("a", "alpha", 3), state: "in_review" } as WorkItemFull;
  const page = await mount(
    <QueryClientProvider client={client}>
      <Agents workspaceId="w" item={open} />
    </QueryClientProvider>,
  );
  await settled(client);
  await fire(button(page, "Queue its branch"), "onClick");
  await settled(client);
  await fire(button(page, "Race several engines"), "onClick");
  await typeInto(page.all("input")[0], "codex");
  await fire(page.all("form")[0], "onSubmit");
  await settled(client);
  expect(sent).toEqual([
    ["merge-queue", { work_item_id: "a" }],
    [
      "races",
      {
        prompt: "alpha\n\nabout alpha",
        work_item_id: "a",
        runners: [{ engine: "acp", agent: "codex" }, { engine: "opencode" }],
      },
    ],
  ]);
  await page.unmount();
  post.mockRestore();
  get.mockRestore();
});

const card = (client: QueryClient, open: WorkItemRow) => (
  <QueryClientProvider client={client}>
    <Card
      item={open}
      states={["backlog", "needs_you"]}
      workspaceId="w"
      workspaceSlug="nest"
      projectId="p"
      onOpen={() => {}}
    />
  </QueryClientProvider>
);

test("a card says where its agent's work is when it is on no branch, and so does the panel", async () => {
  const client = new QueryClient();
  const left = {
    ...item("a", "alpha", 3),
    session_id: null,
    uncommitted: {
      branch: "perch/demo-3",
      path: "../p.worktrees/perch-demo-3",
      reason: "secret",
      detail: "bucket.ts",
    },
  } as WorkItemRow;
  const page = await mount(card(client, left));
  const said = () => page.all("p").map((one) => one.textContent);
  expect(said()).toContainEqual(
    expect.stringMatching(/bucket\.ts looks like a credential.*\.\.\/p\.worktrees\/perch-demo-3/),
  );
  await page.render(card(client, { ...left, uncommitted: null }));
  expect(said().join()).not.toContain("worktrees");
  await page.unmount();
});

test("an item whose agent failed can be handed to one again, and one whose agent asks cannot", async () => {
  for (const [state, status, buttons] of [
    ["needs_you", "needs_you", 0],
    ["needs_you", "error", 1],
    // Closed, and opened again: the session it points at is as over as it was.
    ["backlog", "error", 1],
    ["running", "running", 0],
  ] as const) {
    const waiting = { ...item("a", "alpha", 3), state, session_id: "s" } as WorkItemRow;
    const client = new QueryClient();
    client.setQueryData(sessionQuery("s").queryKey, { status } as never);
    const get = spyOn(api, "GET").mockImplementation((async () => answered({ status })) as never);
    const page = await mount(card(client, waiting));
    const hand = page.all("button").filter((one) => one.textContent === "Hand to an agent");
    expect([state, status, hand.length]).toEqual([state, status, buttons]);
    await page.unmount();
    get.mockRestore();
  }
});

test("Work hears about its items, what is counted from them, and the sessions its cards speak of", () => {
  const said = (type: string, payload: unknown, topic = "ws:w") =>
    staleOnBoard({ topic, type, payload }, "w", "p").map(String);
  /** Whether what was said reaches a query: a key is stale with everything under it. */
  const reaches = (stale: string[], query: { queryKey: readonly unknown[] }) =>
    stale.some((key) => String(query.queryKey).startsWith(key));
  const moved = said("work_item.state_changed", { projectId: "p", workItemId: "a" });
  // The columns, the item in the panel, the chart above them and what waits in intake.
  for (const query of [
    workItemsQuery("w", "p"),
    workItemQuery("a"),
    burndownQuery("c"),
    intakeQuery("w", "p"),
  ]) {
    expect(reaches(moved, query)).toBe(true);
  }
  expect(reaches(moved, workItemQuery("b"))).toBe(false);
  expect(reaches(moved, workItemsQuery("w", "other"))).toBe(false);
  // A cycle, a module or a view that somebody else adds or removes.
  expect(said("cycle.created", { projectId: "p" })).toContain("workspace,w,cycles,p");
  expect(said("module.updated", { projectId: "p" })).toEqual(["workspace,w,modules,p"]);
  expect(said("view.removed", { viewId: "v" })).toContain("workspace,w,views,p");
  // An agent that was asking and has failed leaves its item in `needs_you`: only this says so.
  const failed = said("session.status", { sessionId: "s", status: "error" });
  expect(failed).toEqual([String(sessionQuery("s").queryKey)]);
  expect(said("session.status", { sessionId: "s", status: "error" }, "ws:other")).toEqual([]);
  expect(said("message.created", {})).toEqual([]);
});

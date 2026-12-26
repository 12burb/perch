import { expect, mock, test } from "bun:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { type ReactNode, useState } from "react";
import {
  relationsQuery,
  sessionQuery,
  type WorkItemRow,
  workItemsQuery,
} from "../src/lib/queries.ts";
import type { DescriptionProps } from "../src/work/description.tsx";
import { mount } from "./mini-dom.ts";

/** The editor needs a browser; what matters here is that, like it, this keeps what it opened with. */
mock.module("../src/work/description.tsx", () => ({
  default: function Description(props: DescriptionProps) {
    const [opened] = useState(props.text);
    return <pre>{opened}</pre>;
  },
}));
/** A link is an address here; where it leads is the router's, and there is none. */
const router = await import("@tanstack/react-router");
mock.module("@tanstack/react-router", () => ({
  ...router,
  Link: (props: { children: ReactNode }) => <a href="/session">{props.children}</a>,
}));
const { ItemPanel } = await import("../src/work/item-panel.tsx");
const { Card, staleOnBoard } = await import("../src/work/board.tsx");

function item(id: string, title: string, estimate: number): WorkItemRow {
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
  } as unknown as WorkItemRow;
}

test("opening another item shows that item, not what the last one had in its fields", async () => {
  const client = new QueryClient({ defaultOptions: { queries: { staleTime: 60_000 } } });
  const alpha = item("a", "alpha", 3);
  const beta = item("b", "beta", 8);
  for (const one of [alpha, beta]) {
    client.setQueryData(relationsQuery(one.id).queryKey, { relations: [], children: [] } as never);
  }
  const panel = (open: WorkItemRow) => (
    <QueryClientProvider client={client}>
      <ItemPanel
        item={open}
        workspaceId="w"
        projectId="p"
        cycles={[]}
        modules={[]}
        states={["backlog"]}
        resolve={() => undefined}
        onClose={() => {}}
        onOpen={() => {}}
      />
    </QueryClientProvider>
  );
  const page = await mount(panel(alpha));
  const estimate = () => page.all("input").find((one) => one.type === "number")?.value;
  expect(page.all("pre")[0]?.textContent).toBe("about alpha");
  expect(estimate()).toBe("3");

  await page.render(panel(beta));
  expect(page.all("pre")[0]?.textContent).toBe("about beta");
  expect(estimate()).toBe("8");
  await page.unmount();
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
    client.setQueryDefaults(sessionQuery("s").queryKey, { queryFn: async () => ({ status }) });
    const page = await mount(card(client, waiting));
    const hand = page.all("button").filter((one) => one.textContent === "Hand to an agent");
    expect([state, status, hand.length]).toEqual([state, status, buttons]);
    await page.unmount();
  }
});

test("a board hears about its items, and about the sessions its cards speak of", () => {
  const said = (type: string, payload: unknown, topic = "ws:w") =>
    staleOnBoard({ topic, type, payload }, "w", "p");
  const items = [...workItemsQuery("w", "p").queryKey];
  expect(items).toEqual(expect.arrayContaining(said("work_item.updated", {}) ?? ["nothing"]));
  // An agent that was asking and has failed leaves its item in `needs_you`: only this says so.
  const failed = said("session.status", { sessionId: "s", status: "error" });
  expect(failed).toEqual([...sessionQuery("s").queryKey]);
  expect(said("session.status", { sessionId: "s", status: "error" }, "ws:other")).toBeNull();
  expect(said("message.created", {})).toBeNull();
});

import { expect, mock, test } from "bun:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useState } from "react";
import { relationsQuery, type WorkItemRow } from "../src/lib/queries.ts";
import type { DescriptionProps } from "../src/work/description.tsx";
import { mount } from "./mini-dom.ts";

/** The editor needs a browser; what matters here is that, like it, this keeps what it opened with. */
mock.module("../src/work/description.tsx", () => ({
  default: function Description(props: DescriptionProps) {
    const [opened] = useState(props.text);
    return <pre>{opened}</pre>;
  },
}));
const { ItemPanel } = await import("../src/work/item-panel.tsx");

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

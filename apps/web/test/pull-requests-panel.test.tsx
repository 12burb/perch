import { afterEach, expect, spyOn, test } from "bun:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { PullRequestsPanel } from "../src/code/pull-requests-panel.tsx";
import { api } from "../src/lib/api.ts";
import { connectionsQuery } from "../src/lib/queries.ts";
import { fire, mount } from "./mini-dom.ts";

/** A list that was refused is not an empty one: "nothing to review" is only said when it is true. */

const get = spyOn(api, "GET");
afterEach(() => {
  get.mockReset();
});

const NONE = "No open pull requests.";

async function opened(answer: Record<string, unknown>, status: number) {
  const client = new QueryClient({
    defaultOptions: { queries: { staleTime: 60_000, retry: false } },
  });
  client.setQueryData(connectionsQuery("w").queryKey, [
    { id: "c", provider: "github", provider_name: "GitHub", account: "octocat" },
  ] as never);
  let answered: () => void = () => {};
  const waiting = new Promise<void>((resolve) => {
    answered = resolve;
  });
  get.mockImplementation((async () => {
    await waiting;
    return { ...answer, response: new Response(null, { status }) };
  }) as never);
  const page = await mount(
    <QueryClientProvider client={client}>
      <PullRequestsPanel workspaceId="w" projectId="p" />
    </QueryClientProvider>,
  );
  await fire(page.all("select")[0], "onChange", { target: { value: "c" } });
  // Not said while nobody knows yet, either.
  expect(page.text()).not.toContain(NONE);
  answered();
  await act(async () => Bun.sleep(10));
  return page;
}

test("a refused list shows why, and does not say there is nothing open", async () => {
  const message = "this GitHub connection is for https://github.com, and the repository is not";
  const page = await opened({ error: { error: { code: "validation", message } } }, 422);
  const alerts = page.all("p").filter((one) => one.getAttribute("role") === "alert");
  expect(alerts.map((one) => one.textContent)).toEqual([message]);
  expect(page.text()).not.toContain(NONE);
  await page.unmount();
});

test("an empty list still says so", async () => {
  const page = await opened({ data: { pull_requests: [] } }, 200);
  expect(page.text()).toContain(NONE);
  expect(page.all("p").filter((one) => one.getAttribute("role") === "alert")).toEqual([]);
  await page.unmount();
});

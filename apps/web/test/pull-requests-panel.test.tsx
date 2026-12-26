import { afterEach, expect, spyOn, test } from "bun:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { PullRequestsPanel } from "../src/code/pull-requests-panel.tsx";
import { api } from "../src/lib/api.ts";
import { connectionsQuery } from "../src/lib/queries.ts";
import { fire, mount } from "./mini-dom.ts";

/** A list that was refused is not an empty one: "nothing to review" is only said when it is true. */

const get = spyOn(api, "GET");
const post = spyOn(api, "POST");
afterEach(() => {
  get.mockReset();
  post.mockReset();
});

const NONE = "No open pull requests.";

/** Lets what was asked be answered and drawn, for as long as a busy machine takes over it. */
async function until(check: () => boolean): Promise<void> {
  for (let i = 0; i < 300 && !check(); i++) await act(async () => Bun.sleep(10));
}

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
  await until(() => !page.text().includes("Loading"));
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

test("the button says what came of the answer: pushed, or why not", async () => {
  const client = new QueryClient({
    defaultOptions: { queries: { staleTime: 60_000, retry: false } },
  });
  client.setQueryData(connectionsQuery("w").queryKey, [
    { id: "c", provider: "github", provider_name: "GitHub", account: "octocat" },
  ] as never);
  const pull = {
    number: 7,
    title: "An answer",
    url: "https://github.test/o/r/pull/7",
    state: "open",
    draft: false,
    head: { branch: "perch/answer", sha: "s" },
    base: { branch: "main" },
    author: "robin",
    updated_at: "",
    body: "",
    comments: [{ id: 1, path: "a.txt", line: 1, body: "42", author: "wren", diff_hunk: null }],
    reviews: [],
    checks: [],
  };
  let session: { status: string; status_message: string | null } = {
    status: "running",
    status_message: null,
  };
  const ok = (data: unknown) => ({ data, response: new Response(null, { status: 200 }) });
  get.mockImplementation((async (path: string) => {
    if (path === "/api/sessions/{s}") return ok(session);
    return ok(path.endsWith("{number}") ? pull : { pull_requests: [pull] });
  }) as never);
  post.mockImplementation((async () =>
    ok({ session_id: "s1", comments: 1, branch: "perch/answer" })) as never);
  const page = await mount(
    <QueryClientProvider client={client}>
      <PullRequestsPanel workspaceId="w" projectId="p" />
    </QueryClientProvider>,
  );
  const button = (text: string) => page.all("button").find((one) => one.textContent.includes(text));
  const answer = () =>
    page.all("span").find((one) => one.getAttribute("data-testid") === "pr-answer");
  /** The session as the pane beside it hears of it. */
  const now = async (next: { status: string; status_message: string }) => {
    session = next;
    await act(async () => client.invalidateQueries({ queryKey: ["session", "s1"] }));
    await until(() => answer()?.textContent === next.status_message);
  };
  await fire(page.all("select")[0], "onChange", { target: { value: "c" } });
  await until(() => button("An answer") !== undefined);
  await fire(button("An answer"), "onClick");
  await until(() => button("Ask the agent") !== undefined);
  await fire(button("Ask the agent"), "onClick");
  await until(() => answer() !== undefined);
  expect(answer()?.getAttribute("role")).toBe("status");
  expect(answer()?.textContent).toContain("pushed there when it is done");

  await now({ status: "error", status_message: "The answer to #7 was not pushed: a key" });
  expect(answer()?.getAttribute("role")).toBe("alert");
  expect(answer()?.textContent).toBe("The answer to #7 was not pushed: a key");
  await now({ status: "ended", status_message: "Pushed to perch/answer." });
  expect(answer()?.getAttribute("role")).toBe("status");
  expect(answer()?.textContent).toBe("Pushed to perch/answer.");
  await page.unmount();
});

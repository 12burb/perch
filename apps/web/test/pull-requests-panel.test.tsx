import { afterEach, expect, spyOn, test } from "bun:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { PullRequestsPanel } from "../src/code/pull-requests-panel.tsx";
import { api } from "../src/lib/api.ts";
import { connectionsQuery } from "../src/lib/queries.ts";
import { button, fire, type Mounted, mount, settled, typeInto } from "./mini-dom.ts";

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

const alerts = (page: Mounted) =>
  ["p", "div", "span"]
    .flatMap((tag) => page.all(tag))
    .filter((one) => one.getAttribute("role") === "alert")
    .map((one) => one.textContent);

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
  return Object.assign(page, { client });
}

test("a refused list shows why, and does not say there is nothing open", async () => {
  const message = "this GitHub connection is for https://github.com, and the repository is not";
  const page = await opened({ error: { error: { code: "validation", message } } }, 422);
  expect(alerts(page)).toEqual([`${message}Try again`]);
  expect(page.text()).not.toContain(NONE);
  await page.unmount();
});

test("an empty list still says so", async () => {
  const page = await opened({ data: { pull_requests: [] } }, 200);
  expect(page.text()).toContain(NONE);
  expect(alerts(page)).toEqual([]);
  await page.unmount();
});

test("what is written about one pull request stays with it, and so does what went wrong", async () => {
  const row = (number: number) => ({
    number,
    title: `Change ${number}`,
    url: `https://github.com/you/nest/pull/${number}`,
    author: "robin",
    draft: false,
    head: { branch: `b${number}` },
    base: { branch: "main" },
    checks: [],
    comments: [],
    // What Request changes writes: words, and no comment on any line. An approval asks for nothing.
    reviews: [
      { id: 1, author: "wren", state: number === 12 ? "CHANGES_REQUESTED" : "APPROVED", body: "x" },
    ],
  });
  const list = { pull_requests: [row(12), row(15)] };
  const page = await opened({ data: list }, 200);
  get.mockImplementation((async (
    route: string,
    init: { params: { path: { number: number } } },
  ) => ({
    data: route.endsWith("{number}") ? row(init.params.path.number) : list,
    response: new Response(null, { status: 200 }),
  })) as never);
  const sent: { number: number; body: unknown }[] = [];
  let refuse = true;
  post.mockImplementation((async (
    _route: string,
    init: { params: { path: { number: number } }; body: unknown },
  ) => {
    sent.push({ number: init.params.path.number, body: init.body });
    const message = "you cannot review your own pull request";
    return refuse
      ? {
          error: { error: { code: "validation", message } },
          response: new Response(null, { status: 422 }),
        }
      : { data: { ok: true }, response: new Response(null, { status: 200 }) };
  }) as never);
  const settle = () => settled(page.client);
  const show = async (number: number) => {
    await fire(
      page.all("button").find((one) => one.textContent.startsWith(`#${number} `)),
      "onClick",
    );
    await settle();
  };
  const press = async (text: string) => {
    await fire(button(page, text), "onClick");
    await settle();
  };
  const box = () => page.all("textarea")[0];

  const idle = () => button(page, "Ask the agent to address it")?.hasAttribute("disabled");
  await show(12);
  expect(idle()).toBe(false);
  await typeInto(box(), "This breaks sign-in, please revert");
  await press("Request changes");
  expect(page.text()).toContain("you cannot review your own pull request");
  await press("Back to the list");

  await show(15);
  expect(idle()).toBe(true);
  expect(box()?.value).toBe("");
  expect(page.text()).not.toContain("you cannot review your own pull request");
  refuse = false;
  await press("Approve");
  expect(sent.at(-1)).toEqual({ number: 15, body: { connection_id: "c", verdict: "approve" } });
  await press("Back to the list");

  // And the one that was not sent is still there to send.
  await show(12);
  expect(box()?.value).toBe("This breaks sign-in, please revert");
  await press("Request changes");
  expect(sent.at(-1)).toEqual({
    number: 12,
    body: {
      connection_id: "c",
      verdict: "request_changes",
      body: "This breaks sign-in, please revert",
    },
  });
  expect(box()?.value).toBe("");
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
  const named = (text: string) => page.all("button").find((one) => one.textContent.includes(text));
  const answer = () =>
    page.all("span").find((one) => one.getAttribute("data-testid") === "pr-answer");
  /** The session as the pane beside it hears of it. */
  const now = async (next: { status: string; status_message: string }) => {
    session = next;
    await act(async () => client.invalidateQueries({ queryKey: ["session", "s1"] }));
    await until(() => answer()?.textContent === next.status_message);
  };
  await fire(page.all("select")[0], "onChange", { target: { value: "c" } });
  await until(() => named("An answer") !== undefined);
  await fire(named("An answer"), "onClick");
  await until(() => named("Ask the agent") !== undefined);
  await fire(named("Ask the agent"), "onClick");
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

test("a pull request shows who has reviewed it, and what they said", async () => {
  const page = await opened(
    { data: { pull_requests: [{ number: 12, title: "Change", head: {}, base: {} }] } },
    200,
  );
  get.mockImplementation((async () => ({
    data: {
      number: 12,
      title: "Change",
      url: "https://github.com/you/nest/pull/12",
      head: { branch: "b" },
      checks: [
        { name: "test", status: "completed", conclusion: "failure" },
        { name: "e2e", status: "in_progress", conclusion: null },
        { name: "docs", status: "completed", conclusion: "skipped" },
      ],
      truncated: true,
      comments: [],
      reviews: [
        { id: 1, author: "wren", state: "CHANGES_REQUESTED", body: "rename it" },
        { id: 2, author: "robin", state: "APPROVED", body: "" },
      ],
    },
    response: new Response(null, { status: 200 }),
  })) as never);
  await fire(
    page.all("button").find((one) => one.textContent.startsWith("#12")),
    "onClick",
  );
  await settled(page.client);
  const reviews = page
    .all("li")
    .filter((one) => one.getAttribute("data-testid") === "pr-review")
    .map((one) => one.textContent);
  expect(reviews).toEqual(["wrenChanges requestedrename it", "robinApproved"]);
  // In words, and not in a colour alone.
  for (const said of ["test: failed", "e2e: running", "docs: passed"]) {
    expect(page.text()).toContain(said);
  }
  expect(page.text()).toContain("There is more here than Perch reads.");
  await page.unmount();
});

import { afterEach, expect, spyOn, test } from "bun:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { PullRequestsPanel } from "../src/code/pull-requests-panel.tsx";
import { api } from "../src/lib/api.ts";
import { connectionsQuery } from "../src/lib/queries.ts";
import { button, fire, mount, settled, typeInto } from "./mini-dom.ts";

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
  await settled(client);
  return Object.assign(page, { client });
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
  const post = spyOn(api, "POST").mockImplementation((async (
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

  await show(12);
  await typeInto(box(), "This breaks sign-in, please revert");
  await press("Request changes");
  expect(page.text()).toContain("you cannot review your own pull request");
  await press("Back to the list");

  await show(15);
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
  post.mockRestore();
  await page.unmount();
});

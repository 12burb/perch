import { afterEach, expect, spyOn, test } from "bun:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { RepoAddress } from "../src/code/repo-address.tsx";
import { DeployPanel } from "../src/code/ship-panel.tsx";
import { api } from "../src/lib/api.ts";
import { channelsQuery, connectionsQuery, projectsQuery } from "../src/lib/queries.ts";
import { fire, type Mounted, mount, typeInto } from "./mini-dom.ts";

/** Where a project says its repository is, and changing it in the Git panel (ADR-0200). */

const get = spyOn(api, "GET");
const patch = spyOn(api, "PATCH");
const post = spyOn(api, "POST");
afterEach(() => {
  post.mockReset();
  get.mockReset();
  patch.mockReset();
});

const SSH = "git@github.com-work:o/r.git";
const HTTPS = "https://github.com/o/r.git";

const project = (repo_url: string | null) => ({ id: "p", status: "ready", repo_url });

async function shown(repo_url: string | null): Promise<{ page: Mounted; client: QueryClient }> {
  const client = new QueryClient({
    defaultOptions: { queries: { staleTime: 60_000, retry: false } },
  });
  client.setQueryData(projectsQuery("w").queryKey, [project(repo_url)] as never);
  const page = await mount(
    <QueryClientProvider client={client}>
      <RepoAddress workspaceId="w" projectId="p" />
    </QueryClientProvider>,
  );
  return { page, client };
}

const button = (page: Mounted, name: string) =>
  page.all("button").find((one) => one.textContent === name);

const refusal = (message: string, details?: Record<string, unknown>) =>
  ({
    error: { error: { code: "validation", message, ...(details ? { details } : {}) } },
    response: new Response(null, { status: 422 }),
  }) as never;

test("the address is shown, and a refused change says what it needs and keeps what was typed", async () => {
  const { page, client } = await shown(SSH);
  client.setQueryData(["pull-requests", "w", "p", "c"], { pull_requests: ["the old one's"] });
  expect(page.text()).toContain(SSH);
  expect(page.all("input")).toEqual([]);

  await fire(button(page, "Change address"), "onClick");
  const input = () => page.all("input")[0];
  expect(input()?.value).toBe(SSH);
  // The remote is the checkout's, and not changed from here: said before anybody finds out.
  expect(page.text()).toContain("git remote set-url origin");

  patch.mockResolvedValue(refusal("put the token in auth, not in repo_url", { field: "repo_url" }));
  await typeInto(input(), " https://me:ghp_x@github.com/o/r.git ");
  await fire(page.all("form")[0], "onSubmit");
  await act(async () => Bun.sleep(5));
  expect(patch.mock.calls[0]?.[1]).toMatchObject({
    params: { path: { ws: "w", project: "p" } },
    body: { repo_url: "https://me:ghp_x@github.com/o/r.git" },
  });
  const alerts = () => page.all("p").filter((one) => one.getAttribute("role") === "alert");
  expect(alerts()).toHaveLength(1);
  expect(alerts()[0]?.textContent).toContain("https address");
  expect(alerts()[0]?.textContent).toContain("git@github.com:you/nest.git");
  expect(alerts()[0]?.textContent).toContain("token");
  expect(alerts()[0]?.textContent).not.toContain("repo_url");
  expect(input()?.value).toContain("ghp_x");

  // Any other refusal is the api's own to explain.
  patch.mockResolvedValue(refusal("not a member of this workspace"));
  await fire(page.all("form")[0], "onSubmit");
  await act(async () => Bun.sleep(5));
  expect(alerts().map((one) => one.textContent)).toEqual(["not a member of this workspace"]);

  patch.mockResolvedValue({
    data: project(HTTPS),
    response: new Response(null, { status: 200 }),
  } as never);
  get.mockResolvedValue({
    data: { projects: [project(HTTPS)] },
    response: new Response(null, { status: 200 }),
  } as never);
  await typeInto(input(), HTTPS);
  await fire(page.all("form")[0], "onSubmit");
  await act(async () => Bun.sleep(10));
  expect(page.all("input")).toEqual([]);
  expect(page.text()).toContain(HTTPS);
  expect(page.text()).not.toContain(SSH);
  // What was read for the other repository is not this one's.
  expect(client.getQueryData(["pull-requests", "w", "p", "c"])).toBeUndefined();
  await page.unmount();
});

test("a project that never said where it is can, and a change can be let go", async () => {
  const { page } = await shown(null);
  await fire(button(page, "Add address"), "onClick");
  expect(page.all("input")[0]?.value).toBe("");
  // Nothing typed is nothing to send.
  await fire(page.all("form")[0], "onSubmit");
  expect(patch).not.toHaveBeenCalled();
  await fire(button(page, "Cancel"), "onClick");
  expect(page.all("input")).toEqual([]);
  expect(button(page, "Add address")).toBeDefined();
  await page.unmount();
});

test("the deploy panel offers what the policy lets this person do, and only channels they write in", async () => {
  const client = new QueryClient({
    defaultOptions: { queries: { staleTime: 60_000, retry: false } },
  });
  client.setQueryData(projectsQuery("w").queryKey, [project(HTTPS)] as never);
  client.setQueryData(connectionsQuery("w").queryKey, [
    { id: "c", provider: "vercel", provider_name: "Vercel", account: "nest" },
  ] as never);
  client.setQueryData(channelsQuery("w").queryKey, [
    { id: "1", name: "old-news", member: true, archived: true },
    { id: "2", name: "not-mine", member: false, archived: false },
    { id: "3", name: "ship", member: true, archived: false },
  ] as never);
  post.mockImplementation((async (_: string, asked: { body: { request: { target: string } } }) => ({
    data: { allow: asked.body.request.target === "preview", rule: null, reason: null },
    response: new Response(null, { status: 200 }),
  })) as never);
  const page = await mount(
    <QueryClientProvider client={client}>
      <DeployPanel workspaceId="w" projectId="p" />
    </QueryClientProvider>,
  );
  await act(async () => Bun.sleep(20));
  expect(page.text()).toContain("#ship");
  expect(page.text()).not.toContain("old-news");
  expect(page.text()).not.toContain("not-mine");
  const press = () => button(page, "Deploy");
  expect(press()?.hasAttribute("disabled")).toBe(false);
  await fire(page.all("select")[2], "onChange", { target: { value: "production" } });
  expect(press()?.hasAttribute("disabled")).toBe(true);
  expect(page.text()).toContain("Deploying to production is an admin's here");
  await page.unmount();
});

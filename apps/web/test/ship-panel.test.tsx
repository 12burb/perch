import { afterAll, afterEach, expect, spyOn, test } from "bun:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { useDeploys } from "../src/code/deploy-store.ts";
import { DbPanel, DeployPanel } from "../src/code/ship-panel.tsx";
import { api } from "../src/lib/api.ts";
import { channelsQuery, connectionsQuery, projectsQuery } from "../src/lib/queries.ts";
import { button, fire, mount, settled, typeInto } from "./mini-dom.ts";

/** The Deploy and Database tabs of the drawer. */

const get = spyOn(api, "GET");
const post = spyOn(api, "POST");
afterEach(() => {
  get.mockReset();
  post.mockReset();
  useDeploys.setState({ last: {} });
});
afterAll(() => {
  get.mockRestore();
  post.mockRestore();
});
const ok = (data: unknown) => ({ data, response: new Response(null, { status: 200 }) });

async function shown(node: ReactNode) {
  const client = new QueryClient({
    defaultOptions: { queries: { staleTime: 60_000, retry: false } },
  });
  const connection = (id: string, provider: string) => ({ id, provider, account: id });
  client.setQueryData(connectionsQuery("w").queryKey, [
    connection("staging", "supabase"),
    connection("production", "supabase"),
    connection("ours", "vercel"),
    connection("theirs", "vercel"),
  ] as never);
  client.setQueryData(channelsQuery("w").queryKey, [
    { id: "ch", name: "deploys", member: true, archived: false },
  ] as never);
  client.setQueryData(projectsQuery("w").queryKey, [
    { id: "p", repo_url: "https://x/o/r" },
  ] as never);
  const page = await mount(<QueryClientProvider client={client}>{node}</QueryClientProvider>);
  await settled(client);
  return { page, client };
}

test("a row's json is json, its null is not an empty string, and it goes with its connection", async () => {
  get.mockResolvedValue(ok({ tables: [] }) as never);
  post.mockResolvedValue(
    ok({ columns: ["a", "b", "c"], rows: [{ a: { b: 1 }, b: "", c: null }] }) as never,
  );
  const { page, client } = await shown(<DbPanel workspaceId="w" />);
  await typeInto(page.all("input")[0], "select * from birds");
  await fire(button(page, "Run"), "onClick");
  await settled(client);
  expect(page.all("td").map((one) => one.textContent)).toEqual(['{"b":1}', "", "null"]);

  await fire(page.all("select")[0], "onChange", { target: { value: "production" } });
  await settled(client);
  expect(page.all("td")).toEqual([]);

  // Nothing found is said, and is not a table with nothing around it.
  post.mockResolvedValue(ok({ columns: [], rows: [] }) as never);
  await fire(button(page, "Run"), "onClick");
  await settled(client);
  expect(page.text()).toContain("No rows.");
  await page.unmount();
});

test("a deploy is still there when its tab is opened again, and is asked for where it was made", async () => {
  const deployment = { id: "d", target: "preview", url: null, message_id: "m" };
  post.mockResolvedValue(ok({ ...deployment, state: "building" }) as never);
  const first = await shown(<DeployPanel workspaceId="w" projectId="p" />);
  await fire(button(first.page, "Deploy"), "onClick");
  await settled(first.client);
  expect(first.page.text()).toContain("Building");
  await first.page.unmount();

  const second = await shown(<DeployPanel workspaceId="w" projectId="p" />);
  expect(second.page.text()).toContain("Building");
  // Whatever is picked for the next one, this one is asked of its own provider.
  await fire(second.page.all("select")[0], "onChange", { target: { value: "theirs" } });
  post.mockResolvedValue(ok({ ...deployment, state: "ready", url: "https://nest.test" }) as never);
  await fire(button(second.page, "Check again"), "onClick");
  await settled(second.client);
  expect(post.mock.calls.at(-1)?.[1]).toMatchObject({
    body: { connection_id: "ours", message_id: "m" },
  });
  expect(second.page.text()).toContain("https://nest.test");
  await second.page.unmount();
});

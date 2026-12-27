import { afterAll, afterEach, describe, expect, spyOn, test } from "bun:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { BrainsSection } from "../src/components/brains-section.tsx";
import { ByoApp, ConnectionList } from "../src/components/connections-section.tsx";
import { api } from "../src/lib/api.ts";
import {
  type ConnectionProviderRow,
  catalogQuery,
  connectionsQuery,
  credentialsQuery,
  modelProfilesQuery,
  providersQuery,
} from "../src/lib/queries.ts";
import { button, fire, mount, settled, typeInto } from "./mini-dom.ts";

/** What a screen said of the last try is not said of the next one, nor of something else. */

const post = spyOn(api, "POST");
const get = spyOn(api, "GET");
afterAll(() => {
  post.mockRestore();
  get.mockRestore();
});
afterEach(() => {
  post.mockReset();
  get.mockReset();
});
const answers = (status: number, data: unknown) =>
  ({
    ...(status < 400
      ? { data }
      : { error: { error: { code: "bad_gateway", message: "it said no" } } }),
    response: new Response(null, { status }),
  }) as never;
const client = () =>
  new QueryClient({ defaultOptions: { queries: { staleTime: 60_000, retry: false } } });

describe("testing again", () => {
  test("a connection that fails now does not say that it works", async () => {
    const queries = client();
    const row = {
      id: "c1",
      provider_name: "GitHub",
      account: "di",
      kind: "token",
      owner_type: "user",
      status: "ok",
    };
    queries.setQueryData(connectionsQuery("w").queryKey, [row] as never);
    const stale = spyOn(queries, "invalidateQueries");
    const page = await mount(
      <QueryClientProvider client={queries}>
        <ConnectionList workspaceId="w" rows={[row] as never} />
      </QueryClientProvider>,
    );
    const said = () => page.all("span").filter((one) => one.getAttribute("role") === "status");
    post.mockResolvedValue(answers(200, { account: "di" }));
    await fire(button(page, "Test"), "onClick");
    await settled(queries);
    expect(said()).toHaveLength(1);
    stale.mockClear();
    post.mockResolvedValue(answers(502, null));
    await fire(button(page, "Test"), "onClick");
    await settled(queries);
    expect(said()).toHaveLength(0);
    expect(page.text()).toContain("it said no");
    // The api has marked the row by now, and the badge is in the list.
    expect(stale).toHaveBeenCalled();
    await page.unmount();
  });

  test("nor does a model provider's key", async () => {
    const queries = client();
    const row = { id: "k1", label: "mine", provider_name: "OpenAI", scope: "user", status: "ok" };
    queries.setQueryData(credentialsQuery("w").queryKey, [row] as never);
    queries.setQueryData(modelProfilesQuery("w").queryKey, []);
    queries.setQueryData(providersQuery("w").queryKey, { providers: [], ollama: null });
    let status = 200;
    get.mockImplementation((async (path: string) =>
      path.endsWith("/models")
        ? answers(status, { models: [{ id: "m" }] })
        : answers(200, {
            credentials: [row],
            profiles: [],
            providers: [],
            ollama: null,
          })) as never);
    expect(catalogQuery("w", "k1").queryKey.length).toBeGreaterThan(0);
    const page = await mount(
      <QueryClientProvider client={queries}>
        <BrainsSection workspaceId="w" canAdmin />
      </QueryClientProvider>,
    );
    const said = () => page.all("span").filter((one) => one.getAttribute("role") === "status");
    await fire(button(page, "Test"), "onClick");
    await settled(queries);
    expect(said()).toHaveLength(1);
    status = 502;
    await fire(button(page, "Test"), "onClick");
    await settled(queries);
    expect(said()).toHaveLength(0);
    expect(page.text()).toContain("it said no");
    await page.unmount();
  });
});

test("an app registered for one service is not another's, and its secret leaves the form", async () => {
  const provider = (id: string) => ({ id, callback_url: "https://p/cb" }) as ConnectionProviderRow;
  const queries = client();
  const show = (id: string) => (
    <QueryClientProvider client={queries}>
      <ByoApp workspaceId="w" canAdmin provider={provider(id)} />
    </QueryClientProvider>
  );
  const page = await mount(show("notion"));
  const inputs = () => page.all("input").map((one) => one.value);
  const badge = () =>
    page.all("span").some((one) => one.getAttribute("data-testid") === "app-saved");
  post.mockResolvedValue(answers(201, {}));
  await typeInto(page.all("input")[0], "client-1");
  await typeInto(page.all("input")[1], "secret-1");
  // Enter saves the app, and does not send the form around it.
  let kept = false;
  await fire(page.all("input")[1], "onKeyDown", {
    key: "Enter",
    preventDefault: () => {
      kept = true;
    },
  });
  await settled(queries);
  expect(kept).toBe(true);
  expect(post.mock.calls[0]?.[1]).toMatchObject({
    body: { provider: "notion", client_id: "client-1", client_secret: "secret-1" },
  });
  expect(inputs()).toEqual(["", ""]);
  expect(badge()).toBe(true);
  // Typing the next one is not saved yet.
  await typeInto(page.all("input")[0], "client-2");
  expect(badge()).toBe(false);
  await page.render(show("linear"));
  expect(inputs()).toEqual(["", ""]);
  await page.unmount();
});

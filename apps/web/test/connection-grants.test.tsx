import "@perch/ui/i18n/settings";
import { afterAll, expect, mock, spyOn, test } from "bun:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { api } from "../src/lib/api.ts";
import {
  botsQuery,
  type ConnectionProviderRow,
  type ConnectionRow,
  channelsQuery,
  connectionGrantsQuery,
  connectionToolsQuery,
  oauthClientsQuery,
} from "../src/lib/queries.ts";
import { button, fire, type Mounted, mount, PlainDialog, settled } from "./mini-dom.ts";

const ui = { ...(await import("@perch/ui")) };
mock.module("@perch/ui", () => ({ ...ui, Dialog: PlainDialog }));
const { ByoApp, ConnectionList, Grants } = await import(
  "../src/components/connections-section.tsx"
);

const spies = [spyOn(api, "GET"), spyOn(api, "POST"), spyOn(api, "DELETE")] as const;
const [get, post, del] = spies;
afterAll(() => {
  for (const spy of spies) spy.mockRestore();
  mock.module("@perch/ui", () => ui);
});
const answers = (data: unknown) =>
  ({ data, response: new Response(null, { status: 200 }) }) as never;

/** Who may use a connection: what somebody gave out is listed, what came with a session is counted. */
test("the sessions that have a connection are a number, however many there are", async () => {
  const show = async (subjects: [string, string][]) => {
    const client = new QueryClient({ defaultOptions: { queries: { staleTime: 60_000 } } });
    client.setQueryData(botsQuery("w").queryKey, [{ id: "b1", name: "Deputy" }] as never);
    client.setQueryData(
      connectionGrantsQuery("w", "c").queryKey,
      subjects.map(([subject_type, subject_id]) => ({
        id: `g-${subject_id}`,
        subject_type,
        subject_id,
        obo: true,
      })) as never,
    );
    const page = await mount(
      <QueryClientProvider client={client}>
        <Grants workspaceId="w" row={{ id: "c", owner_type: "user" } as ConnectionRow} />
      </QueryClientProvider>,
    );
    const seen = {
      rows: page.all("li").map((one) => one.textContent ?? ""),
      said: page.all("p").map((one) => one.textContent ?? ""),
    };
    await page.unmount();
    return seen;
  };
  const sessions = Array.from({ length: 300 }, (_, n): [string, string] => ["session", `s${n}`]);

  const many = await show([...sessions, ["bot", "b1"]]);
  expect(many.rows).toHaveLength(1);
  expect(many.rows[0]).toContain("Deputy");
  expect(many.said).toContain(
    "Open coding sessions that have it: 300. Each loses it when it ends.",
  );
  // Sessions alone are not nobody.
  expect((await show(sessions)).said).not.toContain("Nothing may use it yet.");
  expect((await show([])).said).toContain("Nothing may use it yet.");
});

/** A control by the words around it, the way somebody finds it. */
const labelled = (page: Mounted, tag: string, label: string) =>
  page.all(tag).find((one) => one.getAttribute("aria-label") === label);
const ticked = (page: Mounted, label: string) =>
  page.all("label").find((one) => one.textContent === label)?.childNodes[0] as ReturnType<
    typeof button
  >;
const pick = (page: Mounted, label: string, value: string) =>
  fire(labelled(page, "select", label), "onChange", { target: { value } });

test("what a grant allows is on the page, and is set and changed there", async () => {
  const client = new QueryClient({
    defaultOptions: { queries: { staleTime: 60_000, retry: false } },
  });
  client.setQueryData(botsQuery("w").queryKey, [
    { id: "b1", name: "Deputy" },
    { id: "b2", name: "Scout" },
  ] as never);
  client.setQueryData(channelsQuery("w").queryKey, [
    { id: "c-ops", name: "ops" },
    { id: "c-all", name: "general" },
  ] as never);
  client.setQueryData(connectionToolsQuery("w", "c").queryKey, [
    { name: "create_issue", description: "Open an issue" },
    { name: "delete_repo", description: null },
    { name: "list_issues", description: null },
  ]);
  let grants: Record<string, unknown>[] = [
    {
      id: "g1",
      subject_type: "bot",
      subject_id: "b1",
      obo: false,
      allowed_tools: ["list_issues", "merge"],
      requires_permission: ["merge"],
      channels: ["#Ops"],
    },
  ];
  client.setQueryData(connectionGrantsQuery("w", "c").queryKey, grants as never);
  get.mockImplementation((async () => answers({ grants })) as never);
  post.mockImplementation((async (_path: string, { body }: { body: Record<string, unknown> }) => {
    const id = `g-${String(body.subject_id)}`;
    grants = [...grants.filter((one) => one.subject_id !== body.subject_id), { ...body, id }];
    return answers({});
  }) as never);
  const page = await mount(
    <QueryClientProvider client={client}>
      <Grants workspaceId="w" row={{ id: "c", owner_type: "workspace" } as ConnectionRow} />
    </QueryClientProvider>,
  );
  const rows = () =>
    page
      .all("li")
      .filter((one) => one.getAttribute("data-testid") === "grant")
      .map((one) => one.textContent ?? "");
  const [deputy] = rows();
  expect(deputy).toContain("Tools: list_issues, merge");
  expect(deputy).toContain("Asks a person first: merge");
  expect(deputy).toContain("Only in #ops");
  // The bot that has it is not offered again, where a second grant would look like a first.
  expect(page.all("option").map((one) => one.textContent)).toEqual(["Scout"]);

  // Two tools, one of them only when somebody agrees, in one channel.
  const limits = page.all("button").filter((one) => one.textContent === "Limits");
  await fire(limits.at(-1), "onClick");
  const untick = async (label: string) =>
    fire(ticked(page, label), "onChange", { target: { checked: false } });
  await untick("Every tool, and any it gets later");
  await untick("In every channel it is in");
  // Nothing is not a grant.
  expect(button(page, "Grant")?.getAttribute("disabled")).not.toBeNull();
  await pick(page, "What it may do with list_issues", "yes");
  await pick(page, "What it may do with create_issue", "ask");
  await fire(ticked(page, "#general"), "onChange", { target: { checked: true } });
  await fire(button(page, "Grant"), "onClick");
  await settled(client);
  expect(post.mock.calls.at(-1)?.[1]).toMatchObject({
    body: {
      subject_type: "bot",
      subject_id: "b2",
      obo: false,
      allowed_tools: ["create_issue", "list_issues"],
      requires_permission: ["create_issue"],
      channels: ["c-all"],
    },
  });
  const scout = rows().find((one) => one.includes("Scout"));
  expect(scout).toContain("Tools: create_issue, list_issues");
  expect(scout).toContain("Asks a person first: create_issue");
  expect(scout).toContain("Only in #general");

  // Changing one starts from what it says, a tool the provider no longer has included.
  await fire(labelled(page, "button", "Limits for Deputy"), "onClick");
  const merge = labelled(page, "select", "What it may do with merge");
  expect(merge?.options.find((one) => one.selected)?.textContent).toBe("Asks a person first");
  await pick(page, "What it may do with merge", "no");
  await fire(ticked(page, "In every channel it is in"), "onChange", { target: { checked: true } });
  await fire(button(page, "Save"), "onClick");
  await settled(client);
  expect(post.mock.calls.at(-1)?.[1]).toMatchObject({
    body: {
      subject_id: "b1",
      allowed_tools: ["list_issues"],
      requires_permission: null,
      channels: null,
    },
  });
  await page.unmount();
});

test("a tool that is only asked about is not one the grant allows, and saving does not make it one", async () => {
  const client = new QueryClient({
    defaultOptions: { queries: { staleTime: 60_000, retry: false } },
  });
  client.setQueryData(botsQuery("w").queryKey, [{ id: "b1", name: "Deputy" }] as never);
  client.setQueryData(channelsQuery("w").queryKey, [] as never);
  client.setQueryData(connectionToolsQuery("w", "c").queryKey, [
    { name: "execute_sql", description: null },
    { name: "list_tables", description: null },
  ]);
  const grant = {
    id: "g1",
    subject_type: "bot",
    subject_id: "b1",
    obo: false,
    allowed_tools: ["list_tables"],
    requires_permission: ["execute_sql"],
    channels: null,
  };
  client.setQueryData(connectionGrantsQuery("w", "c").queryKey, [grant] as never);
  get.mockImplementation((async () => answers({ grants: [grant] })) as never);
  post.mockImplementation((async () => answers({})) as never);
  const page = await mount(
    <QueryClientProvider client={client}>
      <Grants workspaceId="w" row={{ id: "c", owner_type: "workspace" } as ConnectionRow} />
    </QueryClientProvider>,
  );
  expect(page.text()).toContain("Tools: list_tables");
  expect(page.text()).not.toContain("Asks a person first");
  await fire(labelled(page, "button", "Limits for Deputy"), "onClick");
  await fire(button(page, "Save"), "onClick");
  await settled(client);
  expect(post.mock.calls.at(-1)?.[1]).toMatchObject({
    body: { allowed_tools: ["list_tables"], requires_permission: null },
  });
  await page.unmount();
});

test("a connection says what became of it, and is tested only where there is a test", async () => {
  const row = (id: string, more: Record<string, unknown>) => ({
    id,
    provider_name: id,
    kind: "token",
    owner_type: "user",
    status: "active",
    testable: true,
    ...more,
  });
  const page = await mount(
    <QueryClientProvider client={new QueryClient()}>
      <ConnectionList
        workspaceId="w"
        rows={
          [
            row("Works", {}),
            row("Refused", { status: "invalid" }),
            row("Old", { status: "expired" }),
            row("Away", { status: "unreachable" }),
            row("Linear", { testable: false }),
          ] as never
        }
      />
    </QueryClientProvider>,
  );
  const said = page.all("li").map((one) => one.textContent ?? "");
  expect(said[0]).not.toMatch(/Not accepted|run out|reached/);
  expect(said[1]).toContain("Not accepted");
  expect(said[2]).toContain("Has run out");
  expect(said[3]).toContain("Could not be reached");
  expect(said[4]).toContain("Checked when it is used");
  expect(page.all("button").filter((one) => one.textContent === "Test")).toHaveLength(4);
  await page.unmount();
});

test("an app that is registered is shown, says that it has a secret, and can be removed", async () => {
  const client = new QueryClient({ defaultOptions: { queries: { staleTime: 60_000 } } });
  const app = { provider: "jira", client_id: "app-1", has_secret: true, instance: false };
  client.setQueryData(oauthClientsQuery("w").queryKey, [app] as never);
  get.mockResolvedValue(answers({ clients: [] }));
  del.mockResolvedValue(answers(undefined));
  const provider = { id: "jira", name: "Jira", callback_url: "https://p/cb" };
  const show = (canAdmin: boolean) => (
    <QueryClientProvider client={client}>
      <ByoApp workspaceId="w" canAdmin={canAdmin} provider={provider as ConnectionProviderRow} />
    </QueryClientProvider>
  );
  const page = await mount(show(false));
  expect(page.text()).toContain("Registered: app-1, with a secret");
  expect(page.text()).toContain("Leave empty to keep the one that is stored.");
  expect(labelled(page, "button", "Remove the Jira app")).toBeUndefined();
  await page.render(show(true));
  await fire(labelled(page, "button", "Remove the Jira app"), "onClick");
  await settled(client);
  // Its secret is not to be had back from here, so it asks first.
  expect(page.text()).toContain("Remove your Jira app?");
  expect(del).not.toHaveBeenCalled();
  await fire(
    page
      .all("button")
      .filter((one) => one.textContent === "Remove")
      .at(-1),
    "onClick",
  );
  await settled(client);
  expect(del.mock.calls[0]?.[1]).toMatchObject({ params: { path: { ws: "w", provider: "jira" } } });
  expect(page.text()).not.toContain("app-1");
  await page.unmount();
});

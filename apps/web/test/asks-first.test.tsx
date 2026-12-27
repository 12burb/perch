import { afterAll, afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterContextProvider,
} from "@tanstack/react-router";
import type { ReactNode } from "react";
import { api } from "../src/lib/api.ts";
import { type Mounted, mount, PlainDialog, settled } from "./mini-dom.ts";

/** Nothing that cannot be undone happens on one click: it asks first, and says what goes. */

const ui = { ...(await import("@perch/ui")) };
mock.module("@perch/ui", () => ({ ...ui, Dialog: PlainDialog }));
const { ProjectList, NewProjectSection, ProjectsMain } = await import("../src/code/projects.tsx");
const { MembersSection } = await import("../src/components/members-section.tsx");
const { RunnerList } = await import("../src/components/runner-list.tsx");
const { ConnectionList } = await import("../src/components/connections-section.tsx");
const { WebhooksSection } = await import("../src/components/webhooks-section.tsx");
const { BrainsSection } = await import("../src/components/brains-section.tsx");
const { BotTokens } = await import("../src/components/bots-section.tsx");
const { Tokens } = await import("../src/components/tokens-section.tsx");
const { RaceCard } = await import("../src/chat/race-card.tsx");
const { fire } = await import("./mini-dom.ts");

const spies = [spyOn(api, "GET"), spyOn(api, "POST"), spyOn(api, "PUT"), spyOn(api, "DELETE")];
afterEach(() => {
  for (const spy of spies) spy.mockReset();
});
afterAll(() => {
  for (const spy of spies) spy.mockRestore();
  mock.module("@perch/ui", () => ui);
});

const project = {
  id: "p",
  key: "nest",
  name: "Nest",
  status: "ready",
  default_branch: "main",
  default_engine: "opencode",
  runner_id: null,
};
const profile = { id: "m", name: "Fast", model_id: "mini", default_for: null };

/** What the api has, by the last word of the path. */
const HAS: Record<string, unknown> = {
  projects: { projects: [project] },
  env: { vars: [{ key: "STRIPE_KEY", source: "manual" }] },
  "deploy-key": { public_key: "ssh-ed25519 AAAA", fingerprint: "SHA256:x" },
  members: {
    members: [
      { user_id: "me", name: "Di", handle: "di", email: "di@example.test", role: "owner" },
      { user_id: "ed", name: "Ed", handle: "ed", email: "ed@example.test", role: "member" },
    ],
  },
  runners: { runners: [{ id: "r", name: "Laptop", kind: "local", owner_user_id: "me" }] },
  credentials: {
    credentials: [{ id: "k", label: "Work key", provider_name: "OpenAI", scope: "user" }],
  },
  providers: { providers: [], ollama: null },
  "model-profiles": { profiles: [profile], model_profiles: [profile] },
  tokens: { tokens: [{ id: "t", name: "ci", scopes: ["read"], hint: "" }] },
  connections: { connections: [] },
  "connection-providers": { providers: [] },
  webhooks: {
    webhooks: [{ id: "h", name: "Payments", provider: "stripe", url: "https://p/hooks/h" }],
  },
  templates: { templates: [] },
  "{id}": { id: "race", state: "running", entrants: [] },
  me: { id: "me", name: "Di" },
};

async function shown(node: ReactNode) {
  const [get, ...writes] = spies;
  get?.mockImplementation((async (route: string) => ({
    data: HAS[route.split("/").at(-1) ?? ""] ?? {},
    response: new Response(null, { status: 200 }),
  })) as never);
  for (const write of writes) {
    write.mockImplementation((async () => ({
      data: { profiles: [] },
      response: new Response(null, { status: 200 }),
    })) as never);
  }
  const queries = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const router = createRouter({
    routeTree: createRootRoute(),
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
  const page = await mount(
    <QueryClientProvider client={queries}>
      <RouterContextProvider router={router as never}>{node as never}</RouterContextProvider>
    </QueryClientProvider>,
  );
  await settled(queries);
  return { page, queries };
}

const sent = () => spies.slice(1).reduce((all, spy) => all + spy.mock.calls.length, 0);
const labelled = (page: Mounted, label: string) =>
  page
    .all("button")
    .find((one) => one.getAttribute("aria-label") === label || one.textContent === label);

/** The form of a clone that goes by the workspace's deploy key, which is where the key is. */
async function toDeployKey(page: Mounted) {
  const clone = page.all("label").find((one) => one.textContent === "Clone a repository");
  await fire(clone?.childNodes[0] as never, "onChange");
  const auth = page.all("select").find((one) => one.getAttribute("name") === "auth");
  await fire(auth, "onChange", { currentTarget: { value: "deploy_key" } });
}

describe("asks first", () => {
  const cases: {
    what: string;
    node: ReactNode;
    /** Pressed on the way to it. */
    first?: (page: Mounted) => Promise<void>;
    press: string;
    title: string;
    says: string;
    confirm: string;
  }[] = [
    {
      what: "deleting a project",
      node: <ProjectList workspaceId="w" workspaceSlug="w" canDelete />,
      press: "Delete Nest",
      title: "Delete Nest?",
      says: "changes nobody pushed",
      confirm: "Delete the project",
    },
    {
      what: "deleting a value of a project's environment",
      node: <ProjectsMain workspaceId="w" workspaceSlug="w" canAdmin />,
      press: "Remove STRIPE_KEY",
      title: "Delete STRIPE_KEY?",
      says: "cannot give it back",
      confirm: "Delete",
    },
    {
      what: "rotating the deploy key",
      node: <NewProjectSection workspaceId="w" canRotateKey />,
      first: toDeployKey,
      press: "Rotate key",
      title: "Rotate the deploy key?",
      says: "Every repository that has it needs the new one",
      confirm: "Rotate key",
    },
    {
      what: "taking away an endpoint that a provider posts to",
      node: <WebhooksSection workspaceId="w" />,
      press: "Remove Payments",
      title: "Remove Payments?",
      says: "another address and another secret",
      confirm: "Remove",
    },
    {
      what: "taking somebody out of the workspace",
      node: <MembersSection workspaceId="w" workspaceName="Nest" myId="me" myRole="owner" />,
      press: "Remove Ed",
      title: "Remove Ed from the workspace?",
      says: "Only a new invite",
      confirm: "Remove from the workspace",
    },
    {
      what: "leaving the workspace",
      node: <MembersSection workspaceId="w" workspaceName="Nest" myId="me" myRole="owner" />,
      press: "Leave workspace",
      title: "Leave Nest?",
      says: "Only a new invite",
      confirm: "Leave workspace",
    },
    {
      what: "removing a machine",
      node: <RunnerList workspaceId="w" myId="me" canAdmin />,
      press: "Remove Laptop",
      title: "Remove Laptop?",
      says: "its token stops working",
      confirm: "Remove",
    },
    {
      what: "disconnecting a service",
      node: (
        <ConnectionList
          workspaceId="w"
          rows={[{ id: "c", provider_name: "GitHub", account: "octocat" } as never]}
        />
      ),
      press: "Disconnect octocat",
      title: "Disconnect octocat?",
      says: "forgets its token",
      confirm: "Disconnect",
    },
    {
      what: "removing a key",
      node: <BrainsSection workspaceId="w" canAdmin />,
      press: "Remove Work key",
      title: "Remove Work key?",
      says: "forgets the key",
      confirm: "Remove",
    },
    {
      what: "revoking a bot's token",
      node: <BotTokens workspaceId="w" botId="b" />,
      press: "Revoke ci",
      title: "Revoke ci?",
      says: "refused from now on",
      confirm: "Revoke",
    },
    {
      what: "deleting a token of one's own",
      node: <Tokens />,
      press: "Revoke token ci",
      title: "Delete the token ci?",
      says: "refused from now on",
      confirm: "Delete",
    },
    {
      what: "calling a race off",
      node: <RaceCard block={{ raceId: "race", state: "running" }} authorType="system" />,
      press: "Call off this race: stop who is still working",
      title: "Call this race off?",
      says: "cannot be taken up again",
      confirm: "Call off",
    },
  ];
  for (const one of cases) {
    test(one.what, async () => {
      const { page, queries } = await shown(one.node);
      await one.first?.(page);
      await settled(queries);
      const dialog = () => page.all("dialog")[0];
      const inside = (text: string) =>
        page
          .all("button")
          .find((button) => dialog()?.contains(button) && button.textContent === text);

      await fire(labelled(page, one.press), "onClick");
      expect(sent()).toBe(0);
      expect(dialog()?.textContent).toContain(one.title);
      expect(dialog()?.textContent).toContain(one.says);

      // Not doing it does nothing.
      await fire(page.all("button").filter((button) => dialog()?.contains(button))[0], "onClick");
      expect(dialog()).toBeUndefined();
      expect(sent()).toBe(0);

      await fire(labelled(page, one.press), "onClick");
      await fire(inside(one.confirm), "onClick");
      await settled(queries);
      expect(dialog()).toBeUndefined();
      expect(sent()).toBe(1);
      await page.unmount();
    });
  }
});

test("a key that could not be read or rotated says so", async () => {
  const { page, queries } = await shown(<NewProjectSection workspaceId="w" canRotateKey />);
  const [get, post] = spies;
  const refused = (message: string) =>
    (async () => ({
      error: { error: { code: "internal", message } },
      response: new Response(null, { status: 500 }),
    })) as never;
  get?.mockImplementation(refused("the vault is sealed"));
  await toDeployKey(page);
  await settled(queries);
  expect(page.text()).toContain("the vault is sealed");
  expect(page.text()).not.toContain("Loading…");

  post?.mockImplementation(refused("not now"));
  await fire(labelled(page, "Rotate key"), "onClick");
  const [dialog] = page.all("dialog");
  const yes = page
    .all("button")
    .find((one) => dialog?.contains(one) && one.textContent === "Rotate key");
  await fire(yes, "onClick");
  await settled(queries);
  expect(page.text()).toContain("not now");
  await page.unmount();
});

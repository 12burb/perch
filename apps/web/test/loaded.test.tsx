import { afterAll, afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  createMemoryHistory,
  createRootRoute,
  createRouter,
  RouterContextProvider,
} from "@tanstack/react-router";
import { act, type ReactNode } from "react";
import { api } from "../src/lib/api.ts";
import { fire, mount, settled } from "./mini-dom.ts";

/** What could not be read, what has not been read yet and what is empty are three things to say. */

const router = { ...(await import("@tanstack/react-router")) };
const appShell = { ...(await import("../src/shell/app-shell.tsx")) };
mock.module("@tanstack/react-router", () => ({
  ...router,
  useNavigate: () => () => {},
  useSearch: () => ({}),
  useParams: () => ({}),
}));
const shell = { state: {}, onStateChange: () => {}, hasPanel: false, hasDrawer: false };
const context = {
  shell,
  setPanel: () => {},
  workspace: { id: "w", slug: "w", name: "W", role: "owner" },
  me: { id: "me" },
};
mock.module("../src/shell/app-shell.tsx", () => ({ ...appShell, useAppShell: () => context }));
const { AuditSection } = await import("../src/components/audit-section.tsx");
const { BotsSection } = await import("../src/components/bots-section.tsx");
const BotsTab = (await import("../src/components/bots-tab.tsx")).default;
const { BrainsSection } = await import("../src/components/brains-section.tsx");
const { ConnectionsSection } = await import("../src/components/connections-section.tsx");
const { Hub } = await import("../src/components/hub.tsx");
const { MembersSection } = await import("../src/components/members-section.tsx");
const { PendingInvites } = await import("../src/components/pending-invites.tsx");
const { RunnerList } = await import("../src/components/runner-list.tsx");
const { Tokens } = await import("../src/components/tokens-section.tsx");
const { UsageSection } = await import("../src/components/usage-section.tsx");
const { CodebasePanel } = await import("../src/code/codebase-panel.tsx");
const { FileTree } = await import("../src/code/file-tree.tsx");
const { GitPanel } = await import("../src/code/git-panel.tsx");
const { ProjectList } = await import("../src/code/projects.tsx");
const { SessionsSection } = await import("../src/code/sessions-list.tsx");
const { DbPanel, DeployPanel } = await import("../src/code/ship-panel.tsx");
const { WorkMain } = await import("../src/work/board.tsx");
const { CyclesSection, IntakeSection, ModulesSection, ViewsSection, WorkProjectsSection } =
  await import("../src/work/planning.tsx");

const get = spyOn(api, "GET");
afterEach(() => {
  get.mockReset();
});
afterAll(() => {
  get.mockRestore();
  mock.module("@tanstack/react-router", () => router);
  mock.module("../src/shell/app-shell.tsx", () => appShell);
});

const WHY = "the database is away";
const refused = {
  error: { error: { code: "internal", message: WHY } },
  response: new Response(null, { status: 500 }),
};
/** An answer in which there is nothing, whatever was asked for. */
const nothing = {
  data: new Proxy(
    {},
    {
      get: (_target, key) =>
        key === "ollama" || typeof key === "symbol"
          ? null
          : ["total", "total_usd", "chunks", "files_count"].includes(String(key))
            ? 0
            : ["counts", "config"].includes(String(key))
              ? {}
              : [],
    },
  ),
  response: new Response(null, { status: 200 }),
};

const ws = { workspaceId: "w" };
const code = { workspaceId: "w", projectId: "p" };
const planning = { workspace: context.workspace as never };
const lists: [string, ReactNode, string][] = [
  ["bots", <BotsSection key="" {...ws} workspaceSlug="w" canAdmin myId="me" />, "No bots yet"],
  ["the Bots tab", <BotsTab key="" {...ws} workspaceSlug="w" />, "No bots yet"],
  ["connections", <ConnectionsSection key="" {...ws} canAdmin />, "Nothing connected yet"],
  ["credentials", <BrainsSection key="" {...ws} canAdmin />, "No credentials yet"],
  ["brains", <BrainsSection key="" {...ws} canAdmin />, "No brains yet"],
  ["spending", <UsageSection key="" {...ws} canAdmin />, "Nothing spent yet"],
  ["the total", <UsageSection key="" {...ws} canAdmin />, "0.0000"],
  ["budgets", <UsageSection key="" {...ws} canAdmin />, "No ceilings set"],
  ["the audit log", <AuditSection key="" {...ws} />, "No audit rows yet"],
  ["invites", <PendingInvites key="" {...ws} />, "No invites are waiting"],
  ["machines", <RunnerList key="" {...ws} myId="me" canAdmin />, "No environments yet"],
  ["tokens", <Tokens key="" />, "No API tokens"],
  ["the Hub", <Hub key="" />, "Nothing matches that"],
  ["projects", <ProjectList key="" {...ws} workspaceSlug="w" canDelete />, "No projects yet"],
  [
    "sessions",
    <SessionsSection key="" {...code} activeSessionId={null} onOpen={() => {}} />,
    "No sessions yet",
  ],
  ["changes", <GitPanel key="" {...code} />, "Nothing to commit"],
  ["the codebase", <CodebasePanel key="" {...code} onOpenPath={() => {}} />, "Not indexed"],
  ["files", <FileTree key="" {...code} selectedPath={null} onOpen={() => {}} />, "No files yet"],
  ["what to deploy through", <DeployPanel key="" {...code} />, "Nothing to deploy through"],
  ["databases", <DbPanel key="" {...ws} />, "No database connected"],
  ["the board's projects", <WorkMain key="" {...ws} workspaceSlug="w" />, "No work items yet"],
  ["projects in Work", <WorkProjectsSection key="" {...planning} />, "No projects yet"],
  ["cycles", <CyclesSection key="" {...planning} />, "No cycles yet"],
  ["modules", <ModulesSection key="" {...planning} />, "No modules yet"],
  ["views", <ViewsSection key="" {...planning} />, "No saved views yet"],
  ["intake", <IntakeSection key="" {...planning} />, "Nothing to triage"],
];

async function shown(node: ReactNode) {
  const queries = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const at = createRouter({
    routeTree: createRootRoute(),
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
  const page = await mount(
    <QueryClientProvider client={queries}>
      <RouterContextProvider router={at as never}>{node as never}</RouterContextProvider>
    </QueryClientProvider>,
  );
  return { page, queries };
}

describe("a list", () => {
  for (const [what, node, empty] of lists) {
    test(`of ${what}: waiting, refused and empty are not the same`, async () => {
      let refuse: () => void = () => {};
      get.mockImplementation(
        (() =>
          new Promise((resolve) => {
            const before = refuse;
            refuse = () => {
              before();
              resolve(refused);
            };
          })) as never,
      );
      const { page, queries } = await shown(node);
      expect(page.text()).toContain("Loading…");
      expect(page.text()).not.toContain(empty);

      get.mockResolvedValue(refused as never);
      await act(async () => refuse());
      await settled(queries);
      const alerts = [...page.all("div"), ...page.all("li")].filter(
        (one) => one.getAttribute("role") === "alert",
      );
      expect(alerts.length).toBeGreaterThan(0);
      for (const one of alerts) {
        expect(one.textContent).toMatch(/the database is away|This could not be read/);
        expect(one.textContent).toContain("Try again");
      }
      expect(page.text()).not.toContain(empty);

      // And only an answer says that there is nothing.
      get.mockResolvedValue(nothing as never);
      for (let left = alerts.length; left > 0; left -= 1) {
        const again = page.all("button").find((one) => one.textContent === "Try again");
        if (!again) break;
        await fire(again, "onClick");
        await settled(queries);
      }
      expect(page.text()).toContain(empty);
      await page.unmount();
    });
  }

  test("members that could not be read are not a workspace with nobody in it", async () => {
    get.mockResolvedValue(refused as never);
    const { page, queries } = await shown(
      <MembersSection workspaceId="w" workspaceName="W" myId="me" myRole="owner" />,
    );
    await settled(queries);
    expect(page.text()).toContain(WHY);
    await page.unmount();
  });
});

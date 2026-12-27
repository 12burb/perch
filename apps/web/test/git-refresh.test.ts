import { afterAll, afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createElement, type ReactNode } from "react";
import { editorFor, useEditorStore } from "../src/code/editor-store.ts";
import { refreshAfterGit } from "../src/code/git-refresh.ts";
import { forgetUnsaved } from "../src/code/unsaved.ts";
import { api } from "../src/lib/api.ts";
import {
  connectionsQuery,
  fsListQuery,
  fsReadQuery,
  fsSearchQuery,
  gitBranchesQuery,
  gitStatusQuery,
  projectsQuery,
} from "../src/lib/queries.ts";
import { button, fire, mount, PlainDialog, settled, typeInto } from "./mini-dom.ts";

// What a test typed and did not save is not the next file's.
afterEach(forgetUnsaved);

/** What the Git panel refreshes after it changed the working tree (A-wc-06). */

const WS = "ws";
const P = "project";

function seeded(): QueryClient {
  const client = new QueryClient();
  client.setQueryData(fsListQuery(WS, P, "").queryKey, { entries: [] });
  client.setQueryData(fsListQuery(WS, P, "src").queryKey, { entries: [] });
  client.setQueryData(fsSearchQuery(WS, P, "todo").queryKey, {
    matches: [],
    truncated: false,
  } as never);
  client.setQueryData(fsReadQuery(WS, P, "README.md").queryKey, {
    content: "main",
  } as never);
  client.setQueryData(gitStatusQuery(WS, P).queryKey, { branch: "main", files: [] } as never);
  // Another project's tree is none of this refresh's business.
  client.setQueryData(fsListQuery(WS, "other", "").queryKey, { entries: [] });
  return client;
}

const invalidated = (client: QueryClient, key: readonly unknown[]) =>
  client.getQueryState(key)?.isInvalidated === true;

beforeEach(() => {
  useEditorStore.setState({ byProject: {} });
  const store = useEditorStore.getState();
  store.open(P, "README.md");
  store.loaded(P, "README.md", { content: "main", encoding: "utf8", size: 4, truncated: false });
});

describe("refreshAfterGit", () => {
  test("marks every file query of the project stale: the tree, its search and its reads", async () => {
    const client = seeded();
    await refreshAfterGit(client, WS, P);
    expect(invalidated(client, fsListQuery(WS, P, "").queryKey)).toBe(true);
    expect(invalidated(client, fsListQuery(WS, P, "src").queryKey)).toBe(true);
    expect(invalidated(client, fsSearchQuery(WS, P, "todo").queryKey)).toBe(true);
    expect(invalidated(client, fsReadQuery(WS, P, "README.md").queryKey)).toBe(true);
    expect(invalidated(client, gitStatusQuery(WS, P).queryKey)).toBe(true);
    expect(invalidated(client, fsListQuery(WS, "other", "").queryKey)).toBe(false);
  });

  test("a checkout reloads the open buffers from the branch; a commit leaves them alone", async () => {
    const client = seeded();
    await refreshAfterGit(client, WS, P);
    expect(editorFor(useEditorStore.getState(), P).files[0]?.loaded).toBe(true);
    await refreshAfterGit(client, WS, P, { checkout: true });
    expect(editorFor(useEditorStore.getState(), P).files[0]?.loaded).toBe(false);
  });

  test("what somebody typed while the branch was on its way stays", async () => {
    const client = seeded();
    useEditorStore.getState().edit(P, "README.md", "typed meanwhile");
    await refreshAfterGit(client, WS, P, { checkout: true });
    expect(editorFor(useEditorStore.getState(), P).files[0]).toMatchObject({
      loaded: true,
      content: "typed meanwhile",
    });
  });
});

describe("the Git panel", async () => {
  // Stand-ins for what needs a page with a size or a focus; the real ones go back at the end.
  const ui = { ...(await import("@perch/ui")) };
  const lists = { ...(await import("@perch/ui/virtual-list")) };
  mock.module("@perch/ui", () => ({ ...ui, Dialog: PlainDialog }));
  mock.module("@perch/ui/virtual-list", () => ({
    VirtualList: (props: { rows: { path: string }[]; children: (row: object) => ReactNode }) =>
      props.rows.map((row) => createElement("div", { key: row.path }, props.children(row))),
  }));
  const { GitPanel } = await import("../src/code/git-panel.tsx");
  afterAll(() => {
    mock.module("@perch/ui", () => ui);
    mock.module("@perch/ui/virtual-list", () => lists);
  });

  /** The panel with these files changed, and the bodies it sent to the api. */
  async function shown(
    paths: string[],
    pushed: object = {},
    refuse?: { canAdmin: boolean; details: object },
    refused?: object,
  ) {
    const client = new QueryClient({ defaultOptions: { queries: { staleTime: 60_000 } } });
    let changed = paths;
    const status = () => ({
      branch: "main",
      ahead: 0,
      behind: 0,
      files: changed.map((path) => ({ path, index: " ", working_tree: "M" })),
    });
    const get = spyOn(api, "GET").mockImplementation((async (route: string) => ({
      data: route.endsWith("/status") ? status() : { branches: ["main", "next"], current: "main" },
      response: new Response(null, { status: 200 }),
    })) as never);
    const sent: { route: string; body: object }[] = [];
    const post = spyOn(api, "POST").mockImplementation((async (
      route: string,
      { body }: { body: object },
    ) => {
      sent.push({ route: route.slice(route.lastIndexOf("/") + 1), body });
      if (refuse && !("override" in body)) {
        const { details } = refuse;
        return {
          error: { error: { code: "policy_violation", message: "main is protected", details } },
          response: new Response(null, { status: 451 }),
        };
      }
      if (refused) {
        return { error: { error: refused }, response: new Response(null, { status: 409 }) };
      }
      return {
        data: route.endsWith("/push") ? pushed : { commit: "abcdef0123", message: "drafted" },
        response: new Response(null, { status: 200 }),
      };
    }) as never);
    client.setQueryData(connectionsQuery(WS).queryKey, [] as never);
    client.setQueryData(projectsQuery(WS).queryKey, [] as never);
    client.setQueryData(gitStatusQuery(WS, P).queryKey, status() as never);
    client.setQueryData(gitBranchesQuery(WS, P).queryKey, {
      branches: ["main", "next"],
      current: "main",
    } as never);
    const page = await mount(
      createElement(
        QueryClientProvider,
        { client },
        createElement(GitPanel, {
          workspaceId: WS,
          projectId: P,
          ...(refuse ? { canAdmin: refuse.canAdmin } : {}),
        }),
      ),
    );
    const settle = () => settled(client);
    return {
      page,
      sent,
      press: async (text: string) => {
        await fire(button(page, text), "onClick");
        await settle();
      },
      tick: async (path: string, checked: boolean) => {
        const box = page.all("input").find((one) => one.getAttribute("aria-label") === path);
        await fire(box, "onChange", { target: { checked } });
      },
      /** An agent's round, or a colleague: these are the changed files now. */
      become: async (now: string[]) => {
        changed = now;
        client.setQueryData(gitStatusQuery(WS, P).queryKey, status() as never);
        await settle();
      },
      settle,
      off: (text: string) => button(page, text)?.hasAttribute("disabled") ?? false,
      write: () => typeInto(page.all("textarea")[0], "fix the port"),
      done: async () => {
        await page.unmount();
        get.mockRestore();
        post.mockRestore();
      },
    };
  }

  test("a choice whose file has no changes any more does not become a choice of all of them", async () => {
    const at = await shown(["config.ts", "a.ts", "b.ts"]);
    await at.write();
    await at.tick("config.ts", true);
    expect(at.page.text()).toContain("1 selected");
    await at.become(["a.ts", "b.ts"]);
    expect(at.page.text()).toContain("0 selected");
    expect(at.page.text()).toContain("What you selected has no changes any more");
    expect(at.off("Commit")).toBe(true);
    expect(at.off("Write it for me")).toBe(true);
    // Something else, and it goes on.
    await at.tick("b.ts", true);
    expect(at.off("Commit")).toBe(false);
    await at.press("Commit");
    expect(at.sent).toEqual([
      { route: "commit", body: { message: "fix the port", paths: ["b.ts"] } },
    ]);
    await at.done();
  });

  test("what the policy stopped is an admin's to let past, that once and with a reason", async () => {
    const finding = { name: "an AWS access key id", path: "a.ts", line: 1, sample: "AKIA…WERT" };
    const details = { rule: "secrets.scan", findings: [finding], change: "aa:bb", branch: "main" };
    const reason = "the provider's own sample";
    const at = await shown(["a.ts"], { remote: "origin" }, { canAdmin: true, details });
    await at.write();
    await at.press("Commit");
    expect(at.page.text()).toContain("an AWS access key id in a.ts");
    expect(at.off("Commit it anyway")).toBe(true);
    const say = async () => {
      await typeInto(at.page.all("input").at(-1), reason);
      await fire(at.page.all("form").at(-1), "onSubmit");
      await at.settle();
    };
    await say();
    expect(at.sent.at(-1)).toEqual({
      route: "commit",
      body: { message: "fix the port", override: { reason, change: "aa:bb" } },
    });
    expect(at.page.text()).not.toContain("an AWS access key id in a.ts");

    await at.press("Push");
    expect(at.page.text()).toContain("main is protected");
    await say();
    // The branch that was refused, whatever is checked out by now.
    expect(at.sent.at(-1)).toEqual({
      route: "push",
      body: { branch: "main", override: { reason } },
    });
    expect(at.page.text()).toContain("Pushed to origin");
    expect(at.page.text()).not.toContain("main is protected");
    await at.done();

    const member = await shown(["a.ts"], {}, { canAdmin: false, details });
    await member.press("Push");
    expect(member.page.text()).toContain("An admin can let this one past");
    expect(member.page.text()).not.toContain("Push it anyway");
    await member.done();
  });

  test("a push says what became of the bots in the repository", async () => {
    const at = await shown(["a.ts"], {
      remote: "origin",
      bots: {
        added: [],
        updated: ["scribe"],
        removed: ["tally"],
        failed: [{ handle: "dawn", error: "bots/dawn/bot.yaml:3: `nonsense` is not" }],
      },
    });
    await at.press("Push");
    expect(at.page.text()).toContain("Pushed to origin. Bots: 0 added, 1 updated, 1 switched off");
    expect(at.page.text()).toContain("dawn: bots/dawn/bot.yaml:3: `nonsense` is not");
    await at.done();
  });

  test("none is none, all is all, and a panel nobody ticked anything in commits everything", async () => {
    const at = await shown(["config.ts", "a.ts", "b.ts"]);
    await at.write();
    expect(at.page.text()).toContain("3 selected");
    await at.press("Select none");
    expect(at.page.text()).toContain("0 selected");
    expect(at.page.text()).toContain("Nothing is selected");
    expect(at.off("Commit")).toBe(true);
    await at.press("Select all");
    expect(at.page.text()).toContain("3 selected");
    // Unticking the last one is the same as none.
    for (const path of ["config.ts", "a.ts", "b.ts"]) await at.tick(path, false);
    expect(at.off("Commit")).toBe(true);
    await at.done();

    const untouched = await shown(["config.ts", "a.ts"]);
    await untouched.write();
    await untouched.press("Commit");
    expect(untouched.sent).toEqual([{ route: "commit", body: { message: "fix the port" } }]);
    await untouched.done();
  });

  test("another branch asks before it takes unsaved typing with it (ADR-0207)", async () => {
    const at = await shown([]);
    useEditorStore.getState().edit(P, "README.md", "main, and more");
    const pick = () => fire(at.page.all("select")[0], "onChange", { target: { value: "next" } });
    await pick();
    expect(at.page.all("dialog")).toHaveLength(1);
    expect(at.page.text()).toContain("README.md");
    await at.press("Cancel");
    expect(at.sent).toEqual([]);
    await pick();
    await at.press("Discard and go on");
    expect(at.sent).toEqual([{ route: "branches", body: { name: "next", create: false } }]);
    // Agreed to, so the tab is loaded from the other branch.
    expect(editorFor(useEditorStore.getState(), P).files[0]?.loaded).toBe(false);
    await at.done();
  });

  test("a push says what preflight found, whether it went or not", async () => {
    const rows = [
      { name: "test: bun test", kind: "command", ok: false, detail: "1 failed" },
      { name: "lint: biome", kind: "command", ok: true },
    ];
    const list = (at: Awaited<ReturnType<typeof shown>>) =>
      at.page
        .all("li")
        .filter((one) => one.getAttribute("data-testid") === "preflight-row")
        .map((one) => one.textContent);
    const warned = await shown([], { remote: "origin", preflight: { passed: false, rows } });
    await warned.press("Push");
    expect(warned.page.text()).toContain("Pushed to origin");
    expect(warned.page.text()).toContain("pushed anyway");
    expect(list(warned)).toEqual(["\u2717test: bun test1 failed", "\u2713lint: biome"]);
    // The marks have words for whoever does not see them.
    const said = warned.page.all("span").flatMap((one) => one.getAttribute("aria-label") ?? []);
    expect(said).toEqual(["Failed", "Passed"]);
    await warned.done();

    const message = "preflight found something, and this project blocks a push on that";
    const refused = { code: "conflict", message, details: { preflight: rows } };
    const blocked = await shown([], {}, undefined, refused);
    await blocked.press("Push");
    expect(blocked.page.text()).toContain(message);
    expect(blocked.page.text()).toContain("nothing was pushed");
    expect(list(blocked)).toEqual(["\u2717test: bun test1 failed", "\u2713lint: biome"]);
    await blocked.done();
  });
});

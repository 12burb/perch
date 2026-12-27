import { afterAll, afterEach, expect, spyOn, test } from "bun:test";
import type { ShellState } from "@perch/ui";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, useState } from "react";
import { useActionQueue } from "../src/code/action-store.ts";
import { type OpenSession, useOpenSession } from "../src/code/open-session.ts";
import { api } from "../src/lib/api.ts";
import { meQuery, sessionsQuery } from "../src/lib/queries.ts";
import { useOpenPanel, useTogglePanel } from "../src/shell/open-drawer.ts";
import { mount } from "./mini-dom.ts";

/** The ways into a session: ⌘I, ⌘L and the quick actions of ⌘K, whatever the shell looks like. */

const post = spyOn(api, "POST");
const get = spyOn(api, "GET");
afterEach(() => {
  post.mockReset();
  get.mockReset();
  useActionQueue.setState({ queued: {} });
});
afterAll(() => {
  post.mockRestore();
  get.mockRestore();
});

const FOLDED: ShellState = { sidebarOpen: true, panelOpen: false, drawerOpen: false };

async function screen(options: { session?: string; mobile?: boolean; mine?: string }) {
  const client = new QueryClient({
    defaultOptions: { queries: { staleTime: 60_000, retry: false } },
  });
  client.setQueryData(meQuery.queryKey, { id: "me" } as never);
  get.mockResolvedValue({
    data: { sessions: options.mine ? [{ id: options.mine, user_id: "me", status: "idle" }] : [] },
    response: new Response(null, { status: 200 }),
  } as never);
  const at = { shell: FOLDED, opened: [] as string[], sessions: null as OpenSession | null };
  function Screen() {
    const [state, onStateChange] = useState(FOLDED);
    at.shell = state;
    const shell = { state, onStateChange };
    at.sessions = useOpenSession({
      workspaceId: "w",
      projectId: "p",
      sessionId: options.session,
      open: (id) => at.opened.push(id),
      showPanel: useOpenPanel(shell, options.mobile === true),
      togglePanel: useTogglePanel(shell, options.mobile === true),
    });
    return null;
  }
  const page = await mount(
    <QueryClientProvider client={client}>
      <Screen />
    </QueryClientProvider>,
  );
  const press = (key: "act" | "fresh" | "toggle") =>
    act(async () => {
      if (key === "act") at.sessions?.act("fix-lint");
      else at.sessions?.[key]();
      await Bun.sleep(5);
    });
  return { at, page, press, client };
}

test("a quick action opens the panel it needs, and so is not left for later", async () => {
  const desk = await screen({ session: "s" });
  await desk.press("act");
  expect(desk.at.shell.panelOpen).toBe(true);
  expect(useActionQueue.getState().queued.p).toBe("fix-lint");
  await desk.page.unmount();

  const phone = await screen({ session: "s", mobile: true });
  await phone.press("act");
  expect(phone.at.shell.mobileSheet).toBe("panel");
  await phone.page.unmount();
});

test("a session that cannot be opened is said, and nothing waits for another one", async () => {
  post.mockResolvedValue({
    error: { error: { code: "conflict", message: "no agent is set up on this machine" } },
    response: new Response(null, { status: 409 }),
  } as never);
  const { at, page, press } = await screen({});
  await press("act");
  expect(at.opened).toEqual([]);
  expect(at.sessions?.error?.message).toBe("no agent is set up on this machine");
  expect(useActionQueue.getState().queued.p).toBeUndefined();
  await page.unmount();

  // One that waits for the round of the session that is open is not dropped with a failed ⌘L.
  const busy = await screen({ session: "s" });
  await busy.press("act");
  await busy.press("fresh");
  expect(busy.at.sessions?.error).not.toBeNull();
  expect(useActionQueue.getState().queued.p).toBe("fix-lint");
  await busy.page.unmount();
});

test("one key folds the agent away and back, or opens the newest; the other starts a new one", async () => {
  const open = await screen({ session: "s" });
  await open.press("toggle");
  expect(open.at.shell.panelOpen).toBe(true);
  await open.press("toggle");
  expect(open.at.shell.panelOpen).toBe(false);
  expect(open.at.opened).toEqual([]);
  await open.page.unmount();

  const none = await screen({ mine: "mine" });
  none.client.setQueryData(sessionsQuery("w", "p").queryKey, [] as never);
  await none.client.invalidateQueries();
  await none.press("toggle");
  expect(none.at.opened).toEqual(["mine"]);
  expect(post).not.toHaveBeenCalled();

  post.mockResolvedValue({
    data: { id: "new" },
    response: new Response(null, { status: 201 }),
  } as never);
  // Pressed again while the api thinks, it is one session and not two.
  await act(async () => {
    none.at.sessions?.fresh();
    none.at.sessions?.fresh();
    await Bun.sleep(5);
  });
  expect(none.at.opened).toEqual(["mine", "new"]);
  expect(post).toHaveBeenCalledTimes(1);
  await none.page.unmount();
});

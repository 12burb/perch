import { expect, test } from "bun:test";
import type { ShellState } from "@perch/ui";
import { createContext, type ReactNode, useContext, useEffect, useState } from "react";
import { editorFor, useEditorStore } from "../src/code/editor-store.ts";
import { useOpenInEditor } from "../src/code/open-in-editor.ts";
import { useOpenDrawer } from "../src/shell/open-drawer.ts";
import { mount } from "./mini-dom.ts";

/**
 * Code mode's screen in miniature: the shell hands every screen a value it makes anew on each of
 * its renders, and the screen gives the shell something that carries a callback. With a callback
 * that is new on every render, that is a loop: an open project kept a processor core busy.
 */

type Shell = { state: ShellState; onStateChange: (state: ShellState) => void };
const Context = createContext<(Shell & { setPanel: (run: () => void) => void }) | null>(null);
const CLOSED: ShellState = { sidebarOpen: true, panelOpen: false, drawerOpen: false };

test("a screen that puts its callbacks in the shell settles, and still opens the drawer", async () => {
  let renders = 0;
  let current = CLOSED;
  let run = () => {};

  function Shell(props: { children: ReactNode }) {
    const [state, onStateChange] = useState(CLOSED);
    const [, setPanel] = useState<object>({});
    renders += 1;
    current = state;
    // A guard for this test, so that a loop fails it rather than hanging it.
    const put = (open: () => void) => {
      run = open;
      if (renders < 50) setPanel({ open });
    };
    return <Context value={{ state, onStateChange, setPanel: put }}>{props.children}</Context>;
  }
  function Screen() {
    const shell = useContext(Context);
    if (!shell) throw new Error("no shell");
    const open = useOpenDrawer(shell);
    // biome-ignore lint/correctness/useExhaustiveDependencies: `setPanel` is the shell's setter
    useEffect(() => shell.setPanel(open), [open]);
    return null;
  }

  const page = await mount(
    <Shell>
      <Screen />
    </Shell>,
  );
  expect(renders).toBeLessThan(5);
  await page.render(
    <Shell>
      <Screen />
    </Shell>,
  );
  const { act } = await import("react");
  await act(async () => run());
  expect(current.drawerOpen).toBe(true);
  await page.unmount();
});

test("a file is opened where it can be seen: over the Preview, and out from under a sheet", async () => {
  type Search = (previous: Record<string, unknown>) => Record<string, unknown>;
  const went: { params: unknown; search: Search }[] = [];
  const states: ShellState[] = [];
  const callbacks = new Set<unknown>();
  let openInEditor: (path: string, line?: number) => void = () => {};
  function Screen(props: { state: ShellState }) {
    openInEditor = useOpenInEditor({
      shell: { state: props.state, onStateChange: (state) => states.push(state) },
      navigate: ((to: (typeof went)[number]) => went.push(to)) as never,
      workspace: "nest",
      project: { id: "p", key: "site" },
    });
    callbacks.add(openInEditor);
    return null;
  }
  const page = await mount(<Screen state={{ ...CLOSED, mobileSheet: "panel" }} />);
  openInEditor("src/app.ts", 42);
  expect(editorFor(useEditorStore.getState(), "p")).toMatchObject({
    active: "src/app.ts",
    files: [{ path: "src/app.ts", revealLine: 42 }],
  });
  expect(states).toEqual([{ ...CLOSED, mobileSheet: null }]);
  expect(went[0]?.params).toEqual({ workspace: "nest", project: "site" });
  // The Preview gives main back, a link's own file is done with, and the session stays.
  const there = { view: "preview", port: 3000, session: "s", file: "README.md", line: 3 };
  expect(went[0]?.search(there)).toEqual({ session: "s" });
  expect(went[0]?.search({ view: "preview" })).toEqual({});

  // On a wide screen there is no sheet to close; and the callback is still the same one.
  await page.render(<Screen state={CLOSED} />);
  openInEditor("src/app.ts");
  expect(states).toHaveLength(1);
  expect(callbacks.size).toBe(1);
  await page.unmount();
  useEditorStore.setState({ byProject: {} });
});

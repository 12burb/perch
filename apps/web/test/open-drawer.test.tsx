import { expect, test } from "bun:test";
import type { ShellState } from "@perch/ui";
import { createContext, type ReactNode, useContext, useEffect, useState } from "react";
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

import { expect, test } from "bun:test";
import { type ShellState, useShellShortcuts } from "@perch/ui";
import { act } from "react";
import { miniWindow, mount } from "./mini-dom.ts";

/** The shell's own keys, on the window: whoever is nearer to the key has it first. */

test("a key that was already used is not the shell's", async () => {
  const listeners = new Set<(event: object) => void>();
  Object.assign(miniWindow, {
    addEventListener: (type: string, listener: (event: object) => void) => {
      if (type === "keydown") listeners.add(listener);
    },
  });
  const CLOSED: ShellState = { sidebarOpen: true, panelOpen: false, drawerOpen: false };
  const changes: ShellState[] = [];
  function Keys() {
    useShellShortcuts(CLOSED, (next) => changes.push(next));
    return null;
  }
  const page = await mount(<Keys />);
  const press = (defaultPrevented: boolean) =>
    act(async () => {
      for (const hear of listeners) {
        hear({ key: "b", ctrlKey: true, defaultPrevented, preventDefault() {} });
      }
    });
  // Bold, in a description that has the focus.
  await press(true);
  expect(changes).toEqual([]);
  await press(false);
  expect(changes).toEqual([{ ...CLOSED, sidebarOpen: false }]);
  await page.unmount();
  Object.assign(miniWindow, { addEventListener() {} });
});

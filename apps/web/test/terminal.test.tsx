import { afterAll, afterEach, beforeEach, expect, mock, test } from "bun:test";
import { button, fire, mount } from "./mini-dom.ts";

/** What the drawer does about the way a terminal closes: only a shell that ended is forgotten (ADR-0216). */

// A stand-in for a module is every later file's too, so the real ones go back at the end.
const xterm = { ...(await import("@xterm/xterm")) };
const fit = { ...(await import("@xterm/addon-fit")) };
afterAll(() => {
  mock.module("@xterm/xterm", () => xterm);
  mock.module("@xterm/addon-fit", () => fit);
});
class NoTerminal {
  cols = 80;
  rows = 24;
  loadAddon(): void {}
  registerLinkProvider(): void {}
  open(): void {}
  onData(): void {}
  write(): void {}
  dispose(): void {}
}
mock.module("@xterm/xterm", () => ({ Terminal: NoTerminal }));
mock.module("@xterm/addon-fit", () => ({
  FitAddon: class {
    fit(): void {}
  },
}));
const { TerminalDrawer } = await import("../src/code/terminal.tsx");

type Heard = { data?: string; code?: number };
let sockets: FakeSocket[] = [];
class FakeSocket {
  static readonly OPEN = 1;
  readyState = 1;
  onmessage: ((event: Heard) => void) | null = null;
  onclose: ((event: Heard) => void) | null = null;
  constructor(readonly url: string) {
    sockets.push(this);
  }
  send(): void {}
  close(): void {}
}
const names = ["WebSocket", "ResizeObserver", "getComputedStyle", "sessionStorage"] as const;
const real = names.map((name) => Reflect.get(globalThis, name));
let kept = new Map<string, string>();
beforeEach(() => {
  sockets = [];
  kept = new Map();
  const fakes = [
    FakeSocket,
    class {
      observe(): void {}
      disconnect(): void {}
    },
    () => ({ getPropertyValue: () => "" }),
    {
      getItem: (key: string) => kept.get(key) ?? null,
      setItem: (key: string, value: string) => kept.set(key, value),
      removeItem: (key: string) => kept.delete(key),
    },
  ];
  names.forEach((name, i) => {
    Reflect.set(globalThis, name, fakes[i]);
  });
});
afterEach(() => {
  names.forEach((name, i) => {
    Reflect.set(globalThis, name, real[i]);
  });
});

async function drawer() {
  const page = await mount(
    <TerminalDrawer workspaceId="w" projectId="p" projectName="Site" onOpenPath={() => {}} />,
  );
  const last = () => sockets.at(-1) as FakeSocket;
  const { act } = await import("react");
  return {
    ...page,
    last,
    says: (frame: object) => act(async () => last().onmessage?.({ data: JSON.stringify(frame) })),
    closes: (code: number) => act(async () => last().onclose?.({ code })),
  };
}

test("a failure and a dropped connection keep the shell, to reconnect to", async () => {
  const page = await drawer();
  await page.says({ t: "open", pty_id: "shell-1", reattached: false });
  for (const end of [
    () => page.closes(1012),
    () => page.says({ t: "e", message: "the runner is away" }),
  ]) {
    await end();
    await fire(button(page, "Reconnect"), "onClick");
    expect(page.last().url).toContain("pty_id=shell-1");
  }
  await page.unmount();
});

test("a shell that ended is forgotten, and a new one is what there is", async () => {
  const page = await drawer();
  await page.says({ t: "open", pty_id: "shell-1", reattached: false });
  await page.says({ t: "x" });
  await page.closes(1000);
  expect(button(page, "Reconnect")).toBeUndefined();
  await fire(button(page, "New shell"), "onClick");
  expect(page.last().url).not.toContain("pty_id");
  await page.unmount();
});

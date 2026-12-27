import { afterEach, beforeEach, expect, test } from "bun:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { PortToast } from "../src/code/port-toast.tsx";
import { api } from "../src/lib/api.ts";
import { resetSocket } from "../src/lib/ws.ts";
import { fire, mount } from "./mini-dom.ts";

/** What says that a dev server came up while somebody was looking at something else (spec §5.6). */

class QuietSocket extends EventTarget {
  static readonly OPEN = 1;
  static last: QuietSocket | null = null;
  readyState = 0;
  constructor() {
    super();
    QuietSocket.last = this;
  }
  send(): void {}
  close(): void {}
}

const real = { WebSocket: globalThis.WebSocket, get: api.GET };
beforeEach(() => {
  Reflect.set(globalThis, "WebSocket", QuietSocket);
  // The project's list: 5173 is up, and 8080 is only what its config names.
  const ports = [
    { port: 5173, runner_id: "r" },
    { port: 8080, runner_id: "" },
  ];
  Reflect.set(api, "GET", async () => ({ data: { ports }, response: new Response() }));
});
afterEach(() => {
  Reflect.set(globalThis, "WebSocket", real.WebSocket);
  Reflect.set(api, "GET", real.get);
});

const detected = (port: number, topic = "ws:w") =>
  act(async () => {
    const data = { type: "preview.port_detected", topic, seq: 1, ts: "", payload: { port } };
    QuietSocket.last?.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(data) }));
    await Bun.sleep(5);
  });

test("a port of this project's that comes up is said, and opens the Preview", async () => {
  const opened: number[] = [];
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const at = (previewing: boolean) => (
    <QueryClientProvider client={client}>
      <PortToast
        workspaceId="w"
        projectId="p"
        previewing={previewing}
        onOpen={(port) => opened.push(port)}
      />
    </QueryClientProvider>
  );
  const page = await mount(at(false));
  // Another project's, one that is not up, and another workspace's.
  await detected(3000);
  await detected(8080);
  await detected(5173, "ws:other");
  expect(page.text()).toBe("");

  await detected(5173);
  expect(page.text()).toContain("This project is listening on port 5173.");
  expect(page.all("div")[1]?.getAttribute("role")).toBe("status");
  await fire(page.all("button")[0], "onClick");
  expect(opened).toEqual([5173]);

  // The Preview is on screen now, and needs nobody to say so.
  await page.render(at(true));
  await detected(5173);
  expect(page.text()).toBe("");

  await page.render(at(false));
  await detected(5173);
  await fire(page.all("button")[1], "onClick");
  expect(page.text()).toBe("");
  resetSocket();
  await page.unmount();
});

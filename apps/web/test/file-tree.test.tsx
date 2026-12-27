import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { FileTree } from "../src/code/file-tree.tsx";
import { api } from "../src/lib/api.ts";
import { fsListQuery } from "../src/lib/queries.ts";
import { resetSocket } from "../src/lib/ws.ts";
import { button, fire, mount, settled } from "./mini-dom.ts";

/** A folder with more in it than one answer holds says so (ADR-0216). */

class QuietSocket extends EventTarget {
  static readonly OPEN = 1;
  readyState = 0;
  send(): void {}
  close(): void {}
}
const realSocket = globalThis.WebSocket;
beforeEach(() => {
  Reflect.set(globalThis, "WebSocket", QuietSocket);
});
afterEach(() => {
  Reflect.set(globalThis, "WebSocket", realSocket);
});

test("a folder that is not listed whole is said to be, and one that is says nothing", async () => {
  const entries = ["a.ts", "b.ts"].map((name) => ({ name, type: "file", size: 1, mtime: "" }));
  for (const truncated of [true, false]) {
    const client = new QueryClient({ defaultOptions: { queries: { staleTime: 60_000 } } });
    client.setQueryData(fsListQuery("w", "p", "").queryKey, { entries, truncated } as never);
    const page = await mount(
      <QueryClientProvider client={client}>
        <FileTree workspaceId="w" projectId="p" onOpen={() => {}} />
      </QueryClientProvider>,
    );
    const said = page.text().includes("Showing the first 2 entries of /.");
    expect(said).toBe(truncated);
    resetSocket();
    await page.unmount();
  }
});

test("a folder that could not be read says why, and is read when it is asked for again", async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const entry = (name: string, type: string) => ({ name, type, size: 1, mtime: "" });
  let away = true;
  const get = spyOn(api, "GET").mockImplementation((async (
    _route: string,
    { params }: { params: { query: { path?: string } } },
  ) => {
    if (!params.query.path) {
      return { data: { entries: [entry("src", "dir")] }, response: new Response(null) };
    }
    return away
      ? {
          error: { error: { code: "conflict", message: "the runner is offline" } },
          response: new Response(null, { status: 409 }),
        }
      : { data: { entries: [entry("app.ts", "file")] }, response: new Response(null) };
  }) as never);
  const page = await mount(
    <QueryClientProvider client={client}>
      <FileTree workspaceId="w" projectId="p" onOpen={() => {}} />
    </QueryClientProvider>,
  );
  await settled(client);
  const row = page.all("div").find((one) => one.getAttribute("role") === "treeitem");
  await fire(row, "onClick");
  await settled(client);
  expect(page.text()).toContain("src/ could not be read: the runner is offline");
  away = false;
  await fire(button(page, "Try again"), "onClick");
  await settled(client);
  expect(page.text()).not.toContain("could not be read");
  expect(page.text()).toContain("app.ts");
  get.mockRestore();
  resetSocket();
  await page.unmount();
});

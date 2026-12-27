import { afterEach, beforeEach, expect, test } from "bun:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { FileTree } from "../src/code/file-tree.tsx";
import { fsListQuery } from "../src/lib/queries.ts";
import { resetSocket } from "../src/lib/ws.ts";
import { mount } from "./mini-dom.ts";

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

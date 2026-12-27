import { beforeEach, describe, expect, spyOn, test } from "bun:test";
import type { WsServerEnvelope } from "@perch/events";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createElement } from "react";
import { refreshOpenFiles, touchesFiles, useFilesOnDisk } from "../src/code/disk-refresh.ts";
import { editorFor, useEditorStore } from "../src/code/editor-store.ts";
import { changed } from "../src/code/file-text.ts";
import { api } from "../src/lib/api.ts";
import type { FsFile } from "../src/lib/queries.ts";
import { resetSocket } from "../src/lib/ws.ts";
import { mount, settled } from "./mini-dom.ts";

/** The editor follows the files an agent writes, and never takes somebody's typing for it. */

const P = "project";
const store = () => useEditorStore.getState();
const file = (path: string) => editorFor(store(), P).files.find((one) => one.path === path);
const text = (content: string): FsFile => ({
  content,
  encoding: "utf8",
  size: content.length,
  truncated: false,
});

beforeEach(() => {
  useEditorStore.setState({ byProject: {} });
  for (const path of ["a.ts", "b.ts"]) {
    store().open(P, path);
    store().loaded(P, path, text("before"));
  }
});

describe("refreshOpenFiles", () => {
  test("a tab nobody edited shows what the agent wrote, and is not unsaved", async () => {
    await refreshOpenFiles(P, async (path) => text(path === "a.ts" ? "by the agent" : "before"));
    expect(file("a.ts")).toMatchObject({ content: "by the agent", original: "by the agent" });
    expect(file("b.ts")).toMatchObject({ content: "before", original: "before" });
  });

  test("a tab with unsaved changes keeps them", async () => {
    store().edit(P, "a.ts", "mine");
    const asked: string[] = [];
    await refreshOpenFiles(P, async (path) => {
      asked.push(path);
      return text("by the agent");
    });
    expect(asked).toEqual(["b.ts"]);
    expect(file("a.ts")).toMatchObject({ content: "mine", original: "before" });
  });

  test("typing, or a save, while the file is being read wins over what was read", async () => {
    await refreshOpenFiles(P, async (path) => {
      if (path === "a.ts") store().edit(P, path, "typed meanwhile");
      else {
        store().edit(P, path, "saved meanwhile");
        store().markSaved(P, path, "saved meanwhile");
      }
      return text("older");
    });
    expect(file("a.ts")?.content).toBe("typed meanwhile");
    expect(file("b.ts")?.content).toBe("saved meanwhile");
  });

  test("the same text in another version of the file is what the next save goes by", async () => {
    await refreshOpenFiles(P, async () => ({ ...text("before"), version: "v2" }));
    expect(file("a.ts")).toMatchObject({ content: "before", version: "v2" });
  });

  test("a file that cannot be read stays as it is", async () => {
    await refreshOpenFiles(P, async () => {
      throw new Error("the runner is offline");
    });
    expect(file("a.ts")).toMatchObject({ content: "before", loaded: true, error: null });
  });
});

describe("coming back to a project", () => {
  class QuietSocket extends EventTarget {
    static readonly OPEN = 1;
    readyState = 0;
    send(): void {}
    close(): void {}
  }

  test("its tabs are read again, since nobody listened while it was away", async () => {
    const realSocket = globalThis.WebSocket;
    Reflect.set(globalThis, "WebSocket", QuietSocket);
    const disk = new Map([
      ["a.ts", "before"],
      ["b.ts", "before"],
    ]);
    const get = spyOn(api, "GET").mockImplementation((async (
      _route: string,
      init: { params: { query: { path: string } } },
    ) => ({
      data: text(disk.get(init.params.query.path) ?? ""),
      response: new Response(null, { status: 200 }),
    })) as never);
    const Project = () => {
      useFilesOnDisk("w", P);
      return null;
    };
    const client = new QueryClient();
    const here = createElement(QueryClientProvider, { client }, createElement(Project));
    try {
      const page = await mount(here);
      await settled(client);
      // Off to the inbox, by the rail: the page goes and the tabs stay. Meanwhile an agent works.
      await page.render(null);
      disk.set("a.ts", "by the agent");
      disk.set("b.ts", "by the agent");
      store().edit(P, "b.ts", "mine");
      await page.render(here);
      await settled(client);
      expect(file("a.ts")).toMatchObject({ content: "by the agent", original: "by the agent" });
      expect(file("b.ts")).toMatchObject({ content: "mine", original: "before" });
      resetSocket();
      await page.unmount();
    } finally {
      get.mockRestore();
      Reflect.set(globalThis, "WebSocket", realSocket);
    }
  });
});

describe("touchesFiles", () => {
  const event = (type: string, payload: object, topic = "ws:w"): WsServerEnvelope => ({
    type,
    topic,
    seq: 1,
    ts: "2026-12-21T00:00:00.000Z",
    payload,
  });

  test("a write to this project, a session that stopped running, a restore, a gap", () => {
    expect(touchesFiles(event("diff.applied", { sessionId: "s", files: ["a.ts"] }), "w", P)).toBe(
      true,
    );
    const files = { projectId: P, changes: ["files"] };
    expect(touchesFiles(event("project.updated", files), "w", P)).toBe(true);
    expect(touchesFiles(event("session.status", { status: "idle" }), "w", P)).toBe(true);
    expect(touchesFiles(event("checkpoint.restored", {}), "w", P)).toBe(true);
    expect(touchesFiles(event("resync", {}), "w", P)).toBe(true);
  });

  test("not another project's write, a session at work, or another workspace", () => {
    const other = { projectId: "other", changes: ["files"] };
    expect(touchesFiles(event("project.updated", other), "w", P)).toBe(false);
    expect(
      touchesFiles(event("project.updated", { projectId: P, changes: ["name"] }), "w", P),
    ).toBe(false);
    expect(touchesFiles(event("session.status", { status: "running" }), "w", P)).toBe(false);
    expect(touchesFiles(event("resync", {}, "ws:elsewhere"), "w", P)).toBe(false);
  });
});

test("only what differs is replaced in the editor", () => {
  const apply = (before: string, after: string) => {
    const { from, to, insert } = changed(before, after);
    return before.slice(0, from) + insert + before.slice(to);
  };
  expect(changed("one two three", "one 2 three")).toEqual({ from: 4, to: 7, insert: "2" });
  for (const [before, after] of [
    ["", "new"],
    ["old", ""],
    ["aaa", "aa"],
    ["aa", "aaa"],
    ["abcabc", "abc"],
  ] as const) {
    expect(apply(before, after)).toBe(after);
  }
});

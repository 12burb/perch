import { afterAll, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { history, undo } from "@codemirror/commands";
import type { EditorState } from "@codemirror/state";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, createElement } from "react";
import { editorFor, useEditorStore } from "../src/code/editor-store.ts";
import { fileText, stateOf, toShow } from "../src/code/file-text.ts";
import { api } from "../src/lib/api.ts";
import { button, fire, mount, PlainDialog, settled } from "./mini-dom.ts";

/** The editor's buffers (task 1.6), and what a save that answers late does to them. */

const P = "project";
const file = () => editorFor(useEditorStore.getState(), P).files.find((f) => f.path === "a.ts");

beforeEach(() => {
  useEditorStore.setState({ byProject: {} });
  const store = useEditorStore.getState();
  store.open(P, "a.ts");
  store.loaded(P, "a.ts", { content: "base", encoding: "utf8", size: 4, truncated: false });
});

describe("the editor store", () => {
  test("typing while a save is on its way survives the save's answer (A-wc-05)", () => {
    const store = useEditorStore.getState();
    store.edit(P, "a.ts", "A");
    // ⌘S sends "A"; the person keeps typing before the write answers.
    const sent = file()?.content ?? "";
    store.edit(P, "a.ts", "AB");
    store.markSaved(P, "a.ts", sent);
    expect(file()?.content).toBe("AB");
    expect(file()?.original).toBe("A");
    // Still dirty: what was typed after ⌘S is not on disk yet.
    expect(file()?.content !== file()?.original).toBe(true);
  });

  test("a save with nothing typed after it leaves the tab clean", () => {
    const store = useEditorStore.getState();
    store.edit(P, "a.ts", "A");
    store.markSaved(P, "a.ts", "A");
    expect(file()?.content).toBe("A");
    expect(file()?.original).toBe("A");
  });

  test("saved (Apply) replaces the buffer with what was written", () => {
    const store = useEditorStore.getState();
    store.edit(P, "a.ts", "A");
    store.saved(P, "a.ts", "applied");
    expect(file()?.content).toBe("applied");
    expect(file()?.original).toBe("applied");
  });

  test("a file that could not be read is asked for again when it is opened again", () => {
    const store = useEditorStore.getState();
    store.failed(P, "a.ts", "the runner is offline");
    store.open(P, "a.ts");
    expect(file()).toMatchObject({ loaded: false, error: null });
    // One that is there is not: opening it again is no reason to read it.
    store.loaded(P, "a.ts", { content: "base", encoding: "utf8", size: 4, truncated: false });
    store.open(P, "a.ts");
    expect(file()?.loaded).toBe(true);
  });
});

describe("opening at a line", () => {
  const readme = () => editorFor(useEditorStore.getState(), P).files.find((f) => f.path === "x.md");

  test("a Markdown file shows its source, where the lines are, and its page otherwise", () => {
    const store = useEditorStore.getState();
    store.open(P, "x.md");
    expect(readme()).toMatchObject({ preview: true, revealLine: null });
    store.open(P, "x.md", { line: 120 });
    expect(readme()).toMatchObject({ preview: false, revealLine: 120 });
    // Back to the tab without a line: it stays as its person has it.
    store.open(P, "x.md");
    expect(readme()).toMatchObject({ preview: false, revealLine: 120 });
    store.close(P, "x.md");
    store.open(P, "x.md", { line: 3 });
    expect(readme()).toMatchObject({ preview: false, revealLine: 3 });
  });
});

describe("the file behind the editor", () => {
  /** What a person does in the document, by line and column, as CodeMirror would dispatch it. */
  const put = (state: EditorState, line: number, column: number, insert: string, remove = 0) => {
    const from = state.doc.line(line).from + column;
    return state.update({ changes: { from, to: from + remove, insert } }).state;
  };
  const text = (state: EditorState) => state.field(fileText);

  test("opening a file is no change to it, whatever its lines end in", () => {
    for (const file of ["a\r\nb\r\n", "a\nb", "a\rb\r", "a\r\nb\nc\r\n\r\n", "", "\r\n"]) {
      expect(toShow(stateOf(file), file)).toBeNull();
      expect(text(stateOf(file))).toBe(file);
    }
  });

  test("an edit changes what was edited, and no other line's ending", () => {
    const windows = stateOf("one\r\ntwo\r\nthree\r\n");
    expect(text(put(windows, 2, 3, "!"))).toBe("one\r\ntwo!\r\nthree\r\n");
    // A new line ends like the others, and pasted lines do too.
    expect(text(put(windows, 1, 3, "\nnew"))).toBe("one\r\nnew\r\ntwo\r\nthree\r\n");
    expect(text(put(windows, 4, 0, "x\ny\n"))).toBe("one\r\ntwo\r\nthree\r\nx\r\ny\r\n");
    // Joining two lines takes both characters of the ending.
    expect(text(put(windows, 1, 3, "", 1))).toBe("onetwo\r\nthree\r\n");
    // In a file that mixes them every line keeps its own.
    const mixed = stateOf("a\r\nb\nc\r\nd");
    expect(text(put(mixed, 4, 1, "\ne"))).toBe("a\r\nb\nc\r\nd\r\ne");
    expect(text(put(mixed, 2, 0, "x"))).toBe("a\r\nxb\nc\r\nd");
  });

  test("two edits at once, and taking one back", () => {
    let state = stateOf("a\r\nb\r\nc\r\n", history());
    state = state.update({
      changes: [
        { from: 0, insert: "1" },
        { from: 4, insert: "2\n" },
      ],
    }).state;
    expect(text(state)).toBe("1a\r\nb\r\n2\r\nc\r\n");
    undo({ state, dispatch: (tr) => (state = tr.state) });
    expect(text(state)).toBe("a\r\nb\r\nc\r\n");
  });

  test("what is left always reads as the document does, even where two breaks would become one", () => {
    // Without the "b", its old "\r" would stand before the "\n" that follows.
    const state = put(stateOf("a\rb\nc\r"), 2, 0, "", 1);
    expect(state.doc.toString()).toBe("a\n\nc\n");
    expect(stateOf(text(state)).doc.toString()).toBe(state.doc.toString());
  });

  test("a file read again replaces the text and its endings, and is then what is shown", () => {
    const next = toShow(stateOf("a\r\nb\r\n"), "a\nB\n");
    if (!next) throw new Error("nothing to show");
    const state = stateOf("a\r\nb\r\n").update(next).state;
    expect(state.doc.toString()).toBe("a\nB\n");
    expect(text(state)).toBe("a\nB\n");
    expect(toShow(state, "a\nB\n")).toBeNull();
  });
});

describe("a save of a file that has changed since it was opened (ADR-0207)", async () => {
  // A stand-in for a module is every later file's too, so the real ones go back at the end.
  const ui = { ...(await import("@perch/ui")) };
  const editor = { ...(await import("../src/code/code-editor.tsx")) };
  let save: () => void = () => {};
  mock.module("@perch/ui", () => ({ ...ui, Dialog: PlainDialog }));
  mock.module("../src/code/code-editor.tsx", () => ({
    CodeEditor: (props: { value: string; onSave: () => void }) => {
      save = props.onSave;
      return createElement("pre", null, props.value);
    },
  }));
  const { EditorPane } = await import("../src/code/editor-pane.tsx");
  afterAll(() => {
    mock.module("@perch/ui", () => ui);
    mock.module("../src/code/code-editor.tsx", () => editor);
  });

  type Sent = { path: string; content: string; if_match?: string | null };
  /** A project's one file, kept the way the runner keeps it, and what the pane sent to it. */
  async function opened(
    run: (at: {
      disk: { text: string | null };
      sent: Sent[];
      page: Awaited<ReturnType<typeof mount>>;
      settle: () => Promise<void>;
      type: (text: string) => Promise<void>;
      press: (text: string) => Promise<void>;
    }) => Promise<void>,
  ): Promise<void> {
    const disk: { text: string | null } = { text: "base" };
    const sent: Sent[] = [];
    const answer = (status: number, body: object) => ({
      ...(status === 200 ? { data: body } : { error: { error: body } }),
      response: new Response(null, { status }),
    });
    const get = spyOn(api, "GET").mockImplementation((async (route: string) => {
      if (route.endsWith("/stat")) return answer(200, { exists: disk.text !== null });
      if (disk.text === null) return answer(502, { code: "upstream_failed", message: "ENOENT" });
      return answer(200, {
        content: disk.text,
        encoding: "utf8",
        size: 1,
        truncated: false,
        version: `v:${disk.text}`,
      });
    }) as never);
    const put = spyOn(api, "PUT").mockImplementation((async (
      _route: string,
      { body }: { body: Sent },
    ) => {
      sent.push(body);
      const now = disk.text === null ? null : `v:${disk.text}`;
      // As over a network: the answer is not there in the same breath.
      await Bun.sleep(1);
      if (body.if_match !== undefined && body.if_match !== now) {
        const message = "a.ts has changed since it was read, so it was not written";
        return answer(409, { code: "conflict", message, details: { reason: "file_changed" } });
      }
      disk.text = body.content;
      return answer(200, { bytes: 1, version: `v:${body.content}` });
    }) as never);
    useEditorStore.setState({ byProject: {} });
    useEditorStore.getState().open(P, "a.ts");
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const page = await mount(
      createElement(
        QueryClientProvider,
        { client },
        createElement(EditorPane, { workspaceId: "w", projectId: P }),
      ),
    );
    const settle = () => settled(client);
    await settle();
    try {
      await run({
        disk,
        sent,
        page,
        settle,
        type: (text) => act(async () => useEditorStore.getState().edit(P, "a.ts", text)),
        press: async (text) => {
          await fire(button(page, text), "onClick");
          await settle();
        },
      });
    } finally {
      await page.unmount();
      get.mockRestore();
      put.mockRestore();
    }
  }

  test("nothing is written over, and what was typed stays until somebody chooses", async () => {
    await opened(async ({ disk, sent, page, type, press }) => {
      await type("mine");
      disk.text = "by the agent";
      await press("Save");
      expect(sent).toEqual([
        { path: "a.ts", content: "mine", encoding: "utf8", if_match: "v:base" },
      ] as never);
      expect(disk.text).toBe("by the agent");
      expect(page.all("dialog")).toHaveLength(1);
      expect(page.text()).toContain("a.ts has changed");
      // Closing it decides nothing: still unsaved, and the next save asks again.
      await fire(page.all("dialog")[0]?.childNodes.at(-1) as never, "onClick");
      expect(page.all("dialog")).toHaveLength(0);
      expect(file()).toMatchObject({ content: "mine", original: "base" });
      await press("Save");
      expect(page.all("dialog")).toHaveLength(1);
      expect(disk.text).toBe("by the agent");
    });
  });

  test("keeping mine writes over what was shown, and over nothing newer", async () => {
    await opened(async ({ disk, sent, page, type, press }) => {
      await type("mine");
      disk.text = "by the agent";
      await press("Save");
      disk.text = "and again";
      await press("Keep mine");
      expect(sent.at(-1)?.if_match).toBe("v:by the agent");
      expect(disk.text).toBe("and again");
      await press("Keep mine");
      expect(disk.text).toBe("mine");
      expect(page.all("dialog")).toHaveLength(0);
      expect(file()).toMatchObject({ content: "mine", original: "mine", version: "v:mine" });
    });
  });

  test("taking the other one shows it, saved, and sends nothing", async () => {
    await opened(async ({ disk, sent, page, type, press }) => {
      await type("mine");
      disk.text = "by the agent";
      await press("Save");
      await press("Take the other one");
      expect(page.text()).toContain("by the agent");
      expect(file()).toMatchObject({ content: "by the agent", original: "by the agent" });
      expect(sent).toHaveLength(1);
      // And it is what the next save goes by.
      await type("both");
      await press("Save");
      expect(disk.text).toBe("both");
    });
  });

  test("a file that is gone can be written again, or let go", async () => {
    await opened(async ({ disk, sent, page, type, press }) => {
      await type("mine");
      disk.text = null;
      await press("Save");
      expect(page.text()).toContain("a.ts is gone");
      expect(button(page, "See the difference")).toBeUndefined();
      await press("Write it again");
      expect(sent.at(-1)?.if_match).toBeNull();
      expect(disk).toEqual({ text: "mine" });
      await type("mine 2");
      disk.text = null;
      await press("Save");
      await press("Close the tab");
      expect(file()).toBeUndefined();
      expect(disk.text).toBeNull();
    });
  });

  test("a second ⌘S waits for the first, and is not taken for somebody else's change", async () => {
    await opened(async ({ disk, sent, page, settle, type }) => {
      await type("A");
      await act(async () => save());
      await type("AB");
      await act(async () => save());
      await settle();
      expect(sent.map((one) => one.if_match)).toEqual(["v:base", "v:A"]);
      expect(disk.text).toBe("AB");
      expect(page.all("dialog")).toHaveLength(0);
      expect(file()?.original).toBe("AB");
    });
  });

  test("the same text on disk, a save whose answer was lost, asks nothing", async () => {
    await opened(async ({ disk, page, type, press }) => {
      await type("mine");
      disk.text = "mine";
      await press("Save");
      expect(page.all("dialog")).toHaveLength(0);
      expect(file()).toMatchObject({ content: "mine", original: "mine", version: "v:mine" });
    });
  });
});

describe("the difference between the file and the buffer", async () => {
  const { hunksBetween } = await import("../src/code/difference.tsx");
  const numbered = (count: number) => Array.from({ length: count }, (_, i) => `line ${i + 1}`);

  test("two changes far apart are two hunks, each with its place and the lines around it", () => {
    const before = numbered(30);
    const after = [...before];
    after[1] = "mine";
    after.splice(20, 0, "new a", "new b");
    const hunks = hunksBetween(before.join("\n"), after.join("\n"));
    expect(hunks.map((hunk) => hunk.header)).toEqual(["@@ -1,5 +1,5 @@", "@@ -18,6 +18,8 @@"]);
    expect(hunks[0]?.lines).toEqual([
      " line 1",
      "-line 2",
      "+mine",
      " line 3",
      " line 4",
      " line 5",
    ]);
    expect(hunks[1]?.lines.filter((line) => line[0] !== " ")).toEqual(["+new a", "+new b"]);
  });

  test("the ends of a file, an empty one, and line endings", () => {
    expect(hunksBetween("a\nb", "a\nb\nc")).toEqual([
      { index: 0, header: "@@ -1,2 +1,3 @@", lines: [" a", " b", "+c"] },
    ]);
    expect(hunksBetween("x\na", "a")).toEqual([
      { index: 0, header: "@@ -1,2 +1,1 @@", lines: ["-x", " a"] },
    ]);
    expect(hunksBetween("a\r\nb\r\n", "a\nb\n")).toEqual([]);
    for (const [before, after] of [
      ["", "a\nb\n"],
      ["a\nb\n", ""],
      ["a\nb\nc\nd", "b\nx\nd\ny"],
      ["\n\na\n", "\na\n"],
    ] as const) {
      const body = hunksBetween(before, after).flatMap((hunk) => hunk.lines);
      const side = (mark: string) =>
        body.filter((line) => line[0] === " " || line[0] === mark).map((line) => line.slice(1));
      expect(side("-").join("\n")).toBe(before);
      expect(side("+").join("\n")).toBe(after);
    }
  });
});

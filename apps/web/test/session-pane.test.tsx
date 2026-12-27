import { afterAll, afterEach, beforeEach, expect, mock, test } from "bun:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { useActionQueue } from "../src/code/action-store.ts";
import { editorFor, useEditorStore } from "../src/code/editor-store.ts";
import { api } from "../src/lib/api.ts";
import { botsQuery, membersQuery, meQuery, sessionQuery } from "../src/lib/queries.ts";
import { resetSocket } from "../src/lib/ws.ts";
import { button, fire, mount, PlainDialog, settled } from "./mini-dom.ts";

/**
 * A session is its owner's to drive (ADR-0196). Everybody else reads it: where the composer would
 * be there is whose it is and a fork, and Stop, which stays anybody's.
 */

// A stand-in for a module is every later file's too, so the real ones go back at the end.
const composer = { ...(await import("@perch/ui/composer")) };
const session = { ...(await import("@perch/ui/session")) };
const diff = { ...(await import("@perch/ui/diff")) };
const ui = { ...(await import("@perch/ui")) };
afterAll(() => {
  mock.module("@perch/ui", () => ui);
  mock.module("@perch/ui/diff", () => diff);
  mock.module("@perch/ui/composer", () => composer);
  mock.module("@perch/ui/session", () => session);
});
/** What the transcript's code block holds. */
const APPLIED = { code: "applied", path: "a.ts" };
let block = APPLIED;
/** Whether the session changed more than its diff shows. */
let truncated = false;
/** The composer's way to send. */
let say: (text: string) => void | Promise<void> = () => {};
mock.module("@perch/ui/composer", () => ({
  ...composer,
  Composer: (props: { draftKey: string; onSend: typeof say }) => {
    say = props.onSend;
    return <textarea aria-label="composer" name={props.draftKey} />;
  },
}));
mock.module("@perch/ui", () => ({ ...ui, Dialog: PlainDialog }));
mock.module("@perch/ui/diff", () => ({
  DiffView: (props: {
    files: { path: string; hunks: { index: number; decision?: string }[] }[];
    onDecide?: (path: string, hunk: number, action: "accept" | "reject") => void;
    onOpen?: (path: string) => void;
  }) => (
    <>
      <output>
        {props.files.flatMap((file) => file.hunks.map((hunk) => hunk.decision ?? "open")).join(" ")}
      </output>
      <button type="button" onClick={() => props.onDecide?.("a.ts", 0, "accept")}>
        accept
      </button>
      <button type="button" onClick={() => props.onDecide?.("a.ts", 0, "reject")}>
        reject
      </button>
      <button type="button" onClick={() => props.onOpen?.("a.ts")}>
        open
      </button>
    </>
  ),
}));
mock.module("@perch/ui/session", () => ({
  SessionTranscript: (props: {
    waitingFor?: string;
    onRestore?: unknown;
    onApply?: (block: { code: string; path: string }) => void;
  }) => (
    <>
      <pre>
        {props.waitingFor ?? "you"} {props.onRestore ? "restore" : "no-restore"}
      </pre>
      <button type="button" onClick={() => props.onApply?.(block)}>
        apply
      </button>
    </>
  ),
  ForkToContinue: (props: { owner: string; bot?: string }) => (
    <section>{`fork of ${props.bot ? `${props.bot}, ` : ""}${props.owner}`}</section>
  ),
}));
const { SessionPane } = await import("../src/code/session-pane.tsx");

class QuietSocket extends EventTarget {
  static readonly OPEN = 1;
  readyState = 0;
  send(): void {}
  close(): void {}
}
const realSocket = globalThis.WebSocket;
const realGet = api.GET;
const PATCH = "--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-before\n+after\n";
let patch = PATCH;
beforeEach(() => {
  Reflect.set(globalThis, "WebSocket", QuietSocket);
  // The transcript's replay: an empty one; and what the Changes view asks for. Everything else is
  // already in the query cache.
  patch = PATCH;
  Reflect.set(api, "GET", async (route: string) => ({
    data: {
      events: [],
      last_seq: 0,
      checkpoints: [],
      ...(route.endsWith("/diff")
        ? { files: [{ path: "a.ts", additions: 1, deletions: 1, patch }], truncated }
        : {}),
    },
    response: new Response(null, { status: 200 }),
  }));
});
afterEach(() => {
  Reflect.set(globalThis, "WebSocket", realSocket);
  Reflect.set(api, "GET", realGet);
});

let client = new QueryClient();
const SESSION = {
  id: "s",
  user_id: "ann",
  bot_id: null,
  status: "idle",
  mode: "build",
  reasoning: "auto",
  title: "Notes",
  worktree: null,
};

async function pane(options: {
  me: string;
  status?: string;
  botId?: string;
  worktree?: string;
  onNeedOwnSession?: () => void;
  onOpenPath?: (path: string) => void;
  /** Without it the session is asked for and has not come yet. */
  loaded?: boolean;
}) {
  client = new QueryClient({ defaultOptions: { queries: { staleTime: 60_000 } } });
  client.setQueryData(meQuery.queryKey, { id: options.me } as never);
  client.setQueryData(membersQuery("w").queryKey, [{ user_id: "ann", name: "Ann" }] as never);
  client.setQueryData(botsQuery("w").queryKey, [{ id: "dawn", name: "Dawn" }] as never);
  if (options.loaded !== false) {
    client.setQueryData(sessionQuery("s").queryKey, {
      ...SESSION,
      bot_id: options.botId ?? null,
      status: options.status ?? "idle",
      worktree: options.worktree ?? null,
    } as never);
  }
  return mount(
    <QueryClientProvider client={client}>
      <SessionPane
        workspaceId="w"
        projectId="p"
        sessionId="s"
        onClose={() => {}}
        onOpenSession={() => {}}
        {...(options.onNeedOwnSession ? { onNeedOwnSession: options.onNeedOwnSession } : {})}
        {...(options.onOpenPath ? { onOpenPath: options.onOpenPath } : {})}
      />
    </QueryClientProvider>,
  );
}

/** The socket goes while there is still a document for it to stop listening to. */
async function leave(page: Awaited<ReturnType<typeof pane>>): Promise<void> {
  // What was asked for comes back while there is a page to come back to.
  await settled(client);
  resetSocket();
  await page.unmount();
}

test("its owner has the composer, and the prompts are theirs to answer", async () => {
  const page = await pane({ me: "ann" });
  expect(page.all("textarea")).toHaveLength(1);
  // What is half written in it is kept under its author.
  expect(page.all("textarea")[0]?.getAttribute("name")).toBe("ann/session:s");
  expect(page.all("section")).toHaveLength(0);
  expect(page.all("pre")[0]?.textContent).toBe("you restore");
  await leave(page);
});

test("somebody else has whose it is and a fork, and nothing the api would refuse", async () => {
  const page = await pane({ me: "bob" });
  expect(page.all("textarea")).toHaveLength(0);
  // No thinking level either: how the engine behaves is the owner's to say.
  expect(page.all("select")).toHaveLength(0);
  expect(page.all("section").map((one) => one.textContent)).toEqual(["fork of Ann"]);
  expect(page.all("pre")[0]?.textContent).toBe("Ann no-restore");
  await leave(page);
});

test("a bot's session is said to be the bot's, not one that runs as the person who has the bot", async () => {
  const page = await pane({ me: "bob", botId: "dawn" });
  expect(page.all("section").map((one) => one.textContent)).toEqual(["fork of Dawn, Ann"]);
  await leave(page);
  // One this reader may not see is still a bot's.
  const unknown = await pane({ me: "bob", botId: "gone" });
  expect(unknown.all("section").map((one) => one.textContent)).toEqual(["fork of a bot, Ann"]);
  await leave(unknown);
});

test("Stop stays everybody's", async () => {
  const page = await pane({ me: "bob", status: "running" });
  expect(page.all("button").some((one) => one.textContent === "Cancel")).toBe(true);
  await leave(page);
});

test("Stop is there while a turn is on its way: its agent may take minutes to start", async () => {
  const real = api.POST;
  let taken = () => {};
  const asked: string[] = [];
  Reflect.set(api, "POST", async (route: string) => {
    asked.push(route.slice(route.lastIndexOf("/")));
    if (route.endsWith("/turns")) {
      await new Promise<void>((resolve) => {
        taken = resolve;
      });
    }
    return { data: {}, response: new Response(null, { status: 200 }) };
  });
  const page = await pane({ me: "ann" });
  try {
    const stop = () => page.all("button").find((one) => one.textContent === "Cancel");
    expect(stop()).toBeUndefined();
    let sending: void | Promise<void>;
    await act(async () => {
      sending = say("hello");
    });
    await fire(button(page, "Cancel"), "onClick");
    expect(asked).toEqual(["/turns", "/cancel"]);
    await act(async () => {
      taken();
      await sending;
    });
    await settled(client);
    expect(stop()).toBeUndefined();
  } finally {
    Reflect.set(api, "POST", real);
    await leave(page);
  }
});

test("the mode somebody picked before the session had loaded stays", async () => {
  const get = api.GET;
  const late = Promise.withResolvers<object>();
  Reflect.set(api, "GET", (route: string, ...rest: unknown[]) =>
    route === "/api/sessions/{s}" ? late.promise : Reflect.apply(get, api, [route, ...rest]),
  );
  const page = await pane({ me: "ann", loaded: false });
  const plan = () => page.all("input").find((one) => one.value === "plan");
  await fire(plan(), "onChange");
  await act(async () => {
    late.resolve({ data: SESSION, response: new Response(null, { status: 200 }) });
  });
  await settled(client);
  expect(page.text()).toContain("Notes");
  expect(plan()?.checked).toBe(true);
  await leave(page);
});

test("a queued action asks for a session of one's own, once, and stays queued for it", async () => {
  useActionQueue.getState().run("p", "review");
  let asked = 0;
  const page = await pane({
    me: "bob",
    onNeedOwnSession: () => {
      asked += 1;
    },
  });
  expect(asked).toBe(1);
  expect(useActionQueue.getState().queued.p).toBe("review");
  await leave(page);
  useActionQueue.getState().take("p");
});

test("a session of one's own that could not be had is asked for again by the next action", async () => {
  let asked = 0;
  const page = await pane({
    me: "bob",
    onNeedOwnSession: () => {
      asked += 1;
    },
  });
  const run = () => act(async () => useActionQueue.getState().run("p", "lint"));
  await run();
  expect(asked).toBe(1);
  // The screen says why there is none, and takes the action back.
  await act(async () => void useActionQueue.getState().take("p"));
  await run();
  expect(asked).toBe(2);
  useActionQueue.setState({ queued: {} });
  await page.unmount();
});

/** A tab of a.ts with typing nobody saved, and what the pane sent while it was open. */
async function withTyping(
  options: { worktree?: string },
  run: (at: {
    page: Awaited<ReturnType<typeof pane>>;
    sent: string[];
    press: (text: string) => Promise<void>;
    tab: () => ReturnType<typeof editorFor>["files"][number] | undefined;
  }) => Promise<void>,
): Promise<void> {
  const sent: string[] = [];
  const answer = (body: object) => async (route: string) => {
    sent.push(route.slice(route.lastIndexOf("/", route.lastIndexOf("/") - 1)));
    return { data: body, response: new Response(null, { status: 200 }) };
  };
  const real = { PUT: api.PUT, POST: api.POST };
  Reflect.set(api, "PUT", answer({ bytes: 8, version: "v2" }));
  Reflect.set(api, "POST", answer({ files: ["a.ts"] }));
  const store = useEditorStore.getState();
  store.open("p", "a.ts");
  store.loaded("p", "a.ts", { content: "after", encoding: "utf8", size: 5, truncated: false });
  store.edit("p", "a.ts", "after, and a paragraph");
  const page = await pane({ me: "ann", ...options });
  try {
    await run({
      page,
      sent,
      press: async (text) => {
        await fire(button(page, text), "onClick");
        await settled(client);
      },
      tab: () => editorFor(useEditorStore.getState(), "p").files[0],
    });
  } finally {
    Reflect.set(api, "PUT", real.PUT);
    Reflect.set(api, "POST", real.POST);
    useEditorStore.setState({ byProject: {} });
    await leave(page);
  }
}

test("rejecting a hunk of a file with unsaved typing asks first (ADR-0207)", async () => {
  await withTyping({}, async ({ page, sent, press, tab }) => {
    await press("Changes");
    await press("reject");
    expect(page.all("dialog").map((one) => one.textContent)).toEqual([
      expect.stringContaining("a.ts"),
    ]);
    expect(sent).toEqual([]);
    await press("Cancel");
    expect(page.all("dialog")).toHaveLength(0);
    expect(sent).toEqual([]);
    expect(tab()).toMatchObject({ content: "after, and a paragraph", loaded: true });

    await press("reject");
    await press("Discard and go on");
    expect(sent).toEqual(["/diff/apply"]);
    // The tab is read again: what is on disk now is what it shows.
    expect(tab()?.loaded).toBe(false);
  });
});

test("applying a code block asks too, and typing that began after the answer stays", async () => {
  await withTyping({}, async ({ page, sent, press, tab }) => {
    await press("apply");
    expect(page.all("dialog")).toHaveLength(1);
    await press("Cancel");
    expect(sent).toEqual([]);
    expect(tab()?.content).toBe("after, and a paragraph");

    await press("apply");
    Reflect.set(api, "PUT", async () => {
      sent.push("/fs/write");
      useEditorStore.getState().edit("p", "a.ts", "typed while it was written");
      return { data: { bytes: 8, version: "v2" }, response: new Response(null, { status: 200 }) };
    });
    await press("Discard and go on");
    expect(sent).toEqual(["/fs/write"]);
    // Still what its next save is made from: the file that was there before the block.
    expect(tab()).toMatchObject({
      content: "typed while it was written",
      original: "after",
      version: null,
      loaded: true,
    });
  });
});

test("a code block takes the line endings of the file it goes into, and brings none to a new one", async () => {
  const files: Record<string, string> = { "a.ts": "one\r\ntwo\r\n", "b.ts": "one line" };
  const written: Record<string, string> = {};
  const answer = (data: object, status = 200) => ({
    ...(status === 200 ? { data } : { error: data }),
    response: new Response(null, { status }),
  });
  const get = api.GET;
  const put = api.PUT;
  Reflect.set(
    api,
    "GET",
    async (route: string, init: { params: { query?: { path?: string } } }) => {
      const content = files[init.params.query?.path ?? ""];
      if (!route.endsWith("/fs/read")) return get(route as never, init as never);
      return content === undefined
        ? answer({ error: { code: "upstream_failed", message: "no such file" } }, 502)
        : answer({ content, encoding: "utf8", size: content.length, truncated: false });
    },
  );
  Reflect.set(
    api,
    "PUT",
    async (_route: string, init: { body: { path: string; content: string } }) => {
      written[init.body.path] = init.body.content;
      return answer({ bytes: 1, version: "v2" });
    },
  );
  try {
    for (const path of ["a.ts", "b.ts", "new.ts"]) {
      block = { path, code: "one\nthree\n" };
      const page = await pane({ me: "ann" });
      await fire(button(page, "apply"), "onClick");
      await leave(page);
    }
    // Windows endings stay, so the change is the line that changed and not all of them.
    expect(written).toEqual({
      "a.ts": "one\r\nthree\r\n",
      "b.ts": "one\nthree\n",
      "new.ts": "one\nthree\n",
    });
  } finally {
    block = APPLIED;
    Reflect.set(api, "PUT", put);
  }
});

test("a session in a worktree of its own leaves the tabs, and asks nothing about them", async () => {
  await withTyping({ worktree: "race-1" }, async ({ page, sent, press, tab }) => {
    await press("Changes");
    await press("reject");
    expect(page.all("dialog")).toHaveLength(0);
    expect(sent).toEqual(["/diff/apply"]);
    expect(tab()).toMatchObject({ content: "after, and a paragraph", loaded: true });
  });
});

test("a diff that leaves out what is too large says so (ADR-0216)", async () => {
  for (truncated of [true, false]) {
    const page = await pane({ me: "ann" });
    await fire(button(page, "Changes"), "onClick");
    await settled(client);
    expect(page.text().includes("Not every change is shown")).toBe(truncated);
    await leave(page);
  }
});

test("Open in the diff is the screen's to do, which is where the file can be seen", async () => {
  const opened: string[] = [];
  const page = await pane({ me: "ann", onOpenPath: (path) => opened.push(path) });
  await fire(button(page, "Changes"), "onClick");
  await settled(client);
  await fire(button(page, "open"), "onClick");
  expect(opened).toEqual(["a.ts"]);
  await leave(page);
});

test("an accepted change that is written again is a new one, and one that only moved is not", async () => {
  const page = await pane({ me: "ann" });
  await fire(button(page, "Changes"), "onClick");
  await settled(client);
  const decisions = () => page.all("output")[0]?.textContent;
  const rewrite = async (now: string) => {
    patch = `--- a/a.ts\n+++ b/a.ts\n${now}`;
    await act(async () => client.invalidateQueries({ queryKey: ["session", "s", "diff"] }));
    await settled(client);
  };
  await rewrite("@@ -9 +9 @@\n-before\n+after\n");
  await fire(button(page, "accept"), "onClick");
  expect(decisions()).toBe("accept");

  // A hunk above it, which moves it down.
  await rewrite("@@ -1 +1,2 @@\n-one\n+one\n+two\n@@ -9 +10 @@\n-before\n+after\n");
  expect(decisions()).toBe("open accept");

  // The same place and the same number of lines, and something else in them.
  await rewrite("@@ -9 +9 @@\n-before\n+afterwards\n");
  expect(decisions()).toBe("open");
  await leave(page);
});

test("a transcript that could not be read is not one with nothing in it", async () => {
  const answers = api.GET;
  let away = true;
  Reflect.set(api, "GET", async (route: string) =>
    away && route === "/api/sessions/{s}/events"
      ? {
          error: { error: { code: "internal", message: "the database is away" } },
          response: new Response(null, { status: 500 }),
        }
      : answers(route as never),
  );
  const page = await pane({ me: "ann" });
  await settled(client);
  expect(page.text()).toContain("the database is away");
  // The transcript, which is where an empty one says that it is.
  expect(page.all("pre")).toHaveLength(0);
  away = false;
  await fire(button(page, "Try again"), "onClick");
  await settled(client);
  expect(page.text()).not.toContain("the database is away");
  expect(page.all("pre")).toHaveLength(1);
  await leave(page);
});

test("the session's own commands are done here, and never sent to the agent as words", async () => {
  const sent: { route: string; body: unknown }[] = [];
  const realPost = api.POST;
  Reflect.set(api, "POST", async (route: string, { body }: { body: unknown }) => {
    sent.push({ route, body });
    return { data: { turn: 1, files: [] }, response: new Response(null, { status: 200 }) };
  });
  const answers = api.GET;
  Reflect.set(api, "GET", async (route: string) =>
    route === "/api/sessions/{s}/events"
      ? {
          data: {
            events: [1, 2].map((turn) => ({
              seq: turn,
              event: { type: "turn", text: "go", mode: "build" },
            })),
            last_seq: 2,
          },
          response: new Response(null, { status: 200 }),
        }
      : answers(route as never),
  );
  const page = await pane({ me: "ann" });
  await settled(client);
  const type = (text: string) =>
    act(async () => {
      await Promise.resolve(say(text)).catch(() => {});
    });
  const mode = () => page.all("input").find((one) => one.checked)?.value;

  await type("/plan");
  expect(sent).toEqual([]);
  expect(mode()).toBe("plan");
  expect(page.text()).toContain("The next turn: ");
  await type("/build the thing");
  expect(sent.at(-1)?.body).toMatchObject({ text: "the thing", mode: "build" });
  sent.length = 0;

  await type("/share");
  expect(page.text()).toContain("Perch has no /share yet");
  await type("/model");
  expect(page.text()).toContain("A session keeps its brain");
  // Going back is a question first, as it is from the transcript.
  await type("/undo");
  expect(page.all("dialog")[0]?.textContent).toContain("Restore to before turn 2?");
  expect(sent).toEqual([]);

  // An agent has commands of its own, and a path is a path.
  await type("/compact");
  await type("/etc/hosts is wrong");
  expect(sent.map((one) => (one.body as { text: string }).text)).toEqual([
    "/compact",
    "/etc/hosts is wrong",
  ]);
  Reflect.set(api, "POST", realPost);
  await leave(page);
});

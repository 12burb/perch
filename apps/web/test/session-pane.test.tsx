import { afterAll, afterEach, beforeEach, expect, mock, test } from "bun:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useActionQueue } from "../src/code/action-store.ts";
import { api } from "../src/lib/api.ts";
import { botsQuery, membersQuery, meQuery, sessionQuery } from "../src/lib/queries.ts";
import { resetSocket } from "../src/lib/ws.ts";
import { mount } from "./mini-dom.ts";

/**
 * A session is its owner's to drive (ADR-0196). Everybody else reads it: where the composer would
 * be there is whose it is and a fork, and Stop, which stays anybody's.
 */

// A stand-in for a module is every later file's too, so the real ones go back at the end.
const composer = { ...(await import("@perch/ui/composer")) };
const session = { ...(await import("@perch/ui/session")) };
afterAll(() => {
  mock.module("@perch/ui/composer", () => composer);
  mock.module("@perch/ui/session", () => session);
});
mock.module("@perch/ui/composer", () => ({ Composer: () => <textarea aria-label="composer" /> }));
mock.module("@perch/ui/session", () => ({
  SessionTranscript: (props: { waitingFor?: string; onRestore?: unknown }) => (
    <pre>
      {props.waitingFor ?? "you"} {props.onRestore ? "restore" : "no-restore"}
    </pre>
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
beforeEach(() => {
  Reflect.set(globalThis, "WebSocket", QuietSocket);
  // The transcript's replay: an empty one. Everything else is already in the query cache.
  Reflect.set(api, "GET", async () => ({
    data: { events: [], last_seq: 0 },
    response: new Response(null, { status: 200 }),
  }));
});
afterEach(() => {
  Reflect.set(globalThis, "WebSocket", realSocket);
  Reflect.set(api, "GET", realGet);
});

async function pane(options: {
  me: string;
  status?: string;
  botId?: string;
  onNeedOwnSession?: () => void;
}) {
  const client = new QueryClient({ defaultOptions: { queries: { staleTime: 60_000 } } });
  client.setQueryData(meQuery.queryKey, { id: options.me } as never);
  client.setQueryData(membersQuery("w").queryKey, [{ user_id: "ann", name: "Ann" }] as never);
  client.setQueryData(botsQuery("w").queryKey, [{ id: "dawn", name: "Dawn" }] as never);
  client.setQueryData(sessionQuery("s").queryKey, {
    id: "s",
    user_id: "ann",
    bot_id: options.botId ?? null,
    status: options.status ?? "idle",
    mode: "build",
    reasoning: "auto",
    title: "Notes",
  } as never);
  return mount(
    <QueryClientProvider client={client}>
      <SessionPane
        workspaceId="w"
        projectId="p"
        sessionId="s"
        onClose={() => {}}
        onOpenSession={() => {}}
        {...(options.onNeedOwnSession ? { onNeedOwnSession: options.onNeedOwnSession } : {})}
      />
    </QueryClientProvider>,
  );
}

/** The socket goes while there is still a document for it to stop listening to. */
async function leave(page: Awaited<ReturnType<typeof pane>>): Promise<void> {
  resetSocket();
  await page.unmount();
}

test("its owner has the composer, and the prompts are theirs to answer", async () => {
  const page = await pane({ me: "ann" });
  expect(page.all("textarea")).toHaveLength(1);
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

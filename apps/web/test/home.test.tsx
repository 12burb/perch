import { afterAll, afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { addMessages } from "@perch/ui/i18n";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { AnchorHTMLAttributes, ReactNode } from "react";
import { act } from "react";
import { useLiveChannels } from "../src/chat/live-channels.ts";
import { byWeight, roomName, unreadIn } from "../src/chat/rooms.ts";
import { api, RequestFailed } from "../src/lib/api.ts";
import {
  botsQuery,
  type ChannelRow,
  channelMembersQuery,
  channelsQuery,
  inboxQuery,
  type MessageRow,
  type MyWorkspace,
  membersQuery,
  meQuery,
  projectsQuery,
  sessionsQuery,
} from "../src/lib/queries.ts";
import { asksAgain } from "../src/lib/query-client.ts";
import { resetSocket } from "../src/lib/ws.ts";
import { type ChatKey, useKeys } from "../src/shell/chat-keys.ts";
import { button, fire, type Mounted, miniWindow, mount, PlainDialog, settled } from "./mini-dom.ts";

/** Home, its sidebar and what opens from a channel: what is there, what waits, and what failed. */

const ui = { ...(await import("@perch/ui")) };
const router = { ...(await import("@tanstack/react-router")) };
const went: unknown[] = [];
let pathname = "/nest/home";
type LinkProps = AnchorHTMLAttributes<HTMLAnchorElement> & { to: string; children: ReactNode };
mock.module("@perch/ui", () => ({ ...ui, Dialog: PlainDialog }));
mock.module("@tanstack/react-router", () => ({
  ...router,
  Link: ({ to, className, children }: LinkProps) => (
    <a href={to} className={className}>
      {children}
    </a>
  ),
  useRouter: () => null,
  useParams: () => ({}),
  useSearch: () => ({}),
  useLocation: () => ({ pathname }),
  useNavigate: () => async (to: unknown) => void went.push(to),
}));
const { BotsSection, ChannelsMain, ChannelsSection, ChannelView, DirectMessagesSection } =
  await import("../src/chat/channels.tsx");
const { ShareToSession, WorkItemFrom } = await import("../src/chat/from-message.tsx");
const { HomePeople } = await import("../src/chat/home-people.tsx");
const { LaterSection } = await import("../src/chat/later.tsx");
const { default: Members } = await import("../src/chat/members.tsx");
const { default: NewMessage } = await import("../src/chat/new-message.tsx");
const { default: Pins } = await import("../src/chat/pins.tsx");
const { SearchMain } = await import("../src/chat/search.tsx");
const { InboxMain } = await import("../src/inbox/inbox.tsx");
const { Palette } = await import("../src/shell/palette.tsx");
const { PushToasts } = await import("../src/shell/push-toasts.tsx");
// A stand-in for a module is every later file's too, so the real ones go back at the end.
afterAll(() => {
  mock.module("@perch/ui", () => ui);
  mock.module("@tanstack/react-router", () => router);
});

const W = "w";
const nest = { id: W, slug: "nest", name: "Nest", role: "member" } as MyWorkspace;
const DANA = "dana";
const person = (id: string, name: string) => ({ user_id: id, name, handle: id, role: "member" });
const everybody = [person(DANA, "Dana"), person("robin", "Robin"), person("wren", "Wren")];

function aRoom(over: Partial<ChannelRow>): ChannelRow {
  return {
    id: "c",
    type: "public",
    name: "general",
    topic: null,
    project_id: null,
    people: [],
    member_count: 2,
    member: true,
    archived: false,
    unread: 0,
    ...over,
  } as ChannelRow;
}
const withRobin = aRoom({
  id: "dm",
  type: "dm",
  name: null,
  people: [{ member_type: "user", member_id: "robin", name: "Robin" }],
} as Partial<ChannelRow>);
const said = {
  id: "m1",
  channel_id: "c",
  author_name: "Robin",
  blocks: [{ type: "text", text: "the save button\ndoes nothing" }],
  files: [],
  created_at: "2026-08-01T14:32:00.000Z",
} as unknown as MessageRow;

type Asked = { method: string; path: string; body?: unknown; params?: { path: object } };
let asked: Asked[] = [];
/** What the api answers; a test puts its own here. */
let answer: (one: Asked) => unknown = () => ({});
const methods = ["GET", "POST", "PATCH", "DELETE"] as const;
const real = {
  error: console.error,
  socket: globalThis.WebSocket,
  api: methods.map((method) => [method, api[method]] as const),
};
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
beforeEach(() => {
  // A socket that an earlier file left is not this page's.
  Reflect.set(globalThis, "document", { removeEventListener() {} });
  resetSocket();
  Reflect.deleteProperty(globalThis, "document");
  asked = [];
  answer = () => ({});
  went.length = 0;
  pathname = "/nest/home";
  Reflect.set(globalThis, "WebSocket", QuietSocket);
  // The virtual list measures its rows as they are committed, which React remarks on in development.
  console.error = (...words: unknown[]) => {
    if (!String(words[0]).startsWith("flushSync was called")) real.error(...words);
  };
  for (const method of methods) {
    Reflect.set(api, method, async (path: string, init: Omit<Asked, "method" | "path"> = {}) => {
      const one = { method, path, ...init };
      asked.push(one);
      return { data: await answer(one), response: new Response(null, { status: 200 }) };
    });
  }
});
afterEach(() => {
  Reflect.set(globalThis, "WebSocket", real.socket);
  console.error = real.error;
  for (const [method, original] of real.api) Reflect.set(api, method, original);
});

/** Mounts a screen with these queries answered; the rest go to the api. */
async function open(tree: ReactNode, ...known: (readonly [readonly unknown[], unknown])[]) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: 60_000 } },
  });
  client.setQueryData(meQuery.queryKey, { id: DANA, name: "Dana" } as never);
  for (const [key, data] of known) client.setQueryData(key, data);
  const page = await mount(<QueryClientProvider client={client}>{tree}</QueryClientProvider>);
  await settled(client);
  return { page, client, quiet: () => settled(client) };
}
/** The socket is the page's: it goes while there still is one. */
async function leave(page: Mounted): Promise<void> {
  resetSocket();
  await page.unmount();
}
const posted = (path: string) => asked.filter((one) => one.path.endsWith(path));
const alerts = (page: Mounted) =>
  ["div", "li", "p"]
    .flatMap((tag) => page.all(tag))
    .filter((one) => one.getAttribute("role") === "alert")
    .map((one) => one.textContent);
const pick = async (page: Mounted, name: string) => {
  const row = page.all("label").find((one) => (one.textContent ?? "").startsWith(name));
  const box = page.all("input").find((one) => row?.contains(one));
  await fire(box, "onChange", { target: { checked: true } });
};
const links = (page: Mounted) => page.all("a").map((one) => one.getAttribute("href"));

describe("a room", () => {
  test("is called by its name, or by who else is in it", () => {
    expect(roomName(aRoom({}))).toBe("#general");
    expect(roomName(withRobin)).toBe("Robin");
    const people = ["Robin", "Wren"].map((name) => ({
      member_type: "user",
      member_id: name,
      name,
    }));
    const group = { type: "group", name: null, people } as Partial<ChannelRow>;
    expect(roomName(aRoom({ ...group, member_count: 3 }))).toBe("Robin, Wren");
    expect(roomName(aRoom({ ...group, member_count: 6 }))).toBe("Robin, Wren and 3 more");
  });

  test("with something unread comes first, and one that is put away counts for nothing", () => {
    const rooms = [
      aRoom({ id: "a", name: "alpha" }),
      aRoom({ id: "z", name: "zulu", unread: 2 }),
      aRoom({ id: "old", name: "old", unread: 7, archived: true }),
      aRoom({ id: "out", name: "out", unread: 7, member: false }),
    ];
    expect(rooms.slice(0, 2).sort(byWeight)[0]?.name).toBe("zulu");
    expect(unreadIn(rooms)).toBe(2);
  });

  test("of two people has the other one's name in the sidebar, and is not among the channels", async () => {
    const { page } = await open(
      <>
        <DirectMessagesSection workspace={nest} onNew={() => went.push("new")} />
        <ChannelsMain workspaceId={W} workspaceSlug="nest" onNewMessage={() => {}} />
      </>,
      [channelsQuery(W).queryKey, [aRoom({}), withRobin]],
      [botsQuery(W).queryKey, []],
      [membersQuery(W).queryKey, everybody],
    );
    const items = page.all("li").map((one) => one.textContent);
    expect(items[0]).toBe("Robin");
    expect(page.text()).not.toContain("#Private");
    const rows = page.all("div").filter((one) => one.getAttribute("data-testid") === "channel-row");
    expect(rows).toHaveLength(1);
    expect(rows[0]?.textContent).toContain("general");
    const start = page
      .all("button")
      .find((one) => one.getAttribute("aria-label") === "New message");
    await fire(start, "onClick");
    expect(went).toEqual(["new"]);
    await leave(page);
  });
});

describe("what waits", () => {
  test("in a chat with a bot that was turned off is still somewhere to be read", async () => {
    const ada = {
      ...withRobin,
      id: "with-ada",
      unread: 1,
      people: [{ member_type: "bot", member_id: "ada", name: "Ada" }],
    } as ChannelRow;
    const sections = async (status: string) => {
      const { page } = await open(
        <>
          <DirectMessagesSection workspace={nest} onNew={() => {}} />
          <BotsSection workspace={nest} empty="shell.home.botsEmpty" />
        </>,
        [channelsQuery(W).queryKey, [ada]],
        [botsQuery(W).queryKey, [{ id: "ada", handle: "ada", status, channels: ["with-ada"] }]],
      );
      const items = page.all("li").map((one) => one.textContent);
      await leave(page);
      return items;
    };
    expect(await sections("active")).toEqual(["No direct messages yet.", "@ada1"]);
    // It takes no more questions, and what it had answered is there under its name.
    expect((await sections("disabled"))[0]).toBe("Ada1");
  });

  test("is counted again when something is said, and when it was read on another device", async () => {
    const client = new QueryClient();
    const rooms = channelsQuery(W).queryKey;
    const inside = channelMembersQuery(W, "c").queryKey;
    const stale = (key: readonly unknown[]) => client.getQueryState(key)?.isInvalidated;
    const fresh = () => {
      client.setQueryData(rooms, []);
      client.setQueryData(inside, []);
    };
    const Live = () => {
      useLiveChannels(W, DANA);
      return null;
    };
    const page = await mount(
      <QueryClientProvider client={client}>
        <Live />
      </QueryClientProvider>,
    );
    let seq = 0;
    const hear = async (type: string, payload: object, topic = `ws:${W}`) => {
      fresh();
      seq += 1;
      const data = JSON.stringify({ type, topic, seq, ts: "", payload });
      await act(async () => {
        QuietSocket.last?.dispatchEvent(new MessageEvent("message", { data }));
        await Bun.sleep(80);
      });
      return [stale(rooms), stale(inside)];
    };
    // A count is the list's alone: who is in the channels has not changed.
    expect(await hear("message.created", { channelId: "c" })).toEqual([true, false]);
    expect(await hear("read_state.updated", { userId: "robin" })).toEqual([false, false]);
    expect(await hear("read_state.updated", { userId: DANA })).toEqual([true, false]);
    // A bot's answer is written a piece at a time: only one that names this person is counted again.
    expect(await hear("message.updated", {})).toEqual([false, false]);
    expect(await hear("message.updated", { named: [DANA] })).toEqual([true, false]);
    expect(await hear("message.updated", { named: ["robin"], unnamed: [DANA] })).toEqual([
      true,
      false,
    ]);
    expect(await hear("message.created", {}, "ws:elsewhere")).toEqual([false, false]);
    expect(await hear("channel.member_joined", {})).toEqual([true, true]);
    await leave(page);
  });

  test("the chat's keys lead to it, and not when somebody nearer took them", async () => {
    const listeners = new Set<(event: object) => void>();
    Object.assign(miniWindow, {
      addEventListener: (_type: string, listener: (event: object) => void) =>
        listeners.add(listener),
    });
    const ran: string[] = [];
    const keys = (["a", "g"] as const).map(
      (key): ChatKey => ({
        id: key === "a" ? "unreads" : "search",
        key,
        shift: key === "a",
        shortcut: "",
        run: () => ran.push(key),
      }),
    );
    const Keys = () => {
      useKeys(keys);
      return null;
    };
    const page = await mount(<Keys />);
    const press = (over: object) => {
      let kept = false;
      const event = {
        ctrlKey: true,
        shiftKey: false,
        preventDefault: () => {
          kept = true;
        },
        ...over,
      };
      for (const hear of listeners) hear(event);
      return kept;
    };
    press({ key: "A", shiftKey: true });
    press({ key: "a" });
    press({ key: "g" });
    press({ key: "g", ctrlKey: false });
    press({ key: "g", defaultPrevented: true });
    // Held down it is pressed once, and is still not the browser's.
    expect(press({ key: "g", repeat: true })).toBe(true);
    expect(ran).toEqual(["a", "g"]);
    await leave(page);
    Object.assign(miniWindow, { addEventListener() {} });
  });
});

describe("what could not be read", () => {
  test("is asked for twice more when nobody answered, and never after a refusal", () => {
    const refused = (status: number) => new RequestFailed(status, undefined);
    expect([0, 1, 2].map((n) => asksAgain(n, refused(502)))).toEqual([true, true, false]);
    expect(asksAgain(0, new TypeError("no network"))).toBe(true);
    expect(asksAgain(0, refused(404))).toBe(false);
  });

  const screens: [string, ReactNode, string, unknown, string][] = [
    [
      "the Inbox",
      <InboxMain key="i" filter="needs-you" />,
      "Nothing needs you",
      { items: [], open: 0 },
      "Your inbox could not be read.",
    ],
    [
      "the channels",
      <ChannelsMain key="c" workspaceId={W} workspaceSlug="nest" onNewMessage={() => {}} />,
      "No channels yet",
      { channels: [] },
      "The channels could not be read.",
    ],
    [
      "a channel",
      <ChannelView key="v" workspaceId={W} workspaceSlug="nest" channelId="c" canArchive={false} />,
      "That channel is not here",
      { channels: [] },
      "This channel could not be read.",
    ],
    [
      "the sidebar",
      <ChannelsSection key="s" workspace={nest} />,
      "No channels yet",
      { channels: [] },
      "This could not be read.",
    ],
    [
      "what was saved",
      <LaterSection key="l" workspace={nest} />,
      "Nothing saved for later",
      { messages: [] },
      "This could not be read.",
    ],
    [
      "the people",
      <HomePeople key="p" workspaceId={W} />,
      "",
      { members: [] },
      "Who is here could not be read.",
    ],
  ];
  for (const [what, screen, empty, nothing, words] of screens) {
    test(`${what}: says so, and is asked for again`, async () => {
      const known = [membersQuery(W).queryKey, everybody] as const;
      answer = () => {
        throw new RequestFailed(502, undefined);
      };
      const { page, quiet } = await open(screen, ...(what === "the people" ? [] : [known]));
      expect(alerts(page)[0]).toContain(words);
      if (empty) expect(page.text()).not.toContain(empty);
      answer = () => nothing;
      await fire(button(page, "Try again"), "onClick");
      await quiet();
      expect(alerts(page)).toEqual([]);
      expect(page.text()).toContain(empty);
      await leave(page);
    });
  }

  test("a search: is not a search that found nothing", async () => {
    answer = () => {
      throw new RequestFailed(502, undefined);
    };
    const { page, quiet } = await open(<SearchMain workspaceId={W} workspaceSlug="nest" />, [
      channelsQuery(W).queryKey,
      [],
    ]);
    const q = page.all("input")[0];
    if (q) q.value = "release";
    await fire(q, "onChange");
    await act(async () => Bun.sleep(300));
    await quiet();
    expect(alerts(page)[0]).toContain("The search did not get an answer.");
    expect(page.text()).not.toContain("Nothing found");
    await leave(page);
  });
});

describe("people", () => {
  test("one is a direct message and more are a group, and it opens", async () => {
    for (const [names, type] of [
      [["Robin"], "dm"],
      [["Robin", "Wren"], "group"],
    ] as const) {
      asked = [];
      went.length = 0;
      const closed: string[] = [];
      answer = () => aRoom({ id: "made", type, name: null });
      const { page, client, quiet } = await open(
        <NewMessage workspace={nest} myId={DANA} onClose={() => closed.push(type)} />,
        [membersQuery(W).queryKey, everybody],
        [channelsQuery(W).queryKey, [aRoom({})]],
      );
      // Nobody writes to themselves.
      expect(page.text()).not.toContain("Dana");
      for (const name of names) await pick(page, name);
      await fire(page.all("form")[0], "onSubmit");
      await quiet();
      expect(posted("/channels")[0]?.body).toEqual({
        type,
        members: names.map((name) => name.toLowerCase()),
      });
      expect(went).toEqual([
        { to: "/$workspace/home/$channel", params: { workspace: "nest", channel: "made" } },
      ]);
      expect(client.getQueryData<ChannelRow[]>(channelsQuery(W).queryKey)?.length).toBe(2);
      expect(closed).toEqual([type]);
      await leave(page);
    }
  });

  const inside = (channel: ChannelRow, myId = DANA) => ({
    tree: <Members workspaceId={W} channel={channel} myId={myId} onClose={() => {}} />,
    rows: [
      { member_type: "user", member_id: DANA, name: "Dana" },
      { member_type: "user", member_id: "robin", name: "Robin" },
      { member_type: "bot", member_id: "grok", name: "Grok" },
    ],
  });

  test("of a private channel are added by whoever is in it, and taken out", async () => {
    const { tree, rows } = inside(aRoom({ type: "private", name: "hiring" }));
    const { page, quiet } = await open(
      tree,
      [membersQuery(W).queryKey, everybody],
      [channelMembersQuery(W, "c").queryKey, rows],
    );
    const lines = page.all("div").filter((one) => one.getAttribute("data-testid") === "member");
    // A bot has its name and says what it is; one leaves by oneself, from the header.
    expect(lines.map((one) => one.textContent)).toEqual(["Dana", "RobinTake out", "GrokBOT"]);
    answer = (one) => (one.method === "GET" ? { members: rows } : undefined);
    await pick(page, "Wren");
    await fire(page.all("form")[0], "onSubmit");
    await quiet();
    expect(asked.find((one) => one.method === "POST")).toMatchObject({
      path: "/api/workspaces/{ws}/channels/{channel}/members",
      params: { path: { channel: "c" } },
      body: { user_id: "wren" },
    });
    await fire(button(page, "Take out"), "onClick");
    await quiet();
    expect(asked.find((one) => one.method === "DELETE")?.params?.path).toMatchObject({
      channel: "c",
      user: "robin",
    });
    expect(alerts(page)).toEqual([]);
    await leave(page);
  });

  test("of a channel are only to be read by somebody who is not in it, and of a DM by anybody", async () => {
    for (const channel of [aRoom({ member: false }), withRobin]) {
      const { tree, rows } = inside(channel);
      const { page } = await open(
        tree,
        [membersQuery(W).queryKey, everybody],
        [channelMembersQuery(W, channel.id).queryKey, rows],
      );
      expect(page.text()).toContain("Robin");
      expect(page.all("form")).toEqual([]);
      expect(button(page, "Take out")).toBeUndefined();
      await leave(page);
    }
  });

  test("in Home are said to be here, away or not, in the reader's own words", async () => {
    addMessages("en", { "home.presence.offline": "hors ligne" });
    const { page } = await open(<HomePeople workspaceId={W} />, [
      membersQuery(W).queryKey,
      everybody,
    ]);
    expect(page.all("li")).toHaveLength(3);
    expect(page.text()).toContain("hors ligne");
    addMessages("en", { "home.presence.offline": "offline" });
    await leave(page);
  });
});

describe("a message that was", () => {
  test("saved is in the sidebar, and leads to where it was said", async () => {
    const page1 = Array.from({ length: 30 }, (_, i) => ({ ...said, id: `m${i}` }));
    answer = (one) =>
      (one.params as { query?: { before?: string } } | undefined)?.query?.before === "m29"
        ? { messages: [{ ...said, id: "older" }] }
        : { messages: page1 };
    const { page, quiet } = await open(<LaterSection workspace={nest} />);
    expect(links(page)).toHaveLength(30);
    expect(links(page)[0]).toBe("/nest/home/c?message=m0");
    expect(page.all("a")[0]?.textContent).toBe("Robin: the save button does nothing");
    await fire(button(page, "Show older ones"), "onClick");
    await quiet();
    expect(links(page).at(-1)).toBe("/nest/home/c?message=older");
    await leave(page);
  });

  test("pinned is in the channel's list of them", async () => {
    answer = () => ({ messages: [said] });
    const { page } = await open(
      <Pins workspaceId={W} workspaceSlug="nest" channel={aRoom({})} onClose={() => {}} />,
    );
    expect(links(page)).toEqual(["/nest/home/c?message=m1"]);
    expect(page.text()).toContain("the save button");
    await leave(page);
  });

  const common = {
    workspaceId: W,
    workspaceSlug: "nest",
    projectId: "p2",
    message: said,
    onClose: () => {},
  };
  const projects = [
    projectsQuery(W).queryKey,
    [
      { id: "p1", key: "SITE", name: "Site" },
      { id: "p2", key: "APP", name: "App" },
    ],
  ] as const;

  test("a bug report is a work item, on the board of the channel's project", async () => {
    answer = () => ({ id: "i1", identifier: "APP-7" });
    const { page, quiet } = await open(<WorkItemFrom {...common} />, projects);
    await fire(page.all("form")[0], "onSubmit");
    await quiet();
    expect(posted("/work-items")[0]).toMatchObject({
      params: { path: { ws: W, project: "p2" } },
      body: {
        title: "the save button does nothing",
        description: "the save button\ndoes nothing",
        thread_root_id: "m1",
      },
    });
    expect(page.text()).toContain("APP-7 is on the board.");
    expect(links(page)).toEqual(["/nest/work?project=p2&item=i1"]);
    await leave(page);
  });

  test("something for an agent is said to a session of one's own, quoted", async () => {
    const session = (id: string, over: object) => ({
      id,
      title: id,
      user_id: DANA,
      status: "idle",
      ...over,
    });
    const { page, quiet } = await open(
      <ShareToSession {...common} myId={DANA} from="#general" />,
      projects,
      [
        sessionsQuery(W, "p2").queryKey,
        [
          session("robins", { user_id: "robin" }),
          session("over", { status: "ended" }),
          session("mine", {}),
        ],
      ],
    );
    expect(page.all("option").map((one) => one.textContent)).toEqual(["Site", "App", "mine"]);
    await fire(page.all("form")[0], "onSubmit");
    await quiet();
    expect(posted("/turns")[0]).toMatchObject({
      params: { path: { s: "mine" } },
      body: { text: "Robin said in #general:\n\n> the save button\n> does nothing" },
    });
    expect(links(page)).toEqual(["/nest/code/APP?session=mine"]);
    await leave(page);
  });
});

test("a push is said once, not over what is being read, and goes away by itself", async () => {
  const heard = new Set<(event: MessageEvent) => void>();
  const worker = {
    addEventListener: (_type: string, listener: (event: MessageEvent) => void) =>
      heard.add(listener),
    removeEventListener: (_type: string, listener: (event: MessageEvent) => void) =>
      heard.delete(listener),
  };
  const before = Object.getOwnPropertyDescriptor(navigator, "serviceWorker");
  Object.defineProperty(navigator, "serviceWorker", { configurable: true, value: worker });
  const timers = spyOn(globalThis, "setTimeout");
  try {
    pathname = "/nest/home/c";
    const { page } = await open(<PushToasts />);
    const push = (url: string, tag: string) =>
      act(async () => {
        for (const hear of heard) {
          hear({ data: { type: "push", title: tag, body: "hello", url, tag } } as MessageEvent);
        }
      });
    await push("/nest/home/c?message=m1", "here");
    expect(page.text()).toBe("");
    await push("/nest/home/other?message=m2", "there");
    expect(page.text()).toContain("there");
    // Its time is up.
    const due = timers.mock.calls.findLast(([, ms]) => ms === 8_000);
    await act(async () => (due?.[0] as (() => void) | undefined)?.());
    expect(page.text()).toBe("");
    await leave(page);
  } finally {
    timers.mockRestore();
    if (before) Object.defineProperty(navigator, "serviceWorker", before);
    else Reflect.deleteProperty(navigator, "serviceWorker");
  }
});

test("a palette that does not come leaves the page alone, and is asked for again when it is wanted", async () => {
  let asked = 0;
  const load = async () => {
    asked += 1;
    if (asked === 1) throw new TypeError("Failed to fetch dynamically imported module");
    return (props: { open: boolean }) => <p>{props.open ? "the palette" : "closed"}</p>;
  };
  const at = (open: boolean) => (
    <>
      <h1>Home</h1>
      <Palette open={open} onOpenChange={() => {}} commands={[]} load={load} />
    </>
  );
  const page = await mount(at(false));
  await act(async () => Bun.sleep(5));
  expect(page.text()).toBe("Home");
  await page.render(at(true));
  await act(async () => Bun.sleep(5));
  expect(page.text()).toBe("Homethe palette");
  await page.render(at(false));
  expect([page.text(), asked]).toEqual(["Homeclosed", 2]);
  await leave(page);
});

test("a queue longer than a page says how long it is, and is read on", async () => {
  const item = (n: number) => ({
    id: `i${n}`,
    kind: "mention",
    title: `Line ${n}.`,
    body: "",
    url: null,
    status: "open",
    snoozed_until: null,
    created_at: "2026-08-01T14:32:00.000Z",
  });
  const all = Array.from({ length: 120 }, (_, n) => item(n));
  answer = (one) => {
    const { before } = (one.params as { query?: { before?: string } }).query ?? {};
    const from = before ? all.findIndex(({ id }) => id === before) + 1 : 0;
    return { items: all.slice(from, from + 100), open: 150, total: all.length };
  };
  const { page, quiet } = await open(<InboxMain filter="mentions" />);
  await quiet();
  // How many are in this section, not how many wait in all.
  expect(page.text()).toContain("120 waiting");
  expect(page.text()).not.toContain("Line 119.");
  await fire(button(page, "Show 20 more"), "onClick");
  await quiet();
  expect(page.text()).toContain("Line 119.");
  expect(button(page, "Show 20 more")).toBeUndefined();
  await leave(page);
});

test("the Inbox's badge counts the queue the Inbox opens on", () => {
  // One entry in the cache, so the two cannot disagree.
  expect(inboxQuery().queryKey).toEqual(inboxQuery({ status: "open" }).queryKey);
});

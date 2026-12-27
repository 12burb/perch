/**
 * Reading a conversation a page at a time (spec §7.1 `messages?before&after&limit`; ADR-0208). A
 * channel and a thread are read the same way, so both are a `Source` here, and what comes back is
 * kept as one `MessageWindow` in the query cache: scrolling widens it in place, and reading it
 * again keeps what was already read further back.
 */
import { type QueryClient, type QueryKey, queryOptions } from "@tanstack/react-query";
import { api, unwrap } from "../lib/api.ts";
import type { MessageRow } from "../lib/queries.ts";
import { type MessageWindow, rereadOver, withNewer, withOlder } from "./window.ts";

/** How much is read at a time, and the most the api gives in one page. */
export const PAGE = 100;
const MOST = 200;
/** How many pages back a window is read again: what was said before that is unlikely to change. */
const REREAD_PAGES = 5;
/** How many messages one request may name. */
export const MAX_IDS = 100;

type Page = { before?: string; after?: string; limit: number };
type Answer = { rows: MessageRow[]; root?: MessageRow | undefined };
type Source = (page: Page) => Promise<Answer>;

function channelSource(workspaceId: string, channelId: string): Source {
  return async (query) => ({
    rows: unwrap(
      await api.GET("/api/workspaces/{ws}/channels/{channel}/messages", {
        params: { path: { ws: workspaceId, channel: channelId }, query },
      }),
    ).messages,
  });
}

function threadSource(workspaceId: string, rootId: string): Source {
  return async (query) => {
    const { messages } = unwrap(
      await api.GET("/api/workspaces/{ws}/messages/{message}/thread", {
        params: { path: { ws: workspaceId, message: rootId }, query },
      }),
    );
    const root = messages.find((row) => row.id === rootId);
    return { rows: messages.filter((row) => row !== root), root };
  };
}

/** Messages of a channel by id, replies included; what is not there (any more) is left out. */
export async function readMessages(
  workspaceId: string,
  channelId: string,
  ids: readonly string[],
): Promise<MessageRow[]> {
  return unwrap(
    await api.GET("/api/workspaces/{ws}/channels/{channel}/messages", {
      params: { path: { ws: workspaceId, channel: channelId }, query: { ids: ids.join(",") } },
    }),
  ).messages;
}

/** The end of a conversation, and as much before it as the page already had. */
async function readEnd(
  source: Source,
  known: () => MessageWindow | undefined,
): Promise<MessageWindow> {
  const oldest = known()?.rows[0]?.id;
  const limit = oldest ? MOST : PAGE;
  const { rows, root } = await source({ limit });
  let read = rows;
  let more = rows.length === limit;
  for (let page = 1; page < REREAD_PAGES && more && oldest; page += 1) {
    const first = read[0]?.id;
    if (!first || first <= oldest) break;
    const further = (await source({ before: first, limit: MOST })).rows;
    read = [...further, ...read];
    more = further.length === MOST;
  }
  return rereadOver(known(), { rows: read, older: more, newer: false, root });
}

/**
 * Reads on from a part of a conversation for as far as the page had it already, so that what was
 * said and changed there since is in it too, and a page that was at the end still is.
 */
async function readOn(
  source: Source,
  known: () => MessageWindow | undefined,
  part: MessageWindow,
): Promise<MessageWindow> {
  const until = known()?.rows.at(-1)?.id ?? "";
  let { rows, newer } = part;
  for (let page = 1; page < REREAD_PAGES && newer; page += 1) {
    const last = rows.at(-1)?.id;
    if (!last || last >= until) break;
    const further = (await source({ after: last, limit: MOST })).rows;
    rows = [...rows, ...further];
    newer = further.length === MOST;
  }
  return rereadOver(known(), { ...part, rows, newer });
}

/** A thread from its beginning: the message it answers, and the first replies to it. */
async function readStart(
  source: Source,
  known: () => MessageWindow | undefined,
  rootId: string,
  self: () => Promise<MessageRow[]>,
): Promise<MessageWindow> {
  const [[root], { rows }] = await Promise.all([self(), source({ after: rootId, limit: PAGE })]);
  return readOn(source, known, { rows, older: false, newer: rows.length === PAGE, root });
}

/** A conversation around one message of it, which `self` reads. */
async function readAround(
  source: Source,
  known: () => MessageWindow | undefined,
  id: string,
  self: () => Promise<MessageRow[]>,
): Promise<MessageWindow> {
  const half = PAGE / 2;
  const [before, own, after] = await Promise.all([
    source({ before: id, limit: half }),
    self(),
    source({ after: id, limit: half }),
  ]);
  return readOn(source, known, {
    rows: [...before.rows, ...own.filter((row) => row.id === id), ...after.rows],
    older: before.rows.length === half,
    newer: after.rows.length === half,
    // A page of replies comes without the message they answer.
    root: own.find((row) => row.id !== id),
  });
}

/** A channel's own flow: its end, or the part around one message (`at`). */
export function messagesQuery(workspaceId: string, channelId: string, at: string | null = null) {
  const queryKey: QueryKey = ["workspace", workspaceId, "messages", channelId, at ?? "end"];
  return queryOptions({
    queryKey,
    queryFn: ({ client }): Promise<MessageWindow> => {
      const source = channelSource(workspaceId, channelId);
      const known = () => client.getQueryData<MessageWindow>(queryKey);
      return at
        ? readAround(source, known, at, () => readMessages(workspaceId, channelId, [at]))
        : readEnd(source, known);
    },
    enabled: workspaceId !== "" && channelId !== "",
  });
}

/** A thread: its end and the message it answers, or the part around one message of it (`at`). */
export function threadQuery(
  workspaceId: string,
  channelId: string,
  rootId: string,
  at: string | null = null,
) {
  const queryKey: QueryKey = ["workspace", workspaceId, "thread", rootId, at ?? "end"];
  return queryOptions({
    queryKey,
    queryFn: ({ client }): Promise<MessageWindow> => {
      const source = threadSource(workspaceId, rootId);
      const known = () => client.getQueryData<MessageWindow>(queryKey);
      if (!at) return readEnd(source, known);
      const self = () => readMessages(workspaceId, channelId, [...new Set([rootId, at])]);
      return at === rootId
        ? readStart(source, known, rootId, self)
        : readAround(source, known, at, self);
    },
    enabled: workspaceId !== "" && rootId !== "",
  });
}

/** Waits for the readings that are on their way, so that what is read next is not written over. */
export async function readingsSettled(client: QueryClient, prefixes: QueryKey[]): Promise<void> {
  const reading = prefixes
    .flatMap((queryKey) => client.getQueryCache().findAll({ queryKey, type: "active" }))
    .filter((query) => query.state.fetchStatus === "fetching");
  await Promise.allSettled(reading.map((query) => query.fetch()));
}

const widening = new Set<string>();

/**
 * One more page on either side of a window in the cache. Asked again while it is on its way, it
 * is that same page; one that fails is asked for the next time somebody scrolls there.
 */
async function widen(
  client: QueryClient,
  queryKey: QueryKey,
  source: Source,
  side: "older" | "newer",
): Promise<void> {
  const window = client.getQueryData<MessageWindow>(queryKey);
  const edge = side === "older" ? window?.rows[0]?.id : window?.rows.at(-1)?.id;
  const asked = JSON.stringify([queryKey, side]);
  if (!window?.[side] || !edge || widening.has(asked)) return;
  widening.add(asked);
  try {
    const { rows } = await source(
      side === "older" ? { before: edge, limit: PAGE } : { after: edge, limit: PAGE },
    );
    const more = rows.length === PAGE;
    client.setQueryData<MessageWindow>(
      queryKey,
      (now) => now && (side === "older" ? withOlder(now, rows, more) : withNewer(now, rows, more)),
    );
  } finally {
    widening.delete(asked);
  }
}

export function widenChannel(
  client: QueryClient,
  at: { workspaceId: string; channelId: string; around: string | null },
  side: "older" | "newer",
): Promise<void> {
  const { queryKey } = messagesQuery(at.workspaceId, at.channelId, at.around);
  return widen(client, queryKey, channelSource(at.workspaceId, at.channelId), side);
}

export function widenThread(
  client: QueryClient,
  at: { workspaceId: string; channelId: string; rootId: string; around: string | null },
  side: "older" | "newer",
): Promise<void> {
  const { queryKey } = threadQuery(at.workspaceId, at.channelId, at.rootId, at.around);
  return widen(client, queryKey, threadSource(at.workspaceId, at.rootId), side);
}

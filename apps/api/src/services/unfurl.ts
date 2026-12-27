/**
 * Unfurls for Perch identifiers (spec §1 "every object has a stable URL, a `perch://` deep link,
 * and an identifier … that unfurls when pasted"; §5.2; task 2.3).
 *
 * An identifier is a kind and a reference (`identifiersIn` in @perch/events, which the web app reads
 * a message with too). Resolving one is a read like any other: the card comes back only when the caller could have opened the thing itself, and
 * a reference to something in another workspace resolves to nothing at all.
 */
import type { Channel, Db } from "@perch/db";
import { schema } from "@perch/db";
import { type Identifier, type IdentifierKind, identifiersIn } from "@perch/events/identifiers";
import { and, eq, or, sql } from "drizzle-orm";
import { findChannelByName, memberChannelIds } from "../repos/channels.ts";
import { getMessage } from "../repos/messages.ts";
import { findProject, findProjectByKey } from "../repos/projects.ts";
import { getSession } from "../repos/sessions.ts";
import { getWorkItem, workItemByNumber } from "../repos/work.ts";
import { messagePath } from "./messages.ts";
import { identifierOf } from "./work.ts";

const { codingSessions, workspaces, users } = schema;

export type UnfurlCard = {
  /** Exactly what was written, so the client can put the card beside it. */
  identifier: string;
  kind: IdentifierKind;
  title: string;
  subtitle: string | null;
  /** Where the thing lives in this Perch, as a path. */
  url: string;
};

/** As many identifiers as one request may ask about: a message is not a crawl budget. */
export const MAX_IDENTIFIERS = 20;

export type UnfurlDeps = { db: { db: Db } };

/**
 * A reference is an id only when it is shaped like one. Length alone is not enough — the grammar
 * allows any 36 characters, and handing Postgres a non-uuid where a uuid column is compared is an
 * error, not a miss — so anything else is a name, a key or a prefix.
 */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isUuid = (ref: string): boolean => UUID.test(ref);

type Who = { workspaceId: string; userId: string };

/** The least of a session's id that is looked up: less than this is hardly ever meant as one. */
const MIN_SESSION_REF = 4;

/**
 * A session is named by its id or by enough of it, from either end, to be the only one it could be.
 * Ids are UUIDv7s: they begin with the time, so sessions opened within a minute of each other begin
 * alike, and end at random. A part that fits two is nobody's, and gets no card.
 */
async function sessionByRef(deps: UnfurlDeps, who: Who, ref: string) {
  if (isUuid(ref)) return getSession(deps.db.db, ref);
  if (ref.length < MIN_SESSION_REF || !/^[0-9a-f-]+$/.test(ref)) return null;
  const like = (pattern: string) =>
    sql`${codingSessions.id}::text like ${sql.param(pattern, codingSessions.title)}`;
  const [found, another] = await deps.db.db
    .select()
    .from(codingSessions)
    .where(
      and(eq(codingSessions.workspaceId, who.workspaceId), or(like(`${ref}%`), like(`%${ref}`))),
    )
    .limit(2);
  return found && !another ? found : null;
}

async function sessionCard(
  deps: UnfurlDeps,
  who: Who,
  found: Identifier,
): Promise<UnfurlCard | null> {
  const session = await sessionByRef(deps, who, found.ref.toLowerCase());
  if (!session || session.workspaceId !== who.workspaceId) return null;
  const slug = await slugOf(deps, who.workspaceId);
  return {
    identifier: found.identifier,
    kind: "session",
    title: session.title ?? `Session ${session.id.slice(-8)}`,
    subtitle: `${session.engine} · ${session.status}`,
    url: `/${slug}/code/${session.projectId}?session=${session.id}`,
  };
}

/** A work item, by the `KEY-123` it is known by or by its id. */
async function itemCard(deps: UnfurlDeps, who: Who, found: Identifier): Promise<UnfurlCard | null> {
  const { db } = deps.db;
  const [, key = "", number = ""] = /^(.+)-(\d{1,9})$/.exec(found.ref) ?? [];
  const byId = isUuid(found.ref);
  const named = !byId && key ? await findProjectByKey(db, who.workspaceId, key) : null;
  const item = byId
    ? await getWorkItem(db, found.ref)
    : named && (await workItemByNumber(db, named.id, Number(number)));
  if (!item || item.workspaceId !== who.workspaceId) return null;
  const project = named ?? (await findProject(db, who.workspaceId, item.projectId));
  if (!project) return null;
  const slug = await slugOf(deps, who.workspaceId);
  return {
    identifier: found.identifier,
    kind: "item",
    title: item.title,
    // The state as the board calls it, so the card and the column agree.
    subtitle: `${identifierOf(project.key, item.number)} · ${item.state.replaceAll("_", " ")}`,
    url: `/${slug}/work?project=${project.id}&item=${item.id}`,
  };
}

async function projectCard(
  deps: UnfurlDeps,
  who: Who,
  found: Identifier,
): Promise<UnfurlCard | null> {
  const project = isUuid(found.ref)
    ? await findProject(deps.db.db, who.workspaceId, found.ref)
    : // `key` is citext, so NEST and nest are the same project (spec §6).
      await findProjectByKey(deps.db.db, who.workspaceId, found.ref);
  if (!project) return null;
  const slug = await slugOf(deps, who.workspaceId);
  return {
    identifier: found.identifier,
    kind: "project",
    title: project.name,
    subtitle: project.key,
    url: `/${slug}/code/${project.id}`,
  };
}

async function channelById(
  deps: UnfurlDeps,
  workspaceId: string,
  id: string,
): Promise<Channel | null> {
  const [row] = await deps.db.db
    .select()
    .from(schema.channels)
    .where(and(eq(schema.channels.id, id), eq(schema.channels.workspaceId, workspaceId)))
    .limit(1);
  return row ?? null;
}

/** A channel unfurls only for somebody who could have found it: public, or one they are in. */
async function channelCard(
  deps: UnfurlDeps,
  who: Who,
  found: Identifier,
): Promise<UnfurlCard | null> {
  const channel: Channel | null = isUuid(found.ref)
    ? await channelById(deps, who.workspaceId, found.ref)
    : await findChannelByName(deps.db.db, who.workspaceId, found.ref);
  if (!channel) return null;
  if (channel.type !== "public") {
    const mine = await memberChannelIds(deps.db.db, who.userId);
    if (!mine.includes(channel.id)) return null;
  }
  const slug = await slugOf(deps, who.workspaceId);
  return {
    identifier: found.identifier,
    kind: "channel",
    title: `#${channel.name ?? ""}`,
    subtitle: channel.topic,
    url: `/${slug}/home/${channel.id}`,
  };
}

/** A message unfurls as who said it and the first of what they said, in a channel you can see. */
async function messageCard(
  deps: UnfurlDeps,
  who: Who,
  found: Identifier,
): Promise<UnfurlCard | null> {
  if (!isUuid(found.ref)) return null;
  const message = await getMessage(deps.db.db, found.ref);
  if (!message || message.workspaceId !== who.workspaceId || message.deletedAt) return null;
  const card = await channelCard(deps, who, {
    identifier: found.identifier,
    kind: "channel",
    ref: message.channelId,
  });
  if (!card) return null;
  const [author] =
    message.authorType === "user"
      ? await deps.db.db
          .select({ name: users.name })
          .from(users)
          .where(eq(users.id, message.authorId))
          .limit(1)
      : [];
  const said = message.blocks
    .map((block) => ("text" in block && typeof block.text === "string" ? block.text : ""))
    .join(" ")
    .trim();
  return {
    identifier: found.identifier,
    kind: "message",
    title: author?.name ?? "Someone",
    subtitle: said.length > 140 ? `${said.slice(0, 137)}…` : said || card.title,
    url: messagePath(await slugOf(deps, who.workspaceId), message),
  };
}

/** Asked every time rather than remembered: a workspace can be renamed between two messages. */
async function slugOf(deps: UnfurlDeps, workspaceId: string): Promise<string> {
  const [row] = await deps.db.db
    .select({ slug: workspaces.slug })
    .from(workspaces)
    .where(eq(workspaces.id, workspaceId))
    .limit(1);
  return row?.slug ?? workspaceId;
}

/** Cards for the identifiers a caller may see; anything else is simply absent. */
export async function unfurl(
  deps: UnfurlDeps,
  who: Who,
  identifiers: string[],
): Promise<UnfurlCard[]> {
  const cards: UnfurlCard[] = [];
  const asked = identifiers.slice(0, MAX_IDENTIFIERS).flatMap((raw) => identifiersIn(raw));
  // A link that names a workspace is about that one, whatever the reference would find in this one.
  const here = asked.some((found) => found.workspace) ? await slugOf(deps, who.workspaceId) : null;
  for (const found of asked) {
    if (found.workspace && found.workspace !== here) continue;
    const card = await CARDS[found.kind](deps, who, found);
    if (card) cards.push(card);
  }
  return cards;
}

const CARDS: Record<
  IdentifierKind,
  (deps: UnfurlDeps, who: Who, found: Identifier) => Promise<UnfurlCard | null>
> = {
  session: sessionCard,
  project: projectCard,
  channel: channelCard,
  message: messageCard,
  item: itemCard,
};

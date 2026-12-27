/**
 * What a channel says (spec §5.2; task 2.2): the messages, virtualized; the toolbar that appears on
 * the one under the pointer or the keyboard, and behind a button where there is neither; the thread
 * that hangs off a message; and the composer that writes the next one, with the mention list §4
 * promised.
 *
 * A message is blocks, so this renders blocks — text with its mentions picked out, code, and the
 * files it points at. The interactive ones are the shared BlockRenderer's (task 2.5); the cards a
 * session sends (diff, session, tool) arrive with the bot runtime in 2.6.
 *
 * How the messages get here is ADR-0208's: a window of the conversation in the query cache
 * (`messages-query.ts`), kept up to date by its events (`live.ts`), and in front of it whatever this
 * person has said that has not arrived yet (`outbox.ts`).
 */
import "@perch/ui/i18n/chat";
import { Badge, BotBadge, Button, Dialog, t } from "@perch/ui";
import { type BlockAct, BlockRenderer, type ChatBlock } from "@perch/ui/blocks";
import { ChainHeader, type ChainHop } from "@perch/ui/chain";
import { Composer, type MentionQuery, putBack, type Suggestion } from "@perch/ui/composer";
import { dayOf, exactly, onSameDay, whenSaid } from "@perch/ui/when";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useVirtualizer } from "@tanstack/react-virtual";
import { Ellipsis } from "lucide-react";
import {
  type ReactNode,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { api, RequestFailed, unwrap } from "../lib/api.ts";
import {
  channelMembersQuery,
  channelsQuery,
  type MessageRow,
  membersQuery,
  meQuery,
} from "../lib/queries.ts";
import { usePageVisible } from "../lib/visible.ts";
import { getSocket } from "../lib/ws.ts";
import { Announcer } from "./announce.ts";
import { canPick, internalHref, isOpen, raceView } from "./cards.ts";
import { EditMessage, editable } from "./edit-message.tsx";
import { Changes, coalesced } from "./live.ts";
import {
  MAX_IDS,
  messagesQuery,
  readingsSettled,
  readMessages,
  threadQuery,
  widenChannel,
  widenThread,
} from "./messages-query.ts";
import { became, clientPart, newClientId, type Unsent } from "./outbox.ts";
import { CodeBlock, type CodeHome, MessageText } from "./said.tsx";
import { getOutbox } from "./sending.ts";
import { holds, type MessageWindow, shownIn, withRows } from "./window.ts";

function message(error: unknown): string {
  return error instanceof RequestFailed ? error.message : t("common.error");
}

/**
 * Perch identifiers in a line — `session:8f2c`, `project:NEST`, `channel:general`, `message:<id>`
 * and their `perch://` longhand. Kept in step with `identifiersIn` in the api's unfurl service,
 * which is the side that decides what any of them resolve to.
 */
export function identifiersIn(text: string): string[] {
  const found: string[] = [];
  const patterns = [
    /(?:^|[\s(<])(session|project|channel|message):([a-zA-Z0-9][a-zA-Z0-9._-]{0,63})/g,
    /perch:\/\/(session|project|channel|message)\/([a-zA-Z0-9][a-zA-Z0-9._-]{0,63})/g,
  ];
  for (const pattern of patterns) {
    for (const match of text.matchAll(pattern)) {
      const identifier = `${(match[1] ?? "").toLowerCase()}:${match[2] ?? ""}`;
      if (!found.includes(identifier)) found.push(identifier);
    }
  }
  return found;
}

/** How many identifiers the api resolves in one ask. */
const MAX_IDENTIFIERS = 20;

/**
 * What to ask the api about: the identifiers on screen, the newest message's first, because the ask
 * holds twenty and what was said last is what is being read.
 */
function identifiersOf(rows: readonly MessageRow[]): string[] {
  const found = new Set<string>();
  for (const row of [...rows].sort((a, b) => (a.id < b.id ? 1 : -1))) {
    for (const block of row.blocks) {
      for (const identifier of identifiersIn(String(block.text ?? ""))) {
        found.add(identifier);
        if (found.size === MAX_IDENTIFIERS) return [...found];
      }
    }
  }
  return [...found];
}

export type UnfurlCard = {
  identifier: string;
  kind: string;
  title: string;
  subtitle: string | null;
  url: string;
};

/** What an identifier turned out to be, as a card under the message that said it. */
function Unfurls(props: { row: MessageRow; cards: Map<string, UnfurlCard> }) {
  const found = props.row.blocks
    .flatMap((block) => identifiersIn(String(block.text ?? "")))
    .map((identifier) => props.cards.get(identifier))
    .filter((card): card is UnfurlCard => Boolean(card));
  if (found.length === 0) return null;
  return (
    <div className="mt-1 flex flex-col gap-1">
      {found.map((card) => (
        <a
          key={card.identifier}
          href={card.url}
          data-testid="unfurl"
          className="block rounded border border-border border-l-2 border-l-accent bg-raised px-2 py-1 text-sm hover:bg-surface-2"
        >
          <span className="font-medium">{card.title}</span>
          {card.subtitle ? <span className="text-fg-subtle"> · {card.subtitle}</span> : null}
        </a>
      ))}
    </div>
  );
}

/** Bytes, the way a chat says them. */
export function sizeOf(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

/** An image is shown; anything else is named, and both are a link to the download. */
function FileBlock(props: { file: MessageRow["files"][number] }) {
  const { file } = props;
  return (
    <a
      href={`/api/files/${file.id}`}
      data-testid="file"
      download={file.name}
      className="mt-1 inline-flex max-w-full flex-col gap-1 rounded border border-border bg-raised p-2 text-sm hover:bg-surface-2"
    >
      {file.preview ? (
        <img
          src={`/api/files/${file.id}/preview`}
          alt={file.name}
          className="max-h-64 max-w-full rounded object-contain"
        />
      ) : null}
      <span className="truncate">
        {file.name} · {sizeOf(file.size)}
      </span>
    </a>
  );
}

/** The blocks the shared renderer owns; everything else this file draws itself. */
const INTERACTIVE = new Set(["button", "select", "form", "approve_deny"]);

function Blocks(props: {
  blocks: MessageRow["blocks"];
  files?: MessageRow["files"];
  /** Who posted them: a race card acts only when the system did (ADR-0174). */
  authorType?: MessageRow["author_type"] | undefined;
  /** Left out for a reader: the blocks still show, they just take no answer (task 2.5). */
  onAct?: ((input: BlockAct) => void) | undefined;
  /** Who is reading: a question may be for one person only (ADR-0196). */
  viewerId?: string | undefined;
  acting?: string | null;
  home: CodeHome;
}): ReactNode {
  return (
    <>
      {props.blocks.map((block, index) => {
        const key = `${block.type}-${index}`;
        const blockId = typeof block.id === "string" ? block.id : "";
        if (INTERACTIVE.has(block.type) || block.type === "progress") {
          return (
            <BlockRenderer
              key={key}
              block={block as ChatBlock}
              {...(props.onAct ? { onAct: props.onAct } : {})}
              viewerId={props.viewerId}
              pending={props.acting !== null && props.acting === blockId}
            />
          );
        }
        if (block.type === "file") {
          const file = (props.files ?? []).find((row) => row.id === block.fileId);
          return file ? <FileBlock key={key} file={file} /> : null;
        }
        if (block.type === "deploy_card") {
          return <DeployCard key={key} block={block as Record<string, unknown>} />;
        }
        if (block.type === "webhook_card") {
          return <WebhookCard key={key} block={block as Record<string, unknown>} />;
        }
        if (block.type === "queue_card") {
          return <QueueCard key={key} block={block as Record<string, unknown>} />;
        }
        if (block.type === "race_card") {
          return (
            <RaceCard
              key={key}
              block={block as Record<string, unknown>}
              authorType={props.authorType}
            />
          );
        }
        if (block.type === "preflight_card") {
          return <PreflightCard key={key} block={block as Record<string, unknown>} />;
        }
        if (block.type === "background_card") {
          return <BackgroundCard key={key} block={block as Record<string, unknown>} />;
        }
        if (block.type === "plan_card") {
          return <PlanCard key={key} block={block as Record<string, unknown>} />;
        }
        if (block.type === "session_card" || block.type === "diff_card") {
          return <WorkCard key={key} kind={block.type} block={block as Record<string, unknown>} />;
        }
        if (block.type === "code") {
          return (
            <CodeBlock
              key={key}
              code={String(block.code ?? "")}
              lang={typeof block.language === "string" ? block.language : null}
              path={typeof block.path === "string" ? block.path : null}
              home={props.home}
            />
          );
        }
        return <MessageText key={key} text={String(block.text ?? "")} home={props.home} />;
      })}
    </>
  );
}

/** For what is opened to be used at once. As a ref it runs when the element comes, and not again. */
const takeFocus = (el: HTMLElement | null) => el?.focus();

/** The emoji the picker offers first. Everything else arrives with the full picker in Phase 3. */
const QUICK = ["\u{1F44D}", "\u{1F389}", "\u{1F440}", "\u2764\uFE0F", "\u{1F604}", "\u{1F680}"];

/** The pills under a message: one per emoji, each a toggle of your own reaction (task 2.3). */
function Reactions(props: { row: MessageRow; actions: RowActions }) {
  if (props.row.reactions.length === 0) return null;
  return (
    <div className="mt-1 flex flex-wrap gap-1">
      {props.row.reactions.map((pill) => (
        <button
          key={pill.emoji}
          type="button"
          data-testid="reaction"
          aria-pressed={pill.mine}
          aria-label={t(props.actions.writes ? "chat.reactionCount" : "chat.reactionTally", {
            emoji: pill.emoji,
            count: pill.count,
          })}
          disabled={!props.actions.writes}
          onClick={() => props.actions.onReact(props.row, pill.emoji, !pill.mine)}
          className={`rounded-full border px-2 text-sm ${
            pill.mine ? "border-accent bg-accent-soft text-accent" : "border-border bg-surface-2"
          }`}
        >
          <span aria-hidden="true">
            {pill.emoji} {pill.count}
          </span>
        </button>
      ))}
    </div>
  );
}

type RowActions = {
  onReply: (message: MessageRow) => void;
  /** Answering an interactive block (task 2.5); left out when this reader may not. */
  onAct?: ((message: MessageRow, input: BlockAct) => void) | undefined;
  /** The block whose answer is on its way, so it holds still until it lands. */
  acting?: string | null;
  viewerId: string;
  /** Whether this reader may say something here: a reaction, a pin and a reply are that too. */
  writes: boolean;
  /** The messages with a reply of this reader's that has not been sent, which only its thread shows. */
  notAnswered: ReadonlySet<string>;
  onReact: (message: MessageRow, emoji: string, on: boolean) => void;
  onEdit: (message: MessageRow) => void;
  onDelete: (message: MessageRow) => void;
  onPin: (message: MessageRow) => void;
  onBookmark: (message: MessageRow) => void;
  onHistory: (message: MessageRow) => void;
  canEdit: (message: MessageRow) => boolean;
  canDelete: (message: MessageRow) => boolean;
};

/** When it was said: short on screen, and exact for whoever asks. */
function SaidAt(props: { at: string }) {
  return (
    <time dateTime={props.at} title={exactly(props.at)} className="text-sm text-fg-subtle">
      {whenSaid(props.at)}
    </time>
  );
}

function MessageItem(props: {
  row: MessageRow;
  actions: RowActions;
  inThread: boolean;
  cards: Map<string, UnfurlCard>;
  home: CodeHome;
  /** The message a link led to. */
  target: boolean;
}) {
  const { row, actions } = props;
  const [picking, setPicking] = useState(false);
  /** The toolbar opened by its button, which is the only way to it where nothing can hover. */
  const [menu, setMenu] = useState(false);
  const moreRef = useRef<HTMLButtonElement>(null);
  const reactRef = useRef<HTMLButtonElement>(null);
  if (row.deleted_at) {
    return (
      <article
        className="px-2 py-1 text-sm text-fg-subtle"
        data-testid="message"
        data-message-id={row.id}
        tabIndex={-1}
      >
        {t("chat.deleted")}
      </article>
    );
  }
  /** An action chosen from the menu is the end of the menu. */
  const choose = (act: (row: MessageRow) => void) => () => {
    act(row);
    setMenu(false);
    setPicking(false);
  };
  const putPickerAway = () => {
    // Before it goes, or the focus it holds goes with it.
    (menu ? moreRef.current : reactRef.current)?.focus();
    setPicking(false);
    setMenu(false);
  };
  return (
    <article
      data-testid="message"
      data-message-id={row.id}
      data-target={props.target || undefined}
      tabIndex={-1}
      className="group relative rounded px-2 py-1 hover:bg-surface-2 focus-within:bg-surface-2 data-target:ring-2 data-target:ring-accent data-target:ring-inset"
    >
      <div className="flex items-baseline gap-2 [@media(hover:none)]:pr-touch">
        <span className="font-semibold">{row.author_name ?? t("chat.someone")}</span>
        {row.author_type === "bot" ? <BotBadge /> : null}
        <SaidAt at={row.created_at} />
        {row.pinned ? <Badge tone="accent">{t("chat.pinned")}</Badge> : null}
        {row.bookmarked ? <Badge>{t("chat.saved")}</Badge> : null}
      </div>
      <Blocks
        blocks={row.blocks}
        files={row.files}
        authorType={row.author_type}
        {...(actions.onAct ? { onAct: (input: BlockAct) => actions.onAct?.(row, input) } : {})}
        acting={actions.acting ?? null}
        viewerId={actions.viewerId}
        home={props.home}
      />
      <Unfurls row={row} cards={props.cards} />
      <Reactions row={row} actions={actions} />
      {row.edited_at ? (
        <button
          type="button"
          className="text-sm text-fg-subtle underline"
          onClick={() => actions.onHistory(row)}
        >
          {t("chat.edited")}
        </button>
      ) : null}
      {!props.inThread && row.reply_count > 0 ? (
        <button
          type="button"
          data-testid="reply-count"
          className="block text-sm text-accent"
          onClick={() => actions.onReply(row)}
        >
          {t("chat.replies", { count: row.reply_count })}
        </button>
      ) : null}
      {!props.inThread && actions.notAnswered.has(row.id) ? (
        <button
          type="button"
          className="block text-left text-sm text-danger underline"
          onClick={() => actions.onReply(row)}
        >
          {t("chat.unsentReply")}
        </button>
      ) : null}

      {/* Where nothing hovers, the toolbar has a button of its own: what is not to be seen is not
          to be pressed either (ADR-0208). */}
      <Button
        ref={moreRef}
        size="touch"
        variant="ghost"
        aria-label={t("chat.moreActions")}
        aria-expanded={menu}
        className="absolute top-0 right-0 hidden text-fg-subtle [@media(hover:none)]:inline-flex"
        onClick={() => {
          setMenu((open) => !open);
          setPicking(false);
        }}
      >
        <Ellipsis className="size-4" aria-hidden="true" />
      </Button>
      {/* The hover toolbar (spec §5.2). It is always in the DOM so the keyboard reaches it. */}
      <div
        role="toolbar"
        aria-label={t("chat.actions", { name: row.author_name ?? "" })}
        onKeyDown={(event) => {
          if (event.key !== "Escape" || !menu) return;
          moreRef.current?.focus();
          setMenu(false);
        }}
        className={`items-center gap-1 rounded border border-border bg-surface shadow-sm ${
          menu
            ? "mt-1 flex w-fit max-w-full flex-wrap"
            : "pointer-events-none absolute top-0 right-1 hidden opacity-0 transition-opacity group-focus-within:pointer-events-auto group-focus-within:opacity-100 group-hover:pointer-events-auto group-hover:opacity-100 [@media(hover:hover)]:flex"
        }`}
      >
        {props.inThread || !actions.writes ? null : (
          <Button size={menu ? "touch" : "sm"} variant="ghost" onClick={choose(actions.onReply)}>
            {t("chat.reply")}
          </Button>
        )}
        {actions.writes ? (
          <>
            <Button
              ref={reactRef}
              size={menu ? "touch" : "sm"}
              variant="ghost"
              aria-expanded={picking}
              onClick={() => setPicking((open) => !open)}
            >
              {t("chat.react")}
            </Button>
            <Button size={menu ? "touch" : "sm"} variant="ghost" onClick={choose(actions.onPin)}>
              {row.pinned ? t("chat.unpin") : t("chat.pin")}
            </Button>
          </>
        ) : null}
        <Button size={menu ? "touch" : "sm"} variant="ghost" onClick={choose(actions.onBookmark)}>
          {row.bookmarked ? t("chat.unsave") : t("chat.save")}
        </Button>
        {actions.canEdit(row) ? (
          <Button size={menu ? "touch" : "sm"} variant="ghost" onClick={choose(actions.onEdit)}>
            {t("chat.edit")}
          </Button>
        ) : null}
        {actions.canDelete(row) ? (
          <Button size={menu ? "touch" : "sm"} variant="ghost" onClick={choose(actions.onDelete)}>
            {t("chat.delete")}
          </Button>
        ) : null}
      </div>

      {/* The quick picker, opened from the toolbar and closed by choosing or by Escape. */}
      {picking ? (
        <div
          role="toolbar"
          aria-label={t("chat.reactWith")}
          data-open
          className={`flex gap-1 rounded border border-border bg-surface p-1 shadow-sm ${
            menu ? "mt-1 w-fit" : "absolute top-8 right-1 z-10"
          }`}
          onKeyDown={(event) => {
            if (event.key === "Escape") putPickerAway();
          }}
        >
          {QUICK.map((emoji, index) => (
            <button
              key={emoji}
              ref={index === 0 ? takeFocus : undefined}
              type="button"
              className={`rounded px-1 text-md hover:bg-surface-2 ${menu ? "min-h-touch min-w-touch" : ""}`}
              aria-label={t("chat.reactWithEmoji", { emoji })}
              onClick={() => {
                putPickerAway();
                actions.onReact(
                  row,
                  emoji,
                  !row.reactions.some((p) => p.emoji === emoji && p.mine),
                );
              }}
            >
              <span aria-hidden="true">{emoji}</span>
            </button>
          ))}
        </div>
      ) : null}
    </article>
  );
}

type UnsentActions = {
  name: string;
  onAgain: (unsent: Unsent) => void;
  onEdit: ((unsent: Unsent) => void) | undefined;
  onDiscard: (unsent: Unsent) => void;
};

/** Whether it waits for one that was refused: in a new chat, the message the others hang off. */
function isBehind(unsent: Unsent, all: readonly Unsent[]): boolean {
  if (unsent.chat === null || unsent.state !== "waiting") return false;
  const first = all.find((one) => one.chat === unsent.chat);
  return first !== unsent && first?.state === "refused";
}

/** Tried without an answer. Being tried again by itself is no news, and does not change it. */
const isStuck = (unsent: Unsent) => unsent.stuck && unsent.state !== "refused";
/** Its author should know: it is not simply on its way. */
const isNews = (unsent: Unsent) => isStuck(unsent) || unsent.state === "refused";

function standingOf(unsent: Unsent, behind: boolean): string {
  if (behind) return t("chat.unsentBehind");
  if (isStuck(unsent)) return t("chat.unsentHeld");
  if (unsent.state !== "refused") return t("chat.unsentSending");
  return unsent.reason ? t("chat.unsentRefused", { reason: unsent.reason }) : t("chat.unsentNever");
}

/** Something this person has said that has not arrived: what it says, and how it stands (ADR-0208). */
function UnsentItem(props: {
  unsent: Unsent;
  behind: boolean;
  actions: UnsentActions;
  home: CodeHome;
}) {
  const { unsent, actions } = props;
  const waits = props.behind || isNews(unsent);
  return (
    <article data-testid="unsent" className="rounded px-2 py-1">
      <div className="flex items-baseline gap-2">
        <span className="font-semibold">{actions.name || t("chat.someone")}</span>
        <SaidAt at={new Date(unsent.at).toISOString()} />
      </div>
      {unsent.file ? (
        <FileBlock file={unsent.file} />
      ) : (
        <MessageText text={unsent.text} home={props.home} />
      )}
      <div className="flex flex-wrap items-center gap-2 text-sm">
        <span className={unsent.state === "refused" ? "text-danger" : "text-fg-muted"}>
          {standingOf(unsent, props.behind)}
        </span>
        {waits ? (
          <>
            {props.behind ? null : (
              <Button size="sm" onClick={() => actions.onAgain(unsent)}>
                {t("chat.tryAgain")}
              </Button>
            )}
            {unsent.file || !actions.onEdit ? null : (
              <Button size="sm" variant="ghost" onClick={() => actions.onEdit?.(unsent)}>
                {t("chat.edit")}
              </Button>
            )}
            <Button size="sm" variant="ghost" onClick={() => actions.onDiscard(unsent)}>
              {t("chat.discard")}
            </Button>
          </>
        ) : null}
      </div>
    </article>
  );
}

/** How near the end still counts as being at it, and how near an edge the next page is asked for. */
const NEAR_END = 80;
const REACH = 600;

type Item = { key: string; at: string; row?: MessageRow; unsent?: Unsent };

/** What there is to draw: the window, and then what has been said and is not in it yet. */
function itemsOf(rows: readonly MessageRow[], unsent: readonly Unsent[]): Item[] {
  return [
    ...rows.map((row) => ({ key: row.id, at: row.created_at, row })),
    ...unsent.map((one) =>
      one.sent
        ? { key: one.sent.id, at: one.sent.created_at, row: one.sent }
        : { key: one.clientId, at: new Date(one.at).toISOString(), unsent: one },
    ),
  ];
}

/** The lines a screen reader hears about a flow, newest last; `announce.ts` decides which. */
function useAnnouncements(
  window: MessageWindow | undefined,
  rows: readonly MessageRow[],
  unsent: readonly Unsent[],
  myId: string,
): { id: number; text: string }[] {
  const [lines, setLines] = useState<{ id: number; text: string }[]>([]);
  const say = useCallback((text: string) => {
    setLines((said) => [...said.slice(-4), { id: (said.at(-1)?.id ?? 0) + 1, text }]);
  }, []);
  const announcer = useRef<Announcer | null>(null);
  useEffect(() => {
    announcer.current = new Announcer(say);
    return () => announcer.current?.stop();
  }, [say]);
  const atItsEnd = window !== undefined && !window.newer;
  useEffect(() => {
    if (atItsEnd) announcer.current?.follow(rows, myId);
  }, [atItsEnd, rows, myId]);
  /** One's own messages are not read back, but one that did not arrive is news. */
  const stood = useRef(new Map<string, string>());
  useEffect(() => {
    const now = new Map(unsent.filter(isNews).map((one) => [one.clientId, standingOf(one, false)]));
    for (const [id, standing] of now) if (stood.current.get(id) !== standing) say(standing);
    stood.current = now;
  }, [unsent, say]);
  return lines;
}

/**
 * A conversation, virtualized (spec §4): it opens at its end and stays there while the reader does,
 * and otherwise at `target`. More of it is read as an edge comes near, and what is on screen stays
 * where it is while that happens.
 */
function Flow(props: {
  window: MessageWindow | undefined;
  /** Reads it again, for one that could not be read. */
  onReadAgain: (() => void) | undefined;
  unsent: Unsent[];
  actions: RowActions;
  unsentActions: UnsentActions;
  label: string;
  cards: Map<string, UnfurlCard>;
  home: CodeHome;
  /** A chat with a bot is already a thread, so nothing in it offers to start another. */
  inThread?: boolean;
  target: string | null;
  onWiden: (side: "older" | "newer") => Promise<void>;
  /** Whether the last message there is is on screen. */
  onEnd?: ((atEnd: boolean) => void) | undefined;
  /** Back to the end, from a window that does not reach it. */
  onLatest: () => void;
}) {
  const { window: held, target, onEnd } = props;
  const rows = useMemo(() => shownIn(held), [held]);
  const items = useMemo(() => itemsOf(rows, props.unsent), [rows, props.unsent]);
  const newer = held?.newer ?? false;
  const parentRef = useRef<HTMLDivElement>(null);
  const [wasAtEnd, setAtEnd] = useState(target === null);
  // A link leads away from the end, as far as anybody knows before it has been followed. In this very
  // render: the list decides in it whether to go along with what has arrived.
  const [ledTo, setLedTo] = useState(target);
  const atEnd = wasAtEnd && (target === null || target === ledTo);
  if (ledTo !== target) {
    setLedTo(target);
    setAtEnd(atEnd);
  }
  const [widening, setWidening] = useState(false);
  // A page that is added below is not something that has just been said: it is not followed.
  const wasNewer = useRef(newer);
  useEffect(() => {
    wasNewer.current = newer;
  }, [newer]);
  const virtualizer = useVirtualizer({
    count: items.length,
    getScrollElement: () => parentRef.current,
    estimateSize: () => 64,
    overscan: 8,
    getItemKey: (index) => items[index]?.key ?? index,
    anchorTo: "end",
    followOnAppend: atEnd && !newer && !wasNewer.current,
    scrollEndThreshold: NEAR_END,
  });

  /** Where the reader is, and whether there is more to read there. */
  const latest = useRef({ held, onWiden: props.onWiden });
  latest.current = { held, onWiden: props.onWiden };
  const busy = useRef(false);
  const look = useCallback(() => {
    const el = parentRef.current;
    if (!el) return;
    const below = el.scrollHeight - el.scrollTop - el.clientHeight;
    setAtEnd(below < NEAR_END);
    const now = latest.current;
    const side =
      now.held?.older && el.scrollTop < REACH
        ? "older"
        : now.held?.newer && below < REACH
          ? "newer"
          : null;
    if (!side || busy.current) return;
    busy.current = true;
    setWidening(true);
    // One that fails is asked for again by the next scroll.
    void now
      .onWiden(side)
      .catch(() => {})
      .finally(() => {
        busy.current = false;
        setWidening(false);
      });
  }, []);
  useEffect(() => {
    const el = parentRef.current;
    if (!el) return;
    el.addEventListener("scroll", look, { passive: true });
    return () => el.removeEventListener("scroll", look);
  }, [look]);
  const endSeen = held !== undefined && atEnd && !newer;
  useEffect(() => onEnd?.(endSeen), [onEnd, endSeen]);

  /** What this flow was last scrolled to on purpose: its end when it opened, or a message. */
  const placed = useRef<string | null>(null);
  useLayoutEffect(() => {
    if (items.length === 0) return;
    const index = target ? items.findIndex((item) => item.key === target) : -1;
    if (index >= 0) {
      if (placed.current === target) return;
      placed.current = target;
      virtualizer.scrollToIndex(index, { align: "center" });
      setTimeout(look, 0);
    } else if (placed.current === null) {
      placed.current = "end";
      virtualizer.scrollToEnd();
    }
  }, [items, target, virtualizer, look]);
  // The keyboard and a screen reader go where the link led.
  const focused = useRef<string | null>(null);
  useEffect(() => {
    if (!target || focused.current === target) return;
    const el = parentRef.current?.querySelector<HTMLElement>(`[data-message-id="${target}"]`);
    if (!el) return;
    focused.current = target;
    el.focus({ preventScroll: true });
  });

  // What one says oneself is always seen going out, wherever one had scrolled to. What was left from
  // before is in the list as well, and nobody is taken away from what they read for that.
  const saidAt = props.unsent.at(-1)?.at ?? 0;
  const seenOut = useRef(Date.now());
  useEffect(() => {
    if (saidAt <= seenOut.current) return;
    seenOut.current = saidAt;
    virtualizer.scrollToEnd();
  }, [saidAt, virtualizer]);
  // A thread that opens or a composer that grows takes from this box's height, not from its end; and
  // whoever was at the end when the connection went is at the end of what was said meanwhile.
  const height = virtualizer.scrollRect?.height ?? 0;
  const lastKey = items.at(-1)?.key;
  const stay = useRef(atEnd);
  stay.current = atEnd && !newer;
  // biome-ignore lint/correctness/useExhaustiveDependencies: for each of the two that changes
  useEffect(() => {
    if (height > 0 && stay.current) virtualizer.scrollToEnd();
  }, [height, lastKey, virtualizer]);

  const lines = useAnnouncements(held, rows, props.unsent, props.actions.viewerId);
  const notRead =
    !held && props.onReadAgain ? (
      <div className="p-2 text-center text-sm text-fg-subtle">
        <p role="alert">{t("chat.notRead")}</p>
        <Button size="sm" className="mt-2" onClick={props.onReadAgain}>
          {t("chat.tryAgain")}
        </Button>
      </div>
    ) : null;
  return (
    <div className="relative flex min-h-0 flex-1 flex-col">
      {notRead}
      <div
        ref={parentRef}
        role="log"
        // The region below speaks for it: rows come and go here as somebody scrolls.
        aria-live="off"
        aria-label={props.label}
        aria-busy={held === undefined}
        // For the focus to come back to. Tab goes to what is in it, and scrolls it from there.
        tabIndex={-1}
        data-testid="channel-flow"
        className="min-h-0 flex-1 overflow-auto px-1 py-2"
      >
        {items.length === 0 ? (
          <div className="py-6 text-center text-sm text-fg-subtle">
            {held ? t("chat.noMessages") : notRead ? null : t("common.loading")}
          </div>
        ) : (
          <div className="relative w-full" style={{ height: virtualizer.getTotalSize() }}>
            {virtualizer.getVirtualItems().map((virtual) => {
              const item = items[virtual.index];
              if (!item) return null;
              const above = items[virtual.index - 1];
              // Of the first one here it is not known while there is more before it, and a line that
              // goes away again when that arrives would move what is being read.
              const newDay = above ? !onSameDay(above.at, item.at) : !held?.older;
              return (
                <div
                  key={virtual.key}
                  ref={virtualizer.measureElement}
                  data-index={virtual.index}
                  className="absolute top-0 left-0 w-full has-data-open:z-10"
                  style={{ transform: `translateY(${virtual.start}px)` }}
                >
                  {newDay ? (
                    <p
                      data-testid="day"
                      className="flex items-center gap-2 px-2 py-1 text-sm text-fg-muted before:h-px before:flex-1 before:bg-border after:h-px after:flex-1 after:bg-border"
                    >
                      {dayOf(item.at)}
                    </p>
                  ) : null}
                  {item.row ? (
                    <MessageItem
                      row={item.row}
                      actions={props.actions}
                      inThread={props.inThread ?? false}
                      cards={props.cards}
                      home={props.home}
                      target={item.key === target}
                    />
                  ) : null}
                  {item.unsent ? (
                    <UnsentItem
                      unsent={item.unsent}
                      behind={isBehind(item.unsent, props.unsent)}
                      actions={props.unsentActions}
                      home={props.home}
                    />
                  ) : null}
                </div>
              );
            })}
          </div>
        )}
      </div>
      {widening ? (
        <p
          role="status"
          className="pointer-events-none absolute inset-x-0 top-1 mx-auto w-fit rounded bg-overlay px-2 py-0.5 text-sm text-fg-muted shadow-sm"
        >
          {t("chat.loadingMore")}
        </p>
      ) : null}
      {items.length > 0 && (!atEnd || newer) ? (
        <Button
          size="sm"
          className="absolute inset-x-0 bottom-2 mx-auto w-fit shadow-sm"
          onClick={() => {
            if (newer) props.onLatest();
            else virtualizer.scrollToEnd();
            // The button goes with the scroll; the flow it belongs to is where the reader is.
            parentRef.current?.focus({ preventScroll: true });
          }}
        >
          {t("chat.toLatest")}
        </Button>
      ) : null}
      <div aria-live="polite" data-testid="chat-announcements" className="sr-only">
        {lines.map((line) => (
          <p key={line.id}>{line.text}</p>
        ))}
      </div>
    </div>
  );
}

/** Asks before something is gone for good. */
function Confirm(props: {
  open: boolean;
  title: string;
  words: string;
  action: string;
  onConfirm: () => void;
  onClose: () => void;
}) {
  return (
    <Dialog
      open={props.open}
      onOpenChange={(open) => {
        if (!open) props.onClose();
      }}
      title={props.title}
      className="w-[min(420px,calc(100vw-32px))]"
    >
      <p className="text-md">{props.words}</p>
      <div className="mt-4 flex justify-end gap-2">
        <Button onClick={props.onClose}>{t("chat.keep")}</Button>
        <Button variant="danger" onClick={props.onConfirm}>
          {props.action}
        </Button>
      </div>
    </Dialog>
  );
}

/**
 * Puts the keyboard back on what opened a surface, or as near to it as is still on screen: the
 * message it was about (its own menu, where the toolbar is behind one), and then the conversation.
 * Only when the surface that closes holds the focus, so nobody is taken away from where they went.
 */
function focusBack(input: {
  closing: HTMLElement | null;
  opener: HTMLElement | null;
  within: HTMLElement | null;
  messageId: string;
}): void {
  const active = document.activeElement;
  const held = active?.isConnected && active !== document.body;
  if (held && !input.closing?.contains(active)) return;
  const shown = (el: HTMLElement | null | undefined) =>
    el?.isConnected && el.getClientRects().length > 0 ? el : null;
  const about = input.within?.querySelector<HTMLElement>(`[data-message-id="${input.messageId}"]`);
  const to =
    shown(input.opener) ??
    shown(about) ??
    input.within?.querySelector<HTMLElement>('[data-testid="channel-flow"]');
  to?.focus();
}

/** What a link into a channel names: a message, or a thread as a whole. */
export type LinkedTo = { message?: string | undefined; thread?: string | undefined };

export type ChatView = {
  /** The message the open chat hangs off; null while it has none. */
  rootId: string | null;
  /** The client id of its first message, for a chat that was started here and since. */
  key: string | null;
  /** The first message of a new chat has been said, under this client id. */
  onStart: (key: string) => void;
  /** A link led into this chat. */
  onOpen: (rootId: string) => void;
};

const NONE: MessageRow[] = [];
/** A chat nobody has said anything in: there is nothing to wait for. */
const NOTHING_YET: MessageWindow = { rows: NONE, older: false, newer: false };

export function ChannelTranscript(props: {
  workspaceId: string;
  workspaceSlug: string;
  channelId: string;
  channelName: string;
  /** The project the channel belongs to, which is where a file somebody names is. */
  projectId?: string | null | undefined;
  canModerate: boolean;
  /** Whether the reader is in the channel: a channel you only watch has no composer. */
  member: boolean;
  /** An archived channel is a record: it is read, and nothing is added to it. */
  archived?: boolean;
  /** Where a link led, and what to do once the reader has gone on from there. */
  linked?: LinkedTo | undefined;
  onLinkLeft?: (() => void) | undefined;
  /**
   * One chat at a time, which is how a room shared with a bot reads (spec §5.2 "DM-a-bot"; task
   * 2.9): the flow is that chat, the composer answers in it, and a chat with no root yet is a new
   * one — the next thing said starts it.
   */
  chat?: ChatView | undefined;
}) {
  const { workspaceId, channelId, chat } = props;
  const queryClient = useQueryClient();
  const outbox = getOutbox();
  const me = useQuery(meQuery);
  const myId = me.data?.id ?? "";
  const people = useQuery(membersQuery(workspaceId)).data ?? [];
  const inChannel = useQuery(channelMembersQuery(workspaceId, channelId)).data ?? [];
  const channels = useQuery(channelsQuery(workspaceId)).data ?? [];
  const container = useRef<HTMLDivElement>(null);
  const opener = useRef<HTMLElement | null>(null);
  const editBox = useRef<HTMLDivElement>(null);
  const threadBox = useRef<HTMLElement>(null);
  const historyBox = useRef<HTMLElement>(null);
  /** The part of the channel, and of the thread, on screen: around a message, or their end. */
  const [around, setAround] = useState<string | null>(null);
  const [threadAround, setThreadAround] = useState<string | null>(null);
  /** The message a link led to, and whether it is still being looked for. */
  const [target, setTarget] = useState<{ id: string; inThread: boolean } | null>(null);
  const [looking, setLooking] = useState(Boolean(props.linked?.message));
  /** Opened by a link: the end is not shown first, to be taken away again a moment later. */
  const [arriving, setArriving] = useState(looking);
  const [threadRoot, setThreadRoot] = useState<string | null>(props.linked?.thread ?? null);
  const [editing, setEditing] = useState<MessageRow | null>(null);
  const [historyOf, setHistoryOf] = useState<string | null>(null);
  const [deleting, setDeleting] = useState<MessageRow | null>(null);
  const [discarding, setDiscarding] = useState<Unsent | null>(null);
  const [error, setError] = useState<string | null>(null);
  // In a chat the open thread is the chat itself; elsewhere it is whatever the panel has open.
  const openThread = chat ? chat.rootId : threadRoot;
  const reading = useQuery(messagesQuery(workspaceId, channelId, around));
  const window = reading.data;
  const readingThread = useQuery(
    threadQuery(workspaceId, channelId, openThread ?? "", threadAround),
  );
  const thread = readingThread.data;
  const history = useQuery({
    queryKey: ["workspace", workspaceId, "messages", historyOf, "edits"],
    queryFn: async () =>
      unwrap(
        await api.GET("/api/workspaces/{ws}/messages/{message}/edits", {
          params: { path: { ws: workspaceId, message: historyOf ?? "" } },
        }),
      ).edits,
    enabled: Boolean(historyOf),
  });

  /** What has been said here and has not arrived, in the flow and in the open thread. */
  const saying = useSyncExternalStore(outbox.subscribe, outbox.snapshot, outbox.snapshot);
  const [unsent, unsentReplies] = useMemo(() => {
    const here = saying.filter((one) => one.userId === myId && one.channelId === channelId);
    const missingFrom = (held: MessageWindow | undefined) => (one: Unsent) =>
      !shownIn(held).some((row) => became(row, one));
    if (chat) {
      const inIt = here.filter((one) =>
        one.chat !== null
          ? one.chat === chat.key || (chat.rootId && outbox.rootOf(one.chat) === chat.rootId)
          : one.threadRootId !== null && one.threadRootId === chat.rootId,
      );
      return [inIt.filter(missingFrom(thread)), []];
    }
    return [
      here.filter((one) => one.threadRootId === null).filter(missingFrom(window)),
      here
        .filter((one) => one.threadRootId !== null && one.threadRootId === threadRoot)
        .filter(missingFrom(thread)),
    ];
  }, [saying, myId, channelId, chat, threadRoot, window, thread, outbox]);
  const notAnswered = useMemo(
    () =>
      new Set(
        saying
          .filter((one) => one.userId === myId && one.channelId === channelId && isNews(one))
          .flatMap((one) => one.threadRootId ?? []),
      ),
    [saying, myId, channelId],
  );

  /** Puts messages that were read one by one, or answered with, where they are on screen. */
  const land = useCallback(
    (rows: MessageRow[]) => {
      for (const kind of ["messages", "thread"]) {
        const queryKey =
          kind === "messages"
            ? ["workspace", workspaceId, kind, channelId]
            : ["workspace", workspaceId, kind];
        queryClient.setQueriesData<MessageWindow>({ queryKey, type: "active" }, (held) =>
          held?.rows ? withRows(held, rows) : held,
        );
      }
    },
    [queryClient, workspaceId, channelId],
  );

  const onScreen = useRef({ window, thread, openThread });
  onScreen.current = { window, thread, openThread };
  const changesRef = useRef<Changes<MessageRow> | null>(null);

  /**
   * The channel's events, each read for what it names (ADR-0208). Everything else on this
   * workspace's topic concerns this screen only in part: a message in another channel is a count in
   * the sidebar, and somebody who just joined has to be in the mention list before anybody names
   * them.
   */
  useEffect(() => {
    const topic = `ws:${workspaceId}`;
    const mine = [
      ["workspace", workspaceId, "messages", channelId],
      ["workspace", workspaceId, "thread"],
    ];
    const again = (queryKey: string[], exact = false) =>
      queryClient.invalidateQueries({ queryKey, exact });
    const changes = new Changes<MessageRow>({
      most: MAX_IDS,
      read: async (ids) => {
        await readingsSettled(queryClient, mine);
        return readMessages(workspaceId, channelId, ids);
      },
      land: (rows) => {
        land(rows);
        // A reply that was taken down is one less on the message it answered.
        const roots = rows.filter((row) => row.deleted_at).map((row) => row.thread_root_id);
        changes.touch(...roots.filter((id): id is string => id !== null && isShown(id)));
      },
      readAll: () => Promise.all(mine.map((key) => again(key))),
    });
    changesRef.current = changes;
    const isShown = (id: string) =>
      holds(onScreen.current.window, id) || holds(onScreen.current.thread, id);
    const counts = coalesced(() => again(["workspace", workspaceId, "channels"], true));
    const chains = coalesced(() => again(["workspace", workspaceId, "chain"]));
    const members = coalesced(() =>
      Promise.all([
        again(["workspace", workspaceId, "members"]),
        again(["workspace", workspaceId, "channels", channelId, "members"]),
      ]),
    );
    const socket = getSocket();
    socket.subscribe(topic);
    const off = socket.onEvent((envelope) => {
      if (envelope.topic !== topic) return;
      const { type } = envelope;
      if (type.startsWith("message.") || type.startsWith("reaction.")) {
        const about = envelope.payload as {
          channelId: string;
          messageId: string;
          threadRootId?: string;
        };
        if (type === "message.created" || type === "message.deleted") counts.ask();
        if (about.channelId !== channelId) return;
        const { messageId: id, threadRootId: root } = about;
        if (type !== "message.created") {
          // Read only if somebody is looking at it, or is about to: what is being read now may be
          // from before the change.
          const { window, thread, openThread } = onScreen.current;
          const opening = !window || (openThread && !thread);
          if (opening || isShown(id) || changes.expects(id)) changes.touch(id);
        } else if (!root) changes.touch(id);
        else {
          if (isShown(root) || changes.expects(root)) changes.touch(root);
          if (onScreen.current.openThread === root) changes.touch(id);
        }
      }
      // A hop, or the breaker: the thread's header says what the bots have been doing (task 2.7).
      if (type.startsWith("bot.") || type.startsWith("thread.")) chains.ask();
      if (type.startsWith("channel.")) members.ask();
    });
    const offArrivals = outbox.onArrival((row) => {
      if (row.channel_id !== channelId) return;
      land([row]);
      if (row.thread_root_id && isShown(row.thread_root_id)) changes.touch(row.thread_root_id);
    });
    return () => {
      off();
      offArrivals();
      for (const one of [changes, counts, chains, members]) one.stop();
    };
  }, [workspaceId, channelId, queryClient, outbox, land]);

  /** A change this person made has been answered: with the message as it is now, or with nothing. */
  const changed = (row: MessageRow) => {
    setError(null);
    land([row]);
  };
  const failed = (err: unknown) => setError(message(err));

  // ── Where a link leads ──────────────────────────────────────────────────────────────────────
  const linkedMessage = props.linked?.message;
  const linkedThread = props.linked?.thread;
  const openChat = chat?.onOpen;
  // biome-ignore lint/correctness/useExhaustiveDependencies: once for each link that is followed
  useEffect(() => {
    if (!linkedMessage) {
      setLooking(false);
      setArriving(false);
      if (!linkedThread) return;
      if (openChat) openChat(linkedThread);
      else setThreadRoot(linkedThread);
      return;
    }
    let left = false;
    setLooking(true);
    readMessages(workspaceId, channelId, [linkedMessage])
      .then(([row]) => {
        if (left) return;
        if (!row) {
          setError(t("chat.messageGone"));
          return;
        }
        const root = row.thread_root_id ?? (openChat ? row.id : null);
        setTarget({ id: row.id, inThread: root !== null });
        if (root) {
          if (!holds(threadAt(root), row.id)) setThreadAround(row.id);
          if (openChat) openChat(root);
          else setThreadRoot(root);
        } else if (!holds(endOf(), row.id)) setAround(row.id);
      })
      .catch((err: unknown) => {
        if (!left) failed(err);
      })
      .finally(() => {
        if (left) return;
        setLooking(false);
        setArriving(false);
      });
    return () => {
      left = true;
    };
  }, [linkedMessage, linkedThread]);
  const endOf = () =>
    queryClient.getQueryData<MessageWindow>(messagesQuery(workspaceId, channelId).queryKey);
  const threadAt = (root: string) =>
    queryClient.getQueryData<MessageWindow>(threadQuery(workspaceId, channelId, root).queryKey);
  /** Back to the end of the flow, or of the thread, from wherever a link had led. */
  const toLatest = (side: "channel" | "thread") => {
    if (side === "channel") setAround(null);
    else setThreadAround(null);
    setTarget(null);
    props.onLinkLeft?.();
  };

  // ── Saying something ────────────────────────────────────────────────────────────────────────
  const writes = props.member && !props.archived;
  const flowDraft = `channel-${channelId}-${chat ? clientPart(chat.key ?? chat.rootId ?? "") : ""}`;
  /** Where the next thing goes. The first thing in a new chat is what the chat is named after. */
  const placeHere = (threadRootId: string | null) => {
    const clientId = newClientId();
    const starts = chat !== undefined && !chat.rootId;
    if (starts && !chat.key) chat.onStart(clientId);
    return {
      clientId,
      userId: myId,
      workspaceId,
      channelId,
      threadRootId: chat ? chat.rootId : threadRootId,
      chat: starts ? (chat.key ?? clientId) : null,
    };
  };
  const say = (text: string, threadRootId: string | null = null) => {
    setError(null);
    outbox.say({ ...placeHere(threadRootId), text, file: null });
    // It is said at the end, so that is where the reader is taken.
    if (chat || threadRootId) {
      if (threadAround) toLatest("thread");
    } else if (around) toLatest("channel");
  };
  const attach = useMutation({
    mutationFn: async (input: { file: File; place: ReturnType<typeof placeHere> }) => {
      // Multipart, so this one goes out as a plain fetch rather than through the typed client.
      const form = new FormData();
      form.set("file", input.file);
      const res = await fetch(`/api/workspaces/${workspaceId}/files`, {
        method: "POST",
        body: form,
        credentials: "include",
      });
      if (!res.ok) {
        throw new RequestFailed(res.status, (await res.json().catch(() => undefined)) as never);
      }
      return (await res.json()) as NonNullable<Unsent["file"]>;
    },
    onSuccess: (file, { place }) => {
      setError(null);
      // Uploaded: from here on it is a message like any other, and is kept until it arrives.
      outbox.say({ ...place, text: "", file });
    },
    onError: failed,
  });
  /** The buttons of a message that was not sent go when one is pressed: its flow has the focus then. */
  const backToFlowOf = (one: Unsent) =>
    setTimeout(() =>
      focusBack({
        closing: null,
        opener: null,
        within: one.threadRootId && !chat ? threadBox.current : container.current,
        messageId: "",
      }),
    );
  const unsentActions: UnsentActions = {
    name: me.data?.name ?? "",
    onAgain: (one) => {
      outbox.tryAgain(one.clientId);
      backToFlowOf(one);
    },
    // Back into the box it was written in, and only where there is one.
    onEdit: writes
      ? (one) => {
          outbox.discard(one.clientId);
          putBack(one.threadRootId && !chat ? `thread-${one.threadRootId}` : flowDraft, one.text, {
            focus: true,
          });
        }
      : undefined,
    onDiscard: setDiscarding,
  };

  // ── Changing what was said ──────────────────────────────────────────────────────────────────
  const closeEdit = (id: string) => {
    focusBack({
      closing: editBox.current,
      opener: opener.current,
      within: container.current,
      messageId: id,
    });
    setEditing((open) => (open?.id === id ? null : open));
  };
  const patch = useMutation({
    mutationFn: async (input: {
      id: string;
      body: { text?: string; pinned?: boolean; bookmarked?: boolean };
    }) =>
      unwrap(
        await api.PATCH("/api/workspaces/{ws}/messages/{message}", {
          params: { path: { ws: workspaceId, message: input.id } },
          body: input.body,
        }),
      ),
    onSuccess: (row, input) => {
      changed(row);
      // A pin or a bookmark is no end to an edit, and saving one message none to another's.
      if (input.body.text !== undefined) closeEdit(input.id);
    },
    onError: failed,
  });

  const remove = useMutation({
    mutationFn: async (row: MessageRow) => {
      const result = await api.DELETE("/api/workspaces/{ws}/messages/{message}", {
        params: { path: { ws: workspaceId, message: row.id } },
      });
      if (result.error) throw new RequestFailed(result.response.status, result.error);
      return row;
    },
    onSuccess: (row) => {
      setError(null);
      removed.current = row.id;
      changesRef.current?.touch(row.id);
    },
    onError: failed,
  });
  /** The button that took a message down goes with it: the keyboard stays on what is left there. */
  const removed = useRef<string | null>(null);
  useEffect(() => {
    const id = removed.current;
    const isGone = (row: MessageRow) => row.id === id && row.deleted_at !== null;
    if (!id || ![...(window?.rows ?? NONE), ...shownIn(thread)].some(isGone)) return;
    removed.current = null;
    focusBack({ closing: null, opener: null, within: container.current, messageId: id });
  }, [window, thread]);

  const reaction = useMutation({
    mutationFn: async (input: { id: string; emoji: string; on: boolean }) => {
      if (input.on) {
        return unwrap(
          await api.POST("/api/workspaces/{ws}/messages/{message}/reactions", {
            params: { path: { ws: workspaceId, message: input.id } },
            body: { emoji: input.emoji },
          }),
        );
      }
      return unwrap(
        await api.DELETE("/api/workspaces/{ws}/messages/{message}/reactions/{emoji}", {
          params: { path: { ws: workspaceId, message: input.id, emoji: input.emoji } },
        }),
      );
    },
    onSuccess: changed,
    onError: failed,
  });

  // Answering an interactive block (task 2.5): the api writes the answer into the block and tells
  // whoever owns it, and answers with the message, its own outcome in it.
  const [acting, setActing] = useState<string | null>(null);
  const interact = useMutation({
    mutationFn: async (input: { id: string; act: BlockAct }) => {
      setActing(input.act.blockId);
      return unwrap(
        await api.POST("/api/workspaces/{ws}/messages/{message}/interactions", {
          params: { path: { ws: workspaceId, message: input.id } },
          body: { block_id: input.act.blockId, values: input.act.values },
        }),
      );
    },
    onSuccess: (row) => {
      setActing(null);
      changed(row);
    },
    onError: (err: unknown) => {
      setActing(null);
      failed(err);
    },
  });

  // Which bots have answered in this thread, how far it went, and what it cost (task 2.7).
  const chain = useQuery({
    queryKey: ["workspace", workspaceId, "chain", openThread],
    enabled: Boolean(openThread),
    queryFn: async () =>
      unwrap(
        await api.GET("/api/workspaces/{ws}/messages/{message}/chain", {
          params: { path: { ws: workspaceId, message: openThread ?? "" } },
        }),
      ),
  });

  // ── Reading ─────────────────────────────────────────────────────────────────────────────────
  const markRead = useMutation({
    mutationFn: async (messageId: string) => {
      const result = await api.POST("/api/workspaces/{ws}/channels/{channel}/read", {
        params: { path: { ws: workspaceId, channel: channelId } },
        body: { message_id: messageId },
      });
      if (result.error) throw new RequestFailed(result.response.status, result.error);
      return messageId;
    },
    onSuccess: () =>
      queryClient.invalidateQueries({
        queryKey: ["workspace", workspaceId, "channels"],
        exact: true,
      }),
    // Not said, so it is said again when there is something to say it for.
    onError: () => {
      marked.current = "";
    },
  });

  // A chat shows itself — its opening message and everything since; a room shows its flow.
  const shown = chat ? thread : window;

  // What has been on screen, in a page somebody can be looking at, is read (ADR-0092 point 9).
  const visible = usePageVisible();
  const [atEnd, setAtEnd] = useState(false);
  const lastId = shown && !shown.newer ? (shown.rows.at(-1)?.id ?? shown.root?.id ?? "") : "";
  const marked = useRef("");
  useEffect(() => {
    if (!visible || !atEnd || looking || !props.member) return;
    if (!lastId || marked.current === lastId) return;
    marked.current = lastId;
    markRead.mutate(lastId);
  }, [visible, atEnd, looking, lastId, props.member, markRead.mutate]);

  const remember = () => {
    const active = document.activeElement;
    opener.current = active instanceof HTMLElement ? active : null;
  };
  /** The reply a link led to is behind the reader once another thread is opened, or this one closed. */
  const leaveReply = () => setTarget((led) => (led?.inThread ? null : led));
  const isMine = (row: MessageRow) => row.author_type === "user" && row.author_id === myId;
  const actions: RowActions = {
    onReply: (row) => {
      remember();
      leaveReply();
      setThreadAround(null);
      setThreadRoot(row.thread_root_id ?? row.id);
    },
    onReact: (row, emoji, on) => reaction.mutate({ id: row.id, emoji, on }),
    onEdit: (row) => {
      remember();
      setEditing(row);
    },
    onDelete: (row) => {
      remember();
      setDeleting(row);
    },
    onPin: (row) => patch.mutate({ id: row.id, body: { pinned: !row.pinned } }),
    onBookmark: (row) => patch.mutate({ id: row.id, body: { bookmarked: !row.bookmarked } }),
    onHistory: (row) => {
      remember();
      setHistoryOf((current) => (current === row.id ? null : row.id));
    },
    // A reader watches the block; only somebody who may write here may answer it.
    ...(writes
      ? { onAct: (row: MessageRow, act: BlockAct) => interact.mutate({ id: row.id, act }) }
      : {}),
    acting,
    viewerId: myId,
    writes,
    notAnswered,
    canEdit: (row) => !props.archived && isMine(row) && editable(row),
    // An archived channel is changed only by whoever answers for it (the api says the same).
    canDelete: (row) => props.canModerate || (!props.archived && isMine(row)),
  };
  const closeHistory = () => {
    focusBack({
      closing: historyBox.current,
      opener: opener.current,
      within: container.current,
      messageId: historyOf ?? "",
    });
    setHistoryOf(null);
  };
  useEffect(() => {
    if (historyOf) historyBox.current?.focus();
  }, [historyOf]);
  const closeThread = () => {
    leaveReply();
    focusBack({
      closing: threadBox.current,
      opener: opener.current,
      within: container.current,
      messageId: threadRoot ?? "",
    });
    setThreadRoot(null);
    setThreadAround(null);
    if (linkedThread || threadAround) props.onLinkLeft?.();
  };
  // A link leads to a message and a person to a box to write in. On a phone that box brings the
  // keyboard with it, over the thread somebody opened to read.
  const hovers = globalThis.window?.matchMedia?.("(hover: hover)").matches ?? true;
  // biome-ignore lint/correctness/useExhaustiveDependencies: when a thread opens
  useEffect(() => {
    if (threadRoot && !chat && !target?.inThread && !(hovers && writes)) threadBox.current?.focus();
  }, [threadRoot]);

  /**
   * One ask for the identifiers on screen, rather than one per message: a page of chat is a page
   * of reads, and the api answers only with what this reader could have opened anyway.
   */
  const identifiers = useMemo(
    () => identifiersOf([...(window?.rows ?? NONE), ...shownIn(thread)]),
    [window, thread],
  );

  const unfurls = useQuery({
    queryKey: ["workspace", workspaceId, "unfurl", identifiers.join(" ")],
    enabled: identifiers.length > 0,
    // The cards there were stay up while the next ones are on their way, or the flow would jump.
    placeholderData: (before) => before,
    queryFn: async () =>
      unwrap(
        await api.POST("/api/workspaces/{ws}/unfurl", {
          params: { path: { ws: workspaceId } },
          body: { identifiers },
        }),
      ),
  });

  const cards = useMemo(
    () => new Map((unfurls.data?.cards ?? []).map((card) => [card.identifier, card])),
    [unfurls.data],
  );
  const { projectId, workspaceSlug } = props;
  const home = useMemo<CodeHome>(
    () => (projectId ? { projectId, workspaceSlug } : null),
    [projectId, workspaceSlug],
  );

  const again = (query: { isError: boolean; refetch: () => Promise<unknown> }) =>
    query.isError ? () => void query.refetch() : undefined;

  /** Who and what the composer offers: the people in this workspace, and the channels you are in. */
  const suggest = useMemo(
    () =>
      (query: MentionQuery): Suggestion[] => {
        if (query.trigger === "@") {
          const inside = new Set(inChannel.map((row) => row.member_id));
          // A handle comes from an email, so it is often not what somebody is called: the list
          // matches either, which is what a person typing a name expects.
          return people
            .filter(
              (person) =>
                query.text === "" ||
                person.handle.startsWith(query.text) ||
                person.name.toLowerCase().includes(query.text),
            )
            .map((person) => ({
              id: person.user_id,
              label: person.name,
              hint: `@${person.handle}${inside.has(person.user_id) ? "" : ` · ${t("chat.notHere")}`}`,
              insert: `<@${person.handle}>`,
            }));
        }
        return channels
          .filter((row) => row.name && (query.text === "" || row.name.startsWith(query.text)))
          .map((row) => ({
            id: row.id,
            label: `#${row.name ?? ""}`,
            hint: row.topic ?? "",
            insert: `<#${row.name ?? ""}>`,
          }));
      },
    [people, channels, inChannel],
  );

  // Which bots have been in this thread, how far it went and what it cost (task 2.7). A room shows
  // it inside the thread panel; a chat with a bot is the thread, so it goes above the flow.
  const chainHeader =
    chain.data && chain.data.hops.length > 0 ? (
      <ChainHeader
        hops={chain.data.hops.map(
          (hop): ChainHop => ({
            hop: hop.hop,
            fromName: hop.from_name,
            toName: hop.to_name,
            mode: hop.mode,
          }),
        )}
        costUsd={chain.data.cost_usd}
        stopped={chain.data.stopped}
        breaker={chain.data.breaker}
      />
    ) : null;

  return (
    <div ref={container} className="flex min-h-0 flex-1 flex-col">
      {chat && chainHeader ? <div className="px-2 pt-2">{chainHeader}</div> : null}
      <Flow
        // Another chat, or another part of the channel, is another place to be scrolled to.
        key={chat ? flowDraft + (threadAround ?? "") : (around ?? "end")}
        window={arriving ? undefined : chat && !chat.rootId ? NOTHING_YET : shown}
        onReadAgain={again(chat ? readingThread : reading)}
        unsent={unsent}
        actions={actions}
        unsentActions={unsentActions}
        cards={cards}
        home={home}
        inThread={Boolean(chat)}
        target={target && (chat || !target.inThread) ? target.id : null}
        onEnd={setAtEnd}
        onLatest={() => toLatest(chat ? "thread" : "channel")}
        onWiden={(side) =>
          chat
            ? widenThread(
                queryClient,
                { workspaceId, channelId, rootId: chat.rootId ?? "", around: threadAround },
                side,
              )
            : widenChannel(queryClient, { workspaceId, channelId, around }, side)
        }
        label={
          chat
            ? t("chat.flowWith", { name: props.channelName })
            : t("chat.flowOf", { name: props.channelName })
        }
      />

      {historyOf ? (
        <section
          ref={historyBox}
          tabIndex={-1}
          aria-label={t("chat.historyHeading")}
          className="border-t border-border p-2 text-sm"
          onKeyDown={(event) => {
            if (event.key === "Escape") closeHistory();
          }}
        >
          <h3 className="font-semibold">{t("chat.historyHeading")}</h3>
          <ul aria-label={t("chat.historyHeading")} className="flex flex-col gap-1 pt-1">
            {(history.data ?? []).map((edit) => (
              <li key={edit.id} className="rounded border border-border p-1" data-testid="edit">
                <Blocks blocks={edit.blocks} home={home} />
              </li>
            ))}
          </ul>
          <Button size="sm" variant="ghost" onClick={closeHistory}>
            {t("chat.historyClose")}
          </Button>
        </section>
      ) : null}

      {editing ? (
        <div ref={editBox}>
          <EditMessage
            message={editing}
            onSave={(text) => patch.mutate({ id: editing.id, body: { text } })}
            onCancel={() => closeEdit(editing.id)}
          />
        </div>
      ) : null}

      {props.archived ? (
        <p className="border-t border-border p-3 text-sm text-fg-muted">{t("chat.archivedHint")}</p>
      ) : null}
      {writes ? (
        <div className="border-t border-border p-2">
          <label className="mb-1 flex items-center gap-2 text-sm text-fg-muted">
            {t("chat.attach")}
            <input
              type="file"
              data-testid="attach"
              aria-label={t("chat.attach")}
              className="min-w-0 flex-1 text-sm"
              onChange={(event) => {
                const file = event.target.files?.[0];
                event.target.value = "";
                if (file) attach.mutate({ file, place: placeHere(null) });
              }}
            />
          </label>
          <Composer
            draftKey={flowDraft}
            label={
              chat
                ? t("chat.composerTo", { name: props.channelName })
                : t("chat.composer", { name: props.channelName })
            }
            placeholder={
              chat
                ? t("chat.composerToPlaceholder", { name: props.channelName })
                : t("chat.composerPlaceholder", { name: props.channelName })
            }
            suggest={suggest}
            onSend={(text) => say(text)}
          />
        </div>
      ) : null}

      {threadRoot && !chat ? (
        <section
          key={threadRoot}
          ref={threadBox}
          tabIndex={-1}
          aria-label={t("chat.threadHeading")}
          data-testid="thread"
          className="flex max-h-[50vh] min-h-0 flex-col border-t border-border"
          onKeyDown={(event) => {
            // Whatever is open inside it takes the key first: the mention list, the picker.
            if (event.key === "Escape" && !event.defaultPrevented) closeThread();
          }}
        >
          <header className="flex items-center gap-2 border-b border-border p-2">
            <h3 className="text-sm font-semibold">{t("chat.threadHeading")}</h3>
            <Button size="sm" variant="ghost" className="ml-auto" onClick={closeThread}>
              {t("chat.threadClose")}
            </Button>
          </header>
          {chainHeader ? <div className="p-1">{chainHeader}</div> : null}
          <Flow
            key={threadAround ?? "end"}
            window={thread}
            onReadAgain={again(readingThread)}
            unsent={unsentReplies}
            actions={actions}
            unsentActions={unsentActions}
            cards={cards}
            home={home}
            inThread
            target={target?.inThread ? target.id : null}
            onLatest={() => toLatest("thread")}
            onWiden={(side) =>
              widenThread(
                queryClient,
                { workspaceId, channelId, rootId: threadRoot, around: threadAround },
                side,
              )
            }
            label={t("chat.threadFlow")}
          />
          {writes ? (
            <div className="border-t border-border p-2">
              <Composer
                draftKey={`thread-${threadRoot}`}
                label={t("chat.threadComposer")}
                placeholder={t("chat.threadComposerPlaceholder")}
                suggest={suggest}
                onSend={(text) => say(text, threadRoot)}
                focusOnMount={hovers && !target?.inThread}
              />
            </div>
          ) : null}
        </section>
      ) : null}

      <Confirm
        open={deleting !== null}
        title={t("chat.deleteTitle")}
        words={t("chat.deleteWords")}
        action={t("chat.delete")}
        onConfirm={() => {
          if (deleting) remove.mutate(deleting);
          setDeleting(null);
        }}
        onClose={() => setDeleting(null)}
      />
      <Confirm
        open={discarding !== null}
        title={t("chat.discardTitle")}
        words={t("chat.discardWords")}
        action={t("chat.discard")}
        onConfirm={() => {
          if (discarding) {
            outbox.discard(discarding.clientId);
            backToFlowOf(discarding);
          }
          setDiscarding(null);
        }}
        onClose={() => setDiscarding(null)}
      />

      {error ? (
        <p role="alert" className="p-2 text-sm text-danger">
          {error}
        </p>
      ) : null}
    </div>
  );
}

/**
 * Where a deploy got to (spec §5.5 "preview-URL cards"; task 2.15). The api rewrites this block as
 * the build moves, so the card is the deploy's record rather than the first thing anybody heard
 * about it — which is why the URL can appear in a message that was posted before there was one.
 */
type DeployState = "queued" | "building" | "ready" | "error" | "canceled";
const DEPLOY_TONE: Record<DeployState, "accent" | "neutral" | "danger" | "success"> = {
  queued: "neutral",
  building: "accent",
  ready: "success",
  error: "danger",
  canceled: "neutral",
};

/** What a provider said happened (spec §3.5; task 3.4). */
function WebhookCard(props: { block: Record<string, unknown> }) {
  const provider = String(props.block.provider ?? "");
  const event = String(props.block.event ?? "");
  const title = String(props.block.title ?? "");
  const text = typeof props.block.text === "string" ? props.block.text : "";
  const url = typeof props.block.url === "string" ? props.block.url : "";
  const fields = Array.isArray(props.block.fields)
    ? (props.block.fields as { label?: unknown; value?: unknown }[])
    : [];
  return (
    <div
      data-testid="webhook-card"
      className="my-1 flex flex-col gap-1 rounded border border-border bg-raised p-2"
    >
      <div className="flex flex-wrap items-center gap-2">
        <Badge>{provider}</Badge>
        <span className="text-sm text-fg-muted">{event}</span>
        <span className="font-medium">{title}</span>
      </div>
      {text ? <p className="whitespace-pre-wrap break-words text-sm">{text}</p> : null}
      {fields.length > 0 ? (
        <dl className="flex flex-wrap gap-x-4 gap-y-1 text-sm">
          {fields.map((field) => (
            <div key={String(field.label)} className="flex gap-1">
              <dt className="text-fg-subtle">{String(field.label ?? "")}</dt>
              <dd className="font-mono">{String(field.value ?? "")}</dd>
            </div>
          ))}
        </dl>
      ) : null}
      {url ? (
        <a
          className="break-all text-sm text-accent underline"
          href={url}
          target="_blank"
          rel="noreferrer"
        >
          {url}
        </a>
      ) : null}
    </div>
  );
}

/**
 * What an agent bot is doing, and what it did (spec §5.3 "posts a session_card in the thread …
 * finishes with a diff_card, Open in IDE, and a PR link"; task 3.7).
 *
 * Both cards are the same shape — a line about the work and the ways out of the chat into it —
 * so a thread reads as one story rather than two kinds of box.
 */
function WorkCard(props: { kind: "session_card" | "diff_card"; block: Record<string, unknown> }) {
  const said = String(props.block.summary ?? props.block.text ?? "");
  // "Open" goes into this Perch, so a link that would leave it is not drawn (ADR-0174).
  const url = internalHref(props.block.url) ?? "";
  const prUrl = typeof props.block.prUrl === "string" ? props.block.prUrl : "";
  const prNumber = typeof props.block.prNumber === "number" ? props.block.prNumber : 0;
  // With a summary, `text` is the aside under it — why it stopped where it did.
  const note = props.block.summary ? String(props.block.text ?? "") : "";
  return (
    <div
      data-testid={props.kind === "diff_card" ? "diff-card" : "session-card"}
      className="my-1 flex flex-wrap items-center gap-2 rounded border border-border bg-raised p-2"
    >
      <span className="font-medium">
        {props.kind === "diff_card" ? t("chat.diff") : t("chat.session")}
      </span>
      {said ? <span className="text-sm text-fg-muted">{said}</span> : null}
      {note ? <span className="w-full text-sm text-fg-subtle">{note}</span> : null}
      {url ? (
        <a className="ml-auto text-sm text-accent underline" href={url}>
          {t("chat.sessionOpen")}
        </a>
      ) : null}
      {prUrl ? (
        <a className="text-sm text-accent underline" href={prUrl} target="_blank" rel="noreferrer">
          {t("chat.diffPr", { number: prNumber })}
        </a>
      ) : null}
    </div>
  );
}

/**
 * What an orchestrator split a job into (spec §5.4 fan-out; task 3.10). One row per specialist,
 * rewritten in place as their answers land — so the thread shows the shape of the work, and a
 * person can see who is still out.
 */
/** The merge queue, one entry, rewritten in place as it moves (spec §5.7; task 3.15). */
function QueueCard(props: { block: Record<string, unknown> }) {
  const state = String(props.block.state ?? "waiting");
  const branch = String(props.block.branch ?? "");
  const detail = String(props.block.detail ?? "");
  const tone =
    state === "landed"
      ? "success"
      : state === "failed"
        ? "danger"
        : state === "landing"
          ? "warning"
          : "neutral";
  return (
    <div
      data-testid="queue-card"
      className="my-1 flex flex-col gap-1 rounded border border-border bg-raised p-2"
    >
      <span className="flex flex-wrap items-center gap-2">
        <span className="font-medium">{t("chat.queue")}</span>
        <Badge tone={tone}>{t(`chat.queue.${state}` as "chat.queue.waiting")}</Badge>
        <span className="font-mono text-sm">{branch}</span>
        <span className="text-sm text-fg-muted">
          {t("chat.queueOnto", { base: String(props.block.base ?? "") })}
        </span>
        {props.block.identifier ? (
          <span className="font-mono text-sm text-fg-muted">{String(props.block.identifier)}</span>
        ) : null}
      </span>
      {props.block.checks ? (
        <span className="text-sm text-fg-muted">
          {t("chat.queueChecks", { command: String(props.block.checks) })}
        </span>
      ) : null}
      {props.block.asked === true ? (
        <span className="text-sm text-fg-muted">{t("chat.queueAsked")}</span>
      ) : null}
      {detail ? (
        <pre className="max-h-40 overflow-auto whitespace-pre-wrap break-words text-sm text-fg-subtle">
          {detail}
        </pre>
      ) : null}
    </div>
  );
}

/**
 * A race, as the comparison a person is being asked to make (spec §5.7; task 3.16): a row per
 * engine with what it changed, what it cost, and what the checks made of it, and a Pick on each
 * while the race is still open. The winner's diff is applied and the rest are discarded, so the
 * row is the whole decision — which is why the numbers are next to each other rather than in
 * four separate cards.
 */
/**
 * A session that ran while nobody was looking (spec §5.7; task 3.17). Rewritten in place as it
 * goes, so what is here in the morning is the run rather than a stack of notifications: what it
 * was asked, how far it got, and — once it is over — what the whole night came to.
 */
/**
 * Preflight, as the checklist §5.6 asks for (task 3.21): a row per thing that was checked, ticked
 * or not, and for the ones that were not, why. A route that was looked at shows the picture that
 * was taken of it, because a visual smoke whose evidence you cannot see is a claim.
 */
function PreflightCard(props: { block: Record<string, unknown> }) {
  const state = String(props.block.state ?? "failed");
  const rows = Array.isArray(props.block.rows)
    ? (props.block.rows as Record<string, unknown>[])
    : [];
  return (
    <div
      data-testid="preflight-card"
      className="my-1 flex flex-col gap-1 rounded border border-border bg-raised p-2"
    >
      <span className="flex flex-wrap items-center gap-2">
        <span className="font-medium">{t("chat.preflight")}</span>
        <Badge tone={state === "passed" ? "success" : "danger"}>
          {t(`chat.preflight.${state}` as "chat.preflight.passed")}
        </Badge>
        {state === "failed" ? (
          <span className="text-sm text-fg-muted">
            {t(
              `chat.preflightVerdict.${String(props.block.verdict ?? "warn")}` as "chat.preflightVerdict.warn",
            )}
          </span>
        ) : null}
      </span>
      <ul aria-label={t("chat.preflight")} className="flex flex-col gap-1">
        {rows.map((row, index) => (
          <li
            // biome-ignore lint/suspicious/noArrayIndexKey: a checklist's rows have no id of their own
            key={index}
            data-testid="preflight-row"
            className="flex flex-col gap-0.5 text-sm"
          >
            <span className="flex items-center gap-2">
              <span aria-hidden="true">{row.ok === true ? "\u2713" : "\u2717"}</span>
              <span className={row.ok === true ? "" : "text-danger"}>{String(row.name ?? "")}</span>
            </span>
            {row.detail ? (
              <pre className="max-h-24 overflow-auto whitespace-pre-wrap break-words text-xs text-fg-subtle">
                {String(row.detail)}
              </pre>
            ) : null}
            {row.fileId ? (
              <img
                src={`/api/files/${String(row.fileId)}/preview`}
                alt={String(row.name ?? "")}
                className="max-h-40 rounded border border-border object-contain"
              />
            ) : null}
          </li>
        ))}
      </ul>
    </div>
  );
}

function BackgroundCard(props: { block: Record<string, unknown> }) {
  const state = String(props.block.state ?? "running");
  const url = internalHref(props.block.url) ?? "";
  const said = String(props.block.text ?? "");
  const detail = String(props.block.detail ?? "");
  const waitingOn = String(props.block.waitingOn ?? "");
  const number = (value: unknown): number | null =>
    typeof value === "number" && Number.isFinite(value) ? value : null;
  const turns = number(props.block.turns);
  const tools = number(props.block.tools);
  const files = number(props.block.filesChanged);
  const cost = number(props.block.costUsd);
  const elapsed = number(props.block.elapsedMs);
  const tone =
    state === "done"
      ? "success"
      : state === "failed"
        ? "danger"
        : state === "needs_you"
          ? "warning"
          : "neutral";
  return (
    <div
      data-testid="background-card"
      className="my-1 flex flex-col gap-1 rounded border border-border bg-raised p-2"
    >
      <span className="flex flex-wrap items-center gap-2">
        <span className="font-medium">{t("chat.background")}</span>
        <Badge tone={tone}>{t(`chat.background.${state}` as "chat.background.running")}</Badge>
        {waitingOn ? (
          <span className="text-sm text-fg-muted">
            {t("chat.backgroundWaiting", { tool: waitingOn })}
          </span>
        ) : null}
      </span>
      <span className="text-sm">{String(props.block.prompt ?? "")}</span>
      {said ? <span className="text-sm text-fg-muted">{said}</span> : null}
      <span className="flex flex-wrap items-center gap-2 text-sm text-fg-muted">
        {turns !== null ? <span>{t("chat.backgroundTurns", { turns: String(turns) })}</span> : null}
        {tools !== null ? <span>{t("chat.backgroundTools", { tools: String(tools) })}</span> : null}
        {files !== null && files > 0 ? (
          <span className="font-mono">
            {t("chat.backgroundFiles", {
              files: String(files),
              additions: String(number(props.block.additions) ?? 0),
              deletions: String(number(props.block.deletions) ?? 0),
            })}
          </span>
        ) : null}
        {cost !== null ? <span>{t("chat.backgroundCost", { cost: cost.toFixed(2) })}</span> : null}
        {elapsed !== null ? (
          <span>
            {t("chat.backgroundElapsed", {
              minutes: String(Math.max(1, Math.round(elapsed / 60000))),
            })}
          </span>
        ) : null}
      </span>
      {detail ? (
        <pre className="max-h-40 overflow-auto whitespace-pre-wrap break-words text-sm text-fg-subtle">
          {detail}
        </pre>
      ) : null}
      {url ? (
        <a href={url} className="text-sm text-accent hover:underline">
          {t("chat.backgroundOpen")}
        </a>
      ) : null}
    </div>
  );
}

/**
 * A race card draws the race the api has, not the one the card describes: the rows come from
 * `GET /api/races/{id}` once it answers, and Pick is offered only then, only on a card the system
 * posted (ADR-0174). The card's own rows are shown while the race loads, to read.
 */
function RaceCard(props: {
  block: Record<string, unknown>;
  authorType?: MessageRow["author_type"] | undefined;
}) {
  const client = useQueryClient();
  const raceId = String(props.block.raceId ?? "");
  // The card is rewritten in place as the race moves; its own state is part of the key so the
  // race is read again whenever the card changes.
  const stamp = JSON.stringify([props.block.state, props.block.entrants]);
  const race = useQuery({
    queryKey: ["race", raceId, stamp],
    enabled: raceId !== "",
    retry: false,
    queryFn: async () =>
      unwrap(await api.GET("/api/races/{id}", { params: { path: { id: raceId } } })),
  });
  const view = raceView(props.block, race.data);
  const state = view.state;
  const [failed, setFailed] = useState("");
  const pick = useMutation({
    mutationFn: async (entrant: string) => {
      unwrap(
        await api.POST("/api/races/{id}/pick/{entrant}", {
          params: { path: { id: raceId, entrant } },
        }),
      );
    },
    onSuccess: () => {
      setFailed("");
      void client.invalidateQueries();
    },
    onError: (error: unknown) => setFailed(message(error)),
  });
  const cancel = useMutation({
    mutationFn: async () => {
      unwrap(await api.POST("/api/races/{id}/cancel", { params: { path: { id: raceId } } }));
    },
    onSuccess: () => {
      setFailed("");
      void client.invalidateQueries();
    },
    onError: (error: unknown) => setFailed(message(error)),
  });
  const busy = pick.isPending || cancel.isPending;
  const tone = (one: string) =>
    one === "won"
      ? "success"
      : one === "failed"
        ? "danger"
        : one === "discarded"
          ? "neutral"
          : "warning";

  return (
    <div
      data-testid="race-card"
      className="my-1 flex flex-col gap-1 rounded border border-border bg-raised p-2"
    >
      <span className="flex flex-wrap items-center gap-2">
        <span className="font-medium">{t("chat.race")}</span>
        <Badge
          tone={state === "decided" ? "success" : state === "cancelled" ? "neutral" : "warning"}
        >
          {t(`chat.race.${state}` as "chat.race.running")}
        </Badge>
        {props.block.identifier ? (
          <span className="font-mono text-sm text-fg-muted">{String(props.block.identifier)}</span>
        ) : null}
        {view.decidedBy ? (
          <span className="text-sm text-fg-muted">
            {t(`chat.raceBy.${view.decidedBy}` as "chat.raceBy.checks")}
          </span>
        ) : null}
        {isOpen(view, props.authorType) ? (
          <Button
            size="sm"
            variant="ghost"
            className="ml-auto"
            aria-label={t("chat.raceCancelThis")}
            disabled={busy}
            onClick={() => cancel.mutate()}
          >
            {t("chat.raceCancel")}
          </Button>
        ) : null}
      </span>
      <ul aria-label={t("chat.raceEntrants")} className="flex flex-col gap-1">
        {view.entrants.map((one) => {
          const entrantState = one.state;
          const { checks, costUsd: cost, additions, deletions } = one;
          return (
            <li
              key={one.id}
              data-testid="race-entrant"
              className="flex flex-wrap items-center gap-2 text-sm"
            >
              <span className="font-medium">{one.engine}</span>
              <Badge tone={tone(entrantState)}>
                {t(`chat.raceEntrant.${entrantState}` as "chat.raceEntrant.running")}
              </Badge>
              {additions !== null || deletions !== null ? (
                <span className="font-mono text-fg-muted">
                  {t("chat.raceDiff", {
                    additions: String(additions ?? 0),
                    deletions: String(deletions ?? 0),
                  })}
                </span>
              ) : null}
              {cost !== null ? (
                <span className="text-fg-muted">
                  {t("chat.raceCost", { cost: cost.toFixed(2) })}
                </span>
              ) : null}
              {checks !== null ? (
                <span className={checks === 0 ? "text-success" : "text-danger"}>
                  {checks === 0 ? t("chat.raceChecksPass") : t("chat.raceChecksFail")}
                </span>
              ) : null}
              {canPick(view, props.authorType, one) ? (
                <Button
                  size="sm"
                  variant="ghost"
                  aria-label={t("chat.racePickOne", { engine: one.engine })}
                  disabled={busy}
                  onClick={() => pick.mutate(one.id)}
                >
                  {t("chat.racePick")}
                </Button>
              ) : null}
              {one.detail ? (
                <span className="w-full break-words text-fg-muted">{one.detail}</span>
              ) : null}
            </li>
          );
        })}
      </ul>
      {failed ? (
        <span role="alert" className="text-sm text-danger">
          {failed}
        </span>
      ) : null}
    </div>
  );
}

function PlanCard(props: { block: Record<string, unknown> }) {
  const steps = Array.isArray(props.block.steps)
    ? (props.block.steps as Record<string, unknown>[])
    : [];
  const said = String(props.block.text ?? "");
  const tone = (status: string) =>
    status === "done" ? "success" : status === "failed" ? "warning" : "neutral";
  const label = (status: string) =>
    status === "done"
      ? t("chat.planDone")
      : status === "failed"
        ? t("chat.planFailed")
        : t("chat.planWaiting");
  return (
    <div
      data-testid="plan-card"
      className="my-1 flex flex-col gap-1 rounded border border-border bg-raised p-2"
    >
      <span className="flex items-center gap-2">
        <span className="font-medium">{t("chat.plan")}</span>
        {said ? <span className="text-sm text-fg-muted">{said}</span> : null}
      </span>
      <ul aria-label={t("chat.plan")} className="flex flex-col gap-1">
        {steps.map((step, index) => {
          const status = String(step.status ?? "waiting");
          return (
            <li
              // biome-ignore lint/suspicious/noArrayIndexKey: a plan's rows have no id of their own
              key={index}
              data-testid="plan-step"
              className="flex flex-wrap items-center gap-2 text-sm"
            >
              <span className="font-mono text-fg-muted">@{String(step.handle ?? "")}</span>
              <Badge tone={tone(status)}>{label(status)}</Badge>
              <span className="whitespace-normal break-words">{String(step.text ?? "")}</span>
              {step.note ? (
                <span className="w-full text-fg-subtle">{String(step.note)}</span>
              ) : null}
            </li>
          );
        })}
      </ul>
    </div>
  );
}

function DeployCard(props: { block: Record<string, unknown> }) {
  const raw = String(props.block.state ?? "building");
  const state: DeployState = raw in DEPLOY_TONE ? (raw as DeployState) : "building";
  const target = props.block.target === "production" ? "production" : "preview";
  const url = typeof props.block.url === "string" ? props.block.url : "";
  const logs = typeof props.block.inspectorUrl === "string" ? props.block.inspectorUrl : "";
  const name = String(props.block.text ?? props.block.provider ?? "");
  return (
    <div
      data-testid="deploy-card"
      className="my-1 flex flex-wrap items-center gap-2 rounded border border-border bg-raised p-2"
    >
      <span className="font-medium">{t("chat.deploy")}</span>
      <span className="text-sm text-fg-muted">
        {t("chat.deployOf", { name, target: t(`chat.deployTarget.${target}`) })}
      </span>
      <Badge tone={DEPLOY_TONE[state]}>{t(`chat.deployState.${state}`)}</Badge>
      {url ? (
        <a
          className="break-all text-sm text-accent underline"
          href={url}
          target="_blank"
          rel="noreferrer"
        >
          {url}
        </a>
      ) : (
        <span className="text-sm text-fg-subtle">{t("chat.deployWaiting")}</span>
      )}
      {logs ? (
        <a
          className="ml-auto text-sm text-accent underline"
          href={logs}
          target="_blank"
          rel="noreferrer"
        >
          {t("chat.deployLogs")}
        </a>
      ) : null}
    </div>
  );
}

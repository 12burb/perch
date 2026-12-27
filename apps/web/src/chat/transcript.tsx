/**
 * What a channel says (spec §5.2; task 2.2): the messages, virtualized; the toolbar that appears on
 * the one under the pointer or the keyboard; the thread that hangs off a message; and the composer
 * that writes the next one, with the mention list §4 promised.
 *
 * A message is blocks, so this renders blocks — text with its mentions picked out, code, and the
 * files it points at. The interactive ones are the shared BlockRenderer's (task 2.5); the cards a
 * session sends (diff, session, tool) arrive with the bot runtime in 2.6.
 */
import "@perch/ui/i18n/chat";
import { Badge, BotBadge, Button, t } from "@perch/ui";
import { type BlockAct, BlockRenderer, type ChatBlock } from "@perch/ui/blocks";
import { ChainHeader, type ChainHop } from "@perch/ui/chain";
import { Composer, type MentionQuery, type Suggestion } from "@perch/ui/composer";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useVirtualizer } from "@tanstack/react-virtual";
import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { api, RequestFailed, unwrap } from "../lib/api.ts";
import {
  channelMembersQuery,
  channelsQuery,
  type MessageRow,
  membersQuery,
  meQuery,
  messagesQuery,
  threadQuery,
} from "../lib/queries.ts";
import { getSocket } from "../lib/ws.ts";
import { canPick, internalHref, isOpen, raceView } from "./cards.ts";
import { inChat } from "./chats.ts";
import { EditMessage, editable } from "./edit-message.tsx";

function message(error: unknown): string {
  return error instanceof RequestFailed ? error.message : t("common.error");
}

/** `<@handle>` and `<#name>` split out of a line so they can be drawn as what they are. */
export function splitMentions(
  text: string,
): { kind: "text" | "user" | "channel"; value: string }[] {
  const out: { kind: "text" | "user" | "channel"; value: string }[] = [];
  const pattern = /<([@#])([a-z0-9._-]{1,64})>/gi;
  let at = 0;
  for (const match of text.matchAll(pattern)) {
    const index = match.index ?? 0;
    if (index > at) out.push({ kind: "text", value: text.slice(at, index) });
    out.push({ kind: match[1] === "@" ? "user" : "channel", value: match[2] ?? "" });
    at = index + match[0].length;
  }
  if (at < text.length) out.push({ kind: "text", value: text.slice(at) });
  return out;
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
            <pre
              key={key}
              className="overflow-x-auto rounded border border-border bg-raised p-2 font-mono text-sm"
            >
              <code>{String(block.code ?? "")}</code>
            </pre>
          );
        }
        const text = String(block.text ?? "");
        return (
          <p key={key} className="whitespace-pre-wrap break-words text-md">
            {splitMentions(text).map((part, i) =>
              part.kind === "text" ? (
                // biome-ignore lint/suspicious/noArrayIndexKey: the pieces of one line have no id
                <span key={i}>{part.value}</span>
              ) : (
                <span
                  // biome-ignore lint/suspicious/noArrayIndexKey: the pieces of one line have no id
                  key={i}
                  data-testid="mention"
                  className="rounded bg-accent-soft px-1 font-medium text-accent"
                >
                  {part.kind === "user" ? "@" : "#"}
                  {part.value}
                </span>
              ),
            )}
          </p>
        );
      })}
    </>
  );
}

function when(iso: string): string {
  const date = new Date(iso);
  return date.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
}

/** The emoji the picker offers first. Everything else arrives with the full picker in Phase 3. */
const QUICK = ["\u{1F44D}", "\u{1F389}", "\u{1F440}", "\u2764\uFE0F", "\u{1F604}", "\u{1F680}"];

/** The pills under a message: one per emoji, each a toggle of your own reaction (task 2.3). */
function Reactions(props: { row: MessageRow; onReact: RowActions["onReact"] }) {
  if (props.row.reactions.length === 0) return null;
  return (
    <div className="mt-1 flex flex-wrap gap-1">
      {props.row.reactions.map((pill) => (
        <button
          key={pill.emoji}
          type="button"
          data-testid="reaction"
          aria-pressed={pill.mine}
          aria-label={t("chat.reactionCount", { emoji: pill.emoji, count: pill.count })}
          onClick={() => props.onReact(props.row, pill.emoji, !pill.mine)}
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
  onReact: (message: MessageRow, emoji: string, on: boolean) => void;
  onEdit: (message: MessageRow) => void;
  onDelete: (message: MessageRow) => void;
  onPin: (message: MessageRow) => void;
  onBookmark: (message: MessageRow) => void;
  onHistory: (message: MessageRow) => void;
  canDelete: (message: MessageRow) => boolean;
  mine: (message: MessageRow) => boolean;
};

function MessageItem(props: {
  row: MessageRow;
  actions: RowActions;
  inThread: boolean;
  cards: Map<string, UnfurlCard>;
}) {
  const { row, actions } = props;
  const [picking, setPicking] = useState(false);
  if (row.deleted_at) {
    return (
      <article className="px-2 py-1 text-sm text-fg-subtle" data-testid="message">
        {t("chat.deleted")}
      </article>
    );
  }
  return (
    <article
      data-testid="message"
      data-message-id={row.id}
      className="group relative rounded px-2 py-1 hover:bg-surface-2 focus-within:bg-surface-2"
    >
      <div className="flex items-baseline gap-2">
        <span className="font-semibold">{row.author_name ?? t("chat.someone")}</span>
        {row.author_type === "bot" ? <BotBadge /> : null}
        <span className="text-sm text-fg-subtle">{when(row.created_at)}</span>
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
      />
      <Unfurls row={row} cards={props.cards} />
      <Reactions row={row} onReact={actions.onReact} />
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

      {/* The hover toolbar (spec §5.2). It is always in the DOM so the keyboard reaches it. */}
      <div
        role="toolbar"
        aria-label={t("chat.actions", { name: row.author_name ?? "" })}
        className="absolute top-0 right-1 flex items-center gap-1 rounded border border-border bg-surface opacity-0 shadow-sm transition-opacity group-hover:opacity-100 group-focus-within:opacity-100"
      >
        {props.inThread ? null : (
          <Button size="sm" variant="ghost" onClick={() => actions.onReply(row)}>
            {t("chat.reply")}
          </Button>
        )}
        <Button
          size="sm"
          variant="ghost"
          aria-expanded={picking}
          onClick={() => setPicking((open) => !open)}
        >
          {t("chat.react")}
        </Button>
        <Button size="sm" variant="ghost" onClick={() => actions.onPin(row)}>
          {row.pinned ? t("chat.unpin") : t("chat.pin")}
        </Button>
        <Button size="sm" variant="ghost" onClick={() => actions.onBookmark(row)}>
          {row.bookmarked ? t("chat.unsave") : t("chat.save")}
        </Button>
        {actions.mine(row) && editable(row) ? (
          <Button size="sm" variant="ghost" onClick={() => actions.onEdit(row)}>
            {t("chat.edit")}
          </Button>
        ) : null}
        {actions.canDelete(row) ? (
          <Button size="sm" variant="ghost" onClick={() => actions.onDelete(row)}>
            {t("chat.delete")}
          </Button>
        ) : null}
      </div>

      {/* The quick picker, opened from the toolbar and closed by choosing or by Escape. */}
      {picking ? (
        <div
          role="toolbar"
          aria-label={t("chat.reactWith")}
          className="absolute top-8 right-1 z-10 flex gap-1 rounded border border-border bg-surface p-1 shadow-sm"
          onKeyDown={(event) => {
            if (event.key === "Escape") setPicking(false);
          }}
        >
          {QUICK.map((emoji) => (
            <button
              key={emoji}
              type="button"
              className="rounded px-1 text-md hover:bg-surface-2"
              aria-label={t("chat.reactWithEmoji", { emoji })}
              onClick={() => {
                setPicking(false);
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

/** The channel's own flow, virtualized, following the end while the reader is at the end. */
function Flow(props: {
  rows: MessageRow[];
  actions: RowActions;
  label: string;
  cards: Map<string, UnfurlCard>;
  /** A chat with a bot is already a thread, so nothing in it offers to start another. */
  inThread?: boolean;
}) {
  const parentRef = useRef<HTMLDivElement>(null);
  const nearBottom = useRef(true);
  const virtualizer = useVirtualizer({
    count: props.rows.length,
    getScrollElement: () => parentRef.current,
    estimateSize: () => 64,
    overscan: 8,
    getItemKey: (index) => props.rows[index]?.id ?? index,
  });

  useEffect(() => {
    const el = parentRef.current;
    if (!el) return;
    const onScroll = () => {
      nearBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
    };
    el.addEventListener("scroll", onScroll, { passive: true });
    return () => el.removeEventListener("scroll", onScroll);
  }, []);

  const total = virtualizer.getTotalSize();
  // biome-ignore lint/correctness/useExhaustiveDependencies: follow the end as rows arrive and measure
  useEffect(() => {
    if (!nearBottom.current || props.rows.length === 0) return;
    virtualizer.scrollToIndex(props.rows.length - 1, { align: "end" });
    nearBottom.current = true;
  }, [props.rows.length, total]);

  return (
    <div
      ref={parentRef}
      role="log"
      aria-live="polite"
      aria-label={props.label}
      data-testid="channel-flow"
      className="min-h-0 flex-1 overflow-auto px-1 py-2"
    >
      {props.rows.length === 0 ? (
        <p className="py-6 text-center text-sm text-fg-subtle">{t("chat.noMessages")}</p>
      ) : (
        <div className="relative w-full" style={{ height: total }}>
          {virtualizer.getVirtualItems().map((item) => {
            const row = props.rows[item.index];
            if (!row) return null;
            return (
              <div
                key={item.key}
                ref={virtualizer.measureElement}
                data-index={item.index}
                className="absolute top-0 left-0 w-full"
                style={{ transform: `translateY(${item.start}px)` }}
              >
                <MessageItem
                  row={row}
                  actions={props.actions}
                  inThread={props.inThread ?? false}
                  cards={props.cards}
                />
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

export function ChannelTranscript(props: {
  workspaceId: string;
  channelId: string;
  channelName: string;
  canModerate: boolean;
  /** Whether the reader is in the channel: a channel you only watch has no composer. */
  member: boolean;
  /**
   * One chat at a time, which is how a room shared with a bot reads (spec §5.2 "DM-a-bot"; task
   * 2.9): the flow is that chat, the composer answers in it, and a chat with no root yet is a new
   * one — the next thing said starts it, and `onStarted` says which message that was.
   */
  chat?: { rootId: string | null; onStarted: (rootId: string) => void } | undefined;
}) {
  const queryClient = useQueryClient();
  const me = useQuery(meQuery);
  const rows = useQuery(messagesQuery(props.workspaceId, props.channelId)).data ?? [];
  const people = useQuery(membersQuery(props.workspaceId)).data ?? [];
  const inChannel = useQuery(channelMembersQuery(props.workspaceId, props.channelId)).data ?? [];
  const channels = useQuery(channelsQuery(props.workspaceId)).data ?? [];
  const [threadRoot, setThreadRoot] = useState<string | null>(null);
  const [editing, setEditing] = useState<MessageRow | null>(null);
  const [historyOf, setHistoryOf] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  // In a chat the open thread is the chat itself; elsewhere it is whatever the panel has open.
  const openThread = props.chat ? props.chat.rootId : threadRoot;
  const replies = useQuery(threadQuery(props.workspaceId, openThread ?? "")).data ?? [];
  const history = useQuery({
    queryKey: ["workspace", props.workspaceId, "messages", historyOf, "edits"],
    queryFn: async () =>
      unwrap(
        await api.GET("/api/workspaces/{ws}/messages/{message}/edits", {
          params: { path: { ws: props.workspaceId, message: historyOf ?? "" } },
        }),
      ).edits,
    enabled: Boolean(historyOf),
  });

  const invalidate = async () => {
    await queryClient.invalidateQueries({
      queryKey: ["workspace", props.workspaceId, "messages", props.channelId],
    });
    if (openThread) {
      await queryClient.invalidateQueries({
        queryKey: ["workspace", props.workspaceId, "thread", openThread],
      });
    }
    await queryClient.invalidateQueries({ queryKey: ["workspace", props.workspaceId, "channels"] });
  };
  // The handler below lives as long as the channel; it reads the latest `invalidate` (which
  // closes over the open thread) through a ref rather than re-subscribing on every render.
  const latestInvalidate = useRef(invalidate);
  latestInvalidate.current = invalidate;

  /**
   * Every message.* and reaction.* on this workspace's topic is a reason to look again, and so is
   * a channel.*: somebody who just joined has to be in the mention list before anybody names them.
   */
  useEffect(() => {
    const socket = getSocket();
    socket.subscribe(`ws:${props.workspaceId}`);
    return socket.onEvent((envelope) => {
      if (envelope.topic !== `ws:${props.workspaceId}`) return;
      if (envelope.type.startsWith("message.") || envelope.type.startsWith("reaction.")) {
        void latestInvalidate.current();
      }
      // A hop, or the breaker: the thread's header says what the bots have been doing (task 2.7).
      if (envelope.type.startsWith("bot.") || envelope.type.startsWith("thread.")) {
        void queryClient.invalidateQueries({
          queryKey: ["workspace", props.workspaceId, "chain"],
        });
      }
      if (envelope.type.startsWith("channel.")) {
        void queryClient.invalidateQueries({
          queryKey: ["workspace", props.workspaceId, "members"],
        });
        void queryClient.invalidateQueries({
          queryKey: ["workspace", props.workspaceId, "channels", props.channelId, "members"],
        });
      }
    });
  }, [props.workspaceId, props.channelId, queryClient]);

  const send = useMutation({
    mutationFn: async (input: { text: string; threadRootId?: string }) =>
      unwrap(
        await api.POST("/api/workspaces/{ws}/channels/{channel}/messages", {
          params: { path: { ws: props.workspaceId, channel: props.channelId } },
          body: {
            text: input.text,
            ...(input.threadRootId ? { thread_root_id: input.threadRootId } : {}),
          },
        }),
      ),
    onSuccess: async (said) => {
      setError(null);
      // The first thing said in a new chat is what the chat hangs off from now on (task 2.9).
      if (props.chat && !said.thread_root_id) props.chat.onStarted(said.id);
      await invalidate();
    },
    onError: (err: unknown) => setError(message(err)),
  });
  /** What the composer waits on: a refusal is on screen by then, and gives the box its text back. */
  const say = async (input: { text: string; threadRootId?: string }) => {
    await send.mutateAsync(input);
  };

  const patch = useMutation({
    mutationFn: async (input: {
      id: string;
      body: { text?: string; pinned?: boolean; bookmarked?: boolean };
    }) =>
      unwrap(
        await api.PATCH("/api/workspaces/{ws}/messages/{message}", {
          params: { path: { ws: props.workspaceId, message: input.id } },
          body: input.body,
        }),
      ),
    onSuccess: async () => {
      setError(null);
      setEditing(null);
      await invalidate();
    },
    onError: (err: unknown) => setError(message(err)),
  });

  const remove = useMutation({
    mutationFn: async (id: string) => {
      const result = await api.DELETE("/api/workspaces/{ws}/messages/{message}", {
        params: { path: { ws: props.workspaceId, message: id } },
      });
      if (result.error) throw new RequestFailed(result.response.status, result.error);
      return id;
    },
    onSuccess: async () => {
      setError(null);
      await invalidate();
    },
    onError: (err: unknown) => setError(message(err)),
  });

  const attach = useMutation({
    mutationFn: async (file: File) => {
      // Multipart, so this one goes out as a plain fetch rather than through the typed client.
      const form = new FormData();
      form.set("file", file);
      const res = await fetch(`/api/workspaces/${props.workspaceId}/files`, {
        method: "POST",
        body: form,
        credentials: "include",
      });
      if (!res.ok) {
        throw new RequestFailed(res.status, (await res.json().catch(() => undefined)) as never);
      }
      const uploaded = (await res.json()) as { id: string };
      return unwrap(
        await api.POST("/api/workspaces/{ws}/channels/{channel}/messages", {
          params: { path: { ws: props.workspaceId, channel: props.channelId } },
          body: { blocks: [{ type: "file", fileId: uploaded.id }], ...inChat(props.chat) },
        }),
      );
    },
    onSuccess: async (said) => {
      setError(null);
      if (props.chat && !said.thread_root_id) props.chat.onStarted(said.id);
      await invalidate();
    },
    onError: (err: unknown) => setError(message(err)),
  });

  const reaction = useMutation({
    mutationFn: async (input: { id: string; emoji: string; on: boolean }) => {
      if (input.on) {
        return unwrap(
          await api.POST("/api/workspaces/{ws}/messages/{message}/reactions", {
            params: { path: { ws: props.workspaceId, message: input.id } },
            body: { emoji: input.emoji },
          }),
        );
      }
      return unwrap(
        await api.DELETE("/api/workspaces/{ws}/messages/{message}/reactions/{emoji}", {
          params: { path: { ws: props.workspaceId, message: input.id, emoji: input.emoji } },
        }),
      );
    },
    onSuccess: async () => {
      setError(null);
      await invalidate();
    },
    onError: (err: unknown) => setError(message(err)),
  });

  // Answering an interactive block (task 2.5): the api writes the answer into the block and tells
  // whoever owns it, so the refetch brings back the message with its own outcome in it.
  const [acting, setActing] = useState<string | null>(null);
  const interact = useMutation({
    mutationFn: async (input: { id: string; act: BlockAct }) => {
      setActing(input.act.blockId);
      return unwrap(
        await api.POST("/api/workspaces/{ws}/messages/{message}/interactions", {
          params: { path: { ws: props.workspaceId, message: input.id } },
          body: { block_id: input.act.blockId, values: input.act.values },
        }),
      );
    },
    onSuccess: async () => {
      setError(null);
      setActing(null);
      await invalidate();
    },
    onError: (err: unknown) => {
      setActing(null);
      setError(message(err));
    },
  });

  // Which bots have answered in this thread, how far it went, and what it cost (task 2.7).
  const chain = useQuery({
    queryKey: ["workspace", props.workspaceId, "chain", openThread],
    enabled: Boolean(openThread),
    queryFn: async () =>
      unwrap(
        await api.GET("/api/workspaces/{ws}/messages/{message}/chain", {
          params: { path: { ws: props.workspaceId, message: openThread ?? "" } },
        }),
      ),
  });

  const markRead = useMutation({
    mutationFn: async (messageId: string) => {
      const result = await api.POST("/api/workspaces/{ws}/channels/{channel}/read", {
        params: { path: { ws: props.workspaceId, channel: props.channelId } },
        body: { message_id: messageId },
      });
      if (result.error) throw new RequestFailed(result.response.status, result.error);
      return messageId;
    },
    onSuccess: async () => {
      await queryClient.invalidateQueries({
        queryKey: ["workspace", props.workspaceId, "channels"],
      });
    },
  });

  // A chat shows itself — its opening message and everything since; a room shows its flow.
  const shown = props.chat ? replies : rows;

  // Reading the channel is what marks it read: the last message you have been shown.
  const lastId = shown.at(-1)?.id ?? "";
  const marked = useRef("");
  useEffect(() => {
    if (!lastId || !props.member || marked.current === lastId) return;
    marked.current = lastId;
    markRead.mutate(lastId);
  }, [lastId, props.member, markRead.mutate]);

  const myId = me.data?.id ?? "";
  const actions: RowActions = {
    onReply: (row) => setThreadRoot(row.thread_root_id ?? row.id),
    onReact: (row, emoji, on) => reaction.mutate({ id: row.id, emoji, on }),
    onEdit: (row) => setEditing(row),
    onDelete: (row) => remove.mutate(row.id),
    onPin: (row) => patch.mutate({ id: row.id, body: { pinned: !row.pinned } }),
    onBookmark: (row) => patch.mutate({ id: row.id, body: { bookmarked: !row.bookmarked } }),
    onHistory: (row) => setHistoryOf((current) => (current === row.id ? null : row.id)),
    // A reader watches the block; only somebody in the channel may answer it.
    ...(props.member
      ? { onAct: (row: MessageRow, act: BlockAct) => interact.mutate({ id: row.id, act }) }
      : {}),
    acting,
    viewerId: myId,
    canDelete: (row) => props.canModerate || (row.author_type === "user" && row.author_id === myId),
    mine: (row) => row.author_type === "user" && row.author_id === myId,
  };

  /**
   * One ask for every identifier on screen, rather than one per message: a page of chat is a page
   * of reads, and the api answers only with what this reader could have opened anyway.
   */
  const identifiers = useMemo(() => {
    const found: string[] = [];
    for (const row of [...rows, ...replies]) {
      for (const block of row.blocks) {
        for (const identifier of identifiersIn(String(block.text ?? ""))) {
          if (!found.includes(identifier)) found.push(identifier);
        }
      }
    }
    return found.slice(0, 20);
  }, [rows, replies]);

  const unfurls = useQuery({
    queryKey: ["workspace", props.workspaceId, "unfurl", identifiers.join(" ")],
    enabled: identifiers.length > 0,
    queryFn: async () =>
      unwrap(
        await api.POST("/api/workspaces/{ws}/unfurl", {
          params: { path: { ws: props.workspaceId } },
          body: { identifiers },
        }),
      ),
  });

  const cards = useMemo(
    () => new Map((unfurls.data?.cards ?? []).map((card) => [card.identifier, card])),
    [unfurls.data],
  );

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
    <div className="flex min-h-0 flex-1 flex-col">
      {props.chat && chainHeader ? <div className="px-2 pt-2">{chainHeader}</div> : null}
      <Flow
        rows={shown}
        actions={actions}
        cards={cards}
        inThread={Boolean(props.chat)}
        label={
          props.chat
            ? t("chat.flowWith", { name: props.channelName })
            : t("chat.flowOf", { name: props.channelName })
        }
      />

      {historyOf ? (
        <section
          aria-label={t("chat.historyHeading")}
          className="border-t border-border p-2 text-sm"
        >
          <h3 className="font-semibold">{t("chat.historyHeading")}</h3>
          <ul aria-label={t("chat.historyHeading")} className="flex flex-col gap-1 pt-1">
            {(history.data ?? []).map((edit) => (
              <li key={edit.id} className="rounded border border-border p-1" data-testid="edit">
                <Blocks blocks={edit.blocks} />
              </li>
            ))}
          </ul>
          <Button size="sm" variant="ghost" onClick={() => setHistoryOf(null)}>
            {t("chat.historyClose")}
          </Button>
        </section>
      ) : null}

      {editing ? (
        <EditMessage
          message={editing}
          onSave={(text) => patch.mutate({ id: editing.id, body: { text } })}
          onCancel={() => setEditing(null)}
        />
      ) : null}

      {props.member ? (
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
                if (file) attach.mutate(file);
              }}
            />
          </label>
          <Composer
            draftKey={`channel-${props.channelId}-${props.chat?.rootId ?? ""}`}
            label={
              props.chat
                ? t("chat.composerTo", { name: props.channelName })
                : t("chat.composer", { name: props.channelName })
            }
            placeholder={
              props.chat
                ? t("chat.composerToPlaceholder", { name: props.channelName })
                : t("chat.composerPlaceholder", { name: props.channelName })
            }
            suggest={suggest}
            onSend={(text) =>
              say({ text, ...(openThread && props.chat ? { threadRootId: openThread } : {}) })
            }
          />
        </div>
      ) : null}

      {threadRoot && !props.chat ? (
        <section
          aria-label={t("chat.threadHeading")}
          data-testid="thread"
          className="flex max-h-[50vh] min-h-0 flex-col border-t border-border"
        >
          <header className="flex items-center gap-2 border-b border-border p-2">
            <h3 className="text-sm font-semibold">{t("chat.threadHeading")}</h3>
            <Button
              size="sm"
              variant="ghost"
              className="ml-auto"
              onClick={() => setThreadRoot(null)}
            >
              {t("chat.threadClose")}
            </Button>
          </header>
          <div className="min-h-0 flex-1 overflow-auto p-1">
            {chainHeader ? <div className="mb-1">{chainHeader}</div> : null}
            {replies.map((row) => (
              <MessageItem key={row.id} row={row} actions={actions} inThread cards={cards} />
            ))}
          </div>
          {props.member ? (
            <div className="border-t border-border p-2">
              <Composer
                draftKey={`thread-${threadRoot}`}
                label={t("chat.threadComposer")}
                placeholder={t("chat.threadComposerPlaceholder")}
                suggest={suggest}
                onSend={(text) => say({ text, threadRootId: threadRoot })}
              />
            </div>
          ) : null}
        </section>
      ) : null}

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

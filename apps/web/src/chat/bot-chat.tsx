/**
 * A chat with a bot (spec §5.2 "DM-a-bot: New chat starts a fresh thread; model picker per DM when
 * the bot allows"; task 2.9).
 *
 * The room is an ordinary DM — the bot is in it as a member — and every chat in it is a thread. So
 * the picker here chooses which thread is open, "New chat" opens none at all, and the next thing
 * said starts one. A bot that lets its brain be chosen puts the choice beside the chats, and it is
 * kept on the install, which is to say per room rather than per bot.
 */
import "@perch/ui/i18n/chat";
import { BotBadge, Button, t } from "@perch/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useId, useState, useSyncExternalStore } from "react";
import { api, RequestFailed, unwrap } from "../lib/api.ts";
import { type BotRow, channelsQuery, modelProfilesQuery } from "../lib/queries.ts";
import { type OpenChat, openAtFirst, titleOf } from "./chats.ts";
import { messagesQuery, widenChannel } from "./messages-query.ts";
import { getOutbox, NO_ANSWER_MS } from "./sending.ts";
import { ChannelTranscript, type LinkedTo } from "./transcript.tsx";

/** What the picker's row for older chats is called; no chat has an id like it. */
const OLDER = "older";

export function BotChat(props: {
  workspaceId: string;
  workspaceSlug: string;
  channelId: string;
  bot: BotRow;
  /** Nothing new is said in an archived one. */
  archived: boolean;
  /** Whether the bot lets the person choose its brain here (`spec.brain.pick`). */
  canPickBrain: boolean;
  /** The brain this room has chosen, when it has chosen one. */
  brain: string | null;
  /** Where a link led: into one of the chats. */
  linked?: LinkedTo | undefined;
  onLinkLeft?: (() => void) | undefined;
}) {
  const queryClient = useQueryClient();
  const id = useId();
  const outbox = getOutbox();
  const [chosen, setChosen] = useState<OpenChat | null>(null);
  const [error, setError] = useState<string | null>(null);
  const known = useQuery(messagesQuery(props.workspaceId, props.channelId)).data;
  const chats = known?.rows ?? [];
  // Which chat has an answer that has not been read. The number on the room's row does not say.
  const unread =
    useQuery(channelsQuery(props.workspaceId)).data?.find((row) => row.id === props.channelId)
      ?.unread_thread_id ?? null;
  const profiles = useQuery(modelProfilesQuery(props.workspaceId)).data ?? [];

  // Chats that have been started here and have not arrived: they are as real as the others, and
  // what is in them must not be out of sight for as long as the connection is.
  const saying = useSyncExternalStore(outbox.subscribe, outbox.snapshot, outbox.snapshot);
  const started = saying.filter(
    (one, index) =>
      one.channelId === props.channelId &&
      one.chat !== null &&
      one.state !== "sent" &&
      saying.findIndex((other) => other.chat === one.chat) === index,
  );
  // The chat you were last in, until one is chosen; and then that one, whatever arrives elsewhere.
  if (chosen === null && known) setChosen(openAtFirst(started, chats, unread));
  const open: OpenChat = chosen ?? { rootId: null, key: null };
  const rootId = open.rootId ?? (open.key ? outbox.rootOf(open.key) : null);
  const picked = rootId ?? open.key ?? "";

  const pick = useMutation({
    mutationFn: (brain: string | null) => {
      const change = api
        .PATCH("/api/workspaces/{ws}/bots/{bot}/install/{channel}", {
          params: {
            path: { ws: props.workspaceId, bot: props.bot.id, channel: props.channelId },
          },
          body: { brain },
          signal: AbortSignal.timeout(NO_ANSWER_MS),
        })
        .then(unwrap);
      // Whoever picks a brain and then says something says it to that one.
      outbox.after(props.channelId, change);
      return change;
    },
    // Which one the room is on is the api's to say; until it has, what was picked is shown.
    onSuccess: async () => {
      setError(null);
      await queryClient.invalidateQueries({
        queryKey: ["workspace", props.workspaceId, "bots", props.bot.id, "dm"],
      });
    },
    onError: (err: unknown) =>
      setError(err instanceof RequestFailed ? err.message : t("common.error")),
  });

  return (
    <section
      aria-label={t("chat.withBot", { name: props.bot.name })}
      className="flex h-full flex-col"
    >
      <header className="flex flex-wrap items-center gap-2 border-b border-border p-3">
        <h2 className="text-md font-semibold">{props.bot.name}</h2>
        <BotBadge />
        <span className="text-sm text-fg-muted">{`@${props.bot.handle}`}</span>
        <div className="ml-auto flex flex-wrap items-center gap-2">
          {props.canPickBrain ? (
            <>
              <label htmlFor={`${id}-brain`} className="text-sm text-fg-muted">
                {t("chat.brain")}
              </label>
              <select
                id={`${id}-brain`}
                className="h-8 rounded border border-border bg-surface px-2 text-md max-md:min-h-touch"
                value={(pick.isPending ? pick.variables : props.brain) ?? ""}
                disabled={pick.isPending}
                onChange={(event) => pick.mutate(event.target.value || null)}
              >
                <option value="">{t("chat.brainDefault")}</option>
                {profiles.map((profile) => (
                  <option key={profile.id} value={profile.name}>
                    {profile.name}
                  </option>
                ))}
              </select>
            </>
          ) : null}
          <Button
            size="compact"
            variant="primary"
            onClick={() => setChosen({ rootId: null, key: null })}
          >
            {t("chat.newChat")}
          </Button>
        </div>
      </header>

      <div className="flex flex-wrap items-center gap-2 border-b border-border p-2">
        <label htmlFor={`${id}-chat`} className="text-sm text-fg-muted">
          {t("chat.chats")}
        </label>
        <select
          id={`${id}-chat`}
          className="h-8 min-w-0 max-w-full flex-1 rounded border border-border bg-surface px-2 text-md max-md:min-h-touch"
          value={picked}
          onChange={(event) => {
            const { value } = event.target;
            if (value === OLDER) {
              // Read, and offered: which one is still to be chosen.
              void widenChannel(
                queryClient,
                { workspaceId: props.workspaceId, channelId: props.channelId, around: null },
                "older",
              ).catch(() => setError(t("common.error")));
              return;
            }
            const waits = started.some((one) => one.chat === value);
            setChosen(waits ? { rootId: null, key: value } : { rootId: value || null, key: null });
          }}
        >
          <option value="">{t("chat.newChat")}</option>
          {[...started].reverse().map((one) => (
            <option key={one.clientId} value={one.chat ?? ""}>
              {titleOf(one.text || (one.files[0]?.name ?? ""), t("chat.chatUntitled"))}
            </option>
          ))}
          {/* One that a link led to may be older than those that have been read. */}
          {rootId && !chats.some((row) => row.id === rootId) ? (
            <option value={rootId}>{t("chat.chatThis")}</option>
          ) : null}
          {[...chats].reverse().map((row) => (
            <option key={row.id} value={row.id}>
              {titleOf(
                row.blocks.map((block) => String(block.text ?? "")).join(" "),
                t("chat.chatUntitled"),
              )}
            </option>
          ))}
          {known?.older ? <option value={OLDER}>{t("chat.chatsOlder")}</option> : null}
        </select>
        {unread && unread !== rootId ? (
          <Button size="compact" onClick={() => setChosen({ rootId: unread, key: null })}>
            {t("chat.chatUnread")}
          </Button>
        ) : null}
      </div>

      {picked === "" ? (
        <p className="px-3 pt-3 text-sm text-fg-subtle" data-testid="chat-fresh">
          {t("chat.newChatHint", { name: props.bot.name })}
        </p>
      ) : null}

      <ChannelTranscript
        workspaceId={props.workspaceId}
        workspaceSlug={props.workspaceSlug}
        channelId={props.channelId}
        channelName={props.bot.name}
        canModerate={false}
        member
        archived={props.archived}
        linked={props.linked}
        onLinkLeft={props.onLinkLeft}
        chat={{
          rootId,
          key: open.key,
          onStart: (key) => setChosen({ rootId: null, key }),
          onOpen: (root) => setChosen({ rootId: root, key: null }),
        }}
      />

      {error ? (
        <p role="alert" className="p-3 text-sm text-danger">
          {error}
        </p>
      ) : null}
    </section>
  );
}

/**
 * Channels in Home mode (spec §4 sidebar sections, §5.2; task 2.1).
 *
 * Three pieces: the sidebar sections, where a room's weight is what is unread in it; the browser in
 * main, which is how a channel is started and joined; and the channel itself, with its header, and
 * the buttons that take you out of it or put it away. Who is in it and what is pinned in it open from
 * the header, each a chunk of its own.
 */
import "@perch/ui/i18n/chat";
import {
  Badge,
  Button,
  EmptyState,
  Field,
  IconButton,
  Input,
  type MessageKey,
  SidebarItem,
  SidebarSection,
  t,
} from "@perch/ui";
import { VirtualList } from "@perch/ui/virtual-list";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate, useParams } from "@tanstack/react-router";
import { Plus } from "lucide-react";
import { type FormEvent, lazy, Suspense, useId, useState } from "react";
import { NotLoaded } from "../components/not-loaded.tsx";
import { api, RequestFailed, unwrap } from "../lib/api.ts";
import {
  type BotRow,
  botsQuery,
  type ChannelRow,
  channelsQuery,
  type MyWorkspace,
  membersQuery,
  meQuery,
} from "../lib/queries.ts";
import { NavItem } from "../shell/nav-item.tsx";
import { SectionNote } from "../shell/section-note.tsx";
import { botChats } from "./chats.ts";
import { Confirm } from "./confirm.tsx";
import { PeoplePicker } from "./people-picker.tsx";
import { byWeight, inUse, isDirect, roomName } from "./rooms.ts";
import { ChannelTranscript, type LinkedTo } from "./transcript.tsx";

const Members = lazy(async () => await import("./members.tsx"));
const Pins = lazy(async () => await import("./pins.tsx"));

function message(error: unknown): string {
  return error instanceof RequestFailed ? error.message : t("common.error");
}

function ChannelLink(props: { workspaceSlug: string; channel: ChannelRow; active: boolean }) {
  const { channel } = props;
  return (
    <NavItem
      label={roomName(channel)}
      href={`/${props.workspaceSlug}/home/${channel.id}`}
      active={props.active}
      unread={channel.unread}
    />
  );
}

/**
 * How many rows a sidebar section renders (spec §4 "every long list is virtualized"; ADR-0113).
 * The sidebar is one scroll container for every section, so a section cannot own a virtual window
 * without nesting scrollers. It shows the most relevant rows instead, and says how many it is not
 * showing — the whole list is a click away in Home, virtualized.
 */
export const SIDEBAR_ROWS = 30;

/** The rows a section shows, and how many it left out. */
export function sidebarWindow<T>(rows: readonly T[]): { shown: readonly T[]; more: number } {
  return rows.length <= SIDEBAR_ROWS
    ? { shown: rows, more: 0 }
    : { shown: rows.slice(0, SIDEBAR_ROWS), more: rows.length - SIDEBAR_ROWS };
}

/** The last row of a capped section: what is not shown, and where the rest of it is. */
function MoreRow(props: { more: number; workspaceSlug?: string }) {
  if (props.more === 0) return null;
  return (
    <li className="px-2 py-1 text-sm text-fg-subtle" data-testid="sidebar-more">
      {props.workspaceSlug ? (
        <Link
          to="/$workspace/$mode"
          params={{ workspace: props.workspaceSlug, mode: "home" }}
          className="underline"
        >
          {t("chat.seeAll", { count: props.more + SIDEBAR_ROWS })}
        </Link>
      ) : (
        t("chat.more", { count: props.more })
      )}
    </li>
  );
}

/** Home's Channels section: the named rooms this member is in. */
export function ChannelsSection(props: { workspace: MyWorkspace }) {
  const params = useParams({ strict: false }) as { channel?: string };
  const channels = useQuery(channelsQuery(props.workspace.id));
  const mine = inUse(channels.data ?? [])
    .filter((c) => c.type === "public" || c.type === "private")
    .sort(byWeight);
  const { shown, more } = sidebarWindow(mine);
  return (
    <SidebarSection title={t("shell.home.channels")}>
      <SectionNote query={channels} count={mine.length} empty={t("chat.channelsEmpty")} />
      {shown.map((channel) => (
        <ChannelLink
          key={channel.id}
          workspaceSlug={props.workspace.slug}
          channel={channel}
          active={params.channel === channel.id}
        />
      ))}
      <MoreRow more={more} workspaceSlug={props.workspace.slug} />
    </SidebarSection>
  );
}

/** Home's Direct messages section: the rooms named by who is in them, and the way to a new one. */
export function DirectMessagesSection(props: { workspace: MyWorkspace; onNew: () => void }) {
  const params = useParams({ strict: false }) as { channel?: string };
  const channels = useQuery(channelsQuery(props.workspace.id));
  const bots = useQuery(botsQuery(props.workspace.id)).data ?? [];
  // A chat with a bot is in the Bots section instead, as long as the bot is.
  const withBots = new Set(
    [...botChats(bots.filter(talkable), channels.data ?? []).values()].map((room) => room.id),
  );
  const mine = inUse(channels.data ?? [])
    .filter((c) => isDirect(c) && !withBots.has(c.id))
    .sort(byWeight);
  const { shown, more } = sidebarWindow(mine);
  return (
    <SidebarSection
      title={t("shell.home.dms")}
      action={
        <IconButton label={t("chat.newMessage")} size="compact" onClick={props.onNew}>
          <Plus className="size-4" aria-hidden="true" />
        </IconButton>
      }
    >
      <SectionNote query={channels} count={mine.length} empty={t("shell.home.dmsEmpty")} />
      {shown.map((channel) => (
        <ChannelLink
          key={channel.id}
          workspaceSlug={props.workspace.slug}
          channel={channel}
          active={params.channel === channel.id}
        />
      ))}
      <MoreRow more={more} />
    </SidebarSection>
  );
}

/** One that was turned off answers nobody, and is not offered. */
const talkable = (bot: BotRow) => bot.status !== "disabled";

/**
 * Home's Bots section (spec §4 "sidebar Channels/DMs/Bots/Later"): the bots this workspace can talk
 * to, each one a chat of your own. Opening it makes the room the first time and finds it after
 * (task 2.9).
 */
export function BotsSection(props: { workspace: MyWorkspace; empty: MessageKey }) {
  const navigate = useNavigate();
  const params = useParams({ strict: false }) as { channel?: string };
  const bots = useQuery(botsQuery(props.workspace.id));
  const channels = useQuery(channelsQuery(props.workspace.id)).data ?? [];
  const here = (bots.data ?? []).filter(talkable);
  const chats = botChats(here, channels);
  const open = useMutation({
    mutationFn: async (botId: string) =>
      unwrap(
        await api.POST("/api/workspaces/{ws}/bots/{bot}/dm", {
          params: { path: { ws: props.workspace.id, bot: botId } },
        }),
      ),
    onSuccess: async (chat) => {
      await navigate({
        to: "/$workspace/home/$channel",
        params: { workspace: props.workspace.slug, channel: chat.channel_id },
      });
    },
  });
  return (
    <SidebarSection title={t("shell.home.bots")}>
      <SectionNote query={bots} count={here.length} empty={t(props.empty)} />
      {sidebarWindow(here).shown.map((bot) => {
        // Once the chat exists it is a room like any other, with what is waiting for you in it.
        const chat = chats.get(bot.id);
        return chat ? (
          <NavItem
            key={bot.id}
            label={`@${bot.handle}`}
            active={params.channel === chat.id}
            href={`/${props.workspace.slug}/home/${chat.id}`}
            unread={chat.unread}
          />
        ) : (
          <SidebarItem key={bot.id} label={`@${bot.handle}`} onSelect={() => open.mutate(bot.id)} />
        );
      })}
      {open.error ? (
        <li role="alert" className="px-2 py-1 text-sm text-danger">
          {message(open.error)}
        </li>
      ) : null}
      <MoreRow more={sidebarWindow(here).more} />
    </SidebarSection>
  );
}

/** The browser in Home's main: every channel this member can see, and the form that starts one. */
export function ChannelsMain(props: {
  workspaceId: string;
  workspaceSlug: string;
  onNewMessage: () => void;
}) {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const channels = useQuery(channelsQuery(props.workspaceId));
  const me = useQuery(meQuery);
  const members = useQuery(membersQuery(props.workspaceId));
  const [error, setError] = useState<string | null>(null);
  const [visibility, setVisibility] = useState<"public" | "private">("public");
  const [invited, setInvited] = useState<string[]>([]);
  const formId = useId();

  const invalidate = () =>
    queryClient.invalidateQueries({ queryKey: ["workspace", props.workspaceId, "channels"] });

  const create = useMutation({
    mutationFn: async (body: { name: string; topic: string }) =>
      unwrap(
        await api.POST("/api/workspaces/{ws}/channels", {
          params: { path: { ws: props.workspaceId } },
          body: {
            type: visibility,
            name: body.name,
            ...(body.topic ? { topic: body.topic } : {}),
            ...(visibility === "private" ? { members: invited } : {}),
          },
        }),
      ),
    onSuccess: async (channel) => {
      setError(null);
      await invalidate();
      await navigate({
        to: "/$workspace/home/$channel",
        params: { workspace: props.workspaceSlug, channel: channel.id },
      });
    },
    onError: (err: unknown) => setError(message(err)),
  });

  const join = useMutation({
    mutationFn: async (channelId: string) =>
      unwrap(
        await api.POST("/api/workspaces/{ws}/channels/{channel}/members", {
          params: { path: { ws: props.workspaceId, channel: channelId } },
          body: {},
        }),
      ),
    onSuccess: async () => {
      setError(null);
      await invalidate();
    },
    onError: (err: unknown) => setError(message(err)),
  });

  const onSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = event.currentTarget;
    const data = new FormData(form);
    const name = String(data.get("name") ?? "").trim();
    if (!name) return;
    create.mutate(
      { name, topic: String(data.get("topic") ?? "").trim() },
      { onSuccess: () => form.reset() },
    );
  };

  // What is here to be found: rooms that people are simply in have the sidebar.
  const open = (channels.data ?? []).filter(
    (channel) => !channel.archived && (channel.type === "public" || channel.type === "private"),
  );
  return (
    <section
      aria-labelledby="channels-heading"
      className="flex flex-col gap-4 border-b border-border p-4"
    >
      <div className="flex flex-col gap-2">
        {/* Named apart from the sidebar's Channels section: two landmarks may not share a name. */}
        <div className="flex items-center gap-2">
          <h2 id="channels-heading" className="text-md font-semibold">
            {t("chat.allChannels")}
          </h2>
          <Button size="compact" className="ml-auto" onClick={props.onNewMessage}>
            {t("chat.newMessage")}
          </Button>
        </div>
        {!channels.data ? (
          channels.isError ? (
            <NotLoaded
              what={t("chat.channelsNotRead")}
              className="py-2"
              onRetry={() => void channels.refetch()}
            />
          ) : (
            <p className="text-sm text-fg-subtle">{t("common.loading")}</p>
          )
        ) : open.length === 0 ? (
          // A live region, like every other mode's empty state: it is the whole of Home until a
          // channel exists.
          <p role="status" className="text-sm text-fg-subtle">
            {t("chat.channelsEmpty")}
          </p>
        ) : (
          // A workspace's channels have no ceiling, so the list renders its window (ADR-0113).
          <VirtualList
            rows={open.sort(byWeight)}
            label={t("chat.allChannels")}
            keyOf={(channel) => channel.id}
            estimateSize={40}
            className="max-h-[60vh]"
          >
            {(channel) => (
              <div
                data-testid="channel-row"
                className="flex items-center gap-2 rounded border border-border px-2 py-1"
              >
                <Link
                  to="/$workspace/home/$channel"
                  params={{ workspace: props.workspaceSlug, channel: channel.id }}
                  className="flex min-w-0 flex-1 items-center text-sm max-md:min-h-touch"
                  aria-label={t("chat.open", { name: channel.name ?? "" })}
                >
                  <span aria-hidden="true" className="text-fg-subtle">
                    #
                  </span>
                  <span className="truncate">{channel.name}</span>
                </Link>
                {channel.type === "private" ? <Badge>{t("chat.private")}</Badge> : null}
                <span className="text-sm text-fg-muted">
                  {t("chat.members", { count: channel.member_count })}
                </span>
                {channel.member ? null : (
                  <Button
                    size="compact"
                    variant="ghost"
                    disabled={join.isPending}
                    onClick={() => join.mutate(channel.id)}
                  >
                    {join.isPending ? t("chat.joining") : t("chat.join")}
                  </Button>
                )}
              </div>
            )}
          </VirtualList>
        )}
      </div>

      <form
        onSubmit={onSubmit}
        aria-label={t("chat.newChannelHeading")}
        className="flex flex-col gap-2"
      >
        <h3 className="text-sm font-semibold">{t("chat.newChannelHeading")}</h3>
        <div className="flex flex-wrap items-end gap-2">
          <Field id={`${formId}-name`} label={t("chat.name")} hint={t("chat.nameHint")}>
            {(control) => (
              <Input
                {...control}
                name="name"
                required
                maxLength={80}
                autoComplete="off"
                className="max-md:min-h-touch"
              />
            )}
          </Field>
          <Field id={`${formId}-topic`} label={t("chat.topic")}>
            {(control) => (
              <Input
                {...control}
                name="topic"
                maxLength={1000}
                autoComplete="off"
                className="max-md:min-h-touch"
              />
            )}
          </Field>
          <Field id={`${formId}-visibility`} label={t("chat.visibility")}>
            {(control) => (
              <select
                {...control}
                value={visibility}
                onChange={(event) => setVisibility(event.target.value as "public" | "private")}
                className="min-h-row rounded border border-border bg-surface px-2 text-md max-md:min-h-touch"
              >
                <option value="public">{t("chat.visibility.public")}</option>
                <option value="private">{t("chat.visibility.private")}</option>
              </select>
            )}
          </Field>
          <Button
            type="submit"
            variant="primary"
            className="max-md:min-h-touch"
            disabled={create.isPending}
          >
            {create.isPending ? t("chat.creating") : t("chat.create")}
          </Button>
        </div>
        {visibility === "private" && members.data ? (
          <PeoplePicker
            people={members.data.filter((one) => one.user_id !== me.data?.id)}
            chosen={invited}
            onChange={setInvited}
            label={t("chat.peopleHere")}
            empty={t("chat.nobodyToWrite")}
          />
        ) : null}
        {error ? (
          <p role="alert" className="text-sm text-danger">
            {error}
          </p>
        ) : null}
      </form>
    </section>
  );
}

/** What opens from a channel's header. */
type Opened = "members" | "pins" | "leaving";

/** One channel, a DM or a group: its header, and what is said in it. */
export function ChannelView(props: {
  workspaceId: string;
  workspaceSlug: string;
  channelId: string;
  canArchive: boolean;
  /** Where a link into this channel led: a message, or a thread. */
  linked?: LinkedTo | undefined;
  onLinkLeft?: (() => void) | undefined;
}) {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const channels = useQuery(channelsQuery(props.workspaceId));
  const channel = (channels.data ?? []).find((row) => row.id === props.channelId) ?? null;
  const me = useQuery(meQuery);
  const [opened, setOpened] = useState<Opened | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [topic, setTopic] = useState<string | null>(null);
  const topicId = useId();

  const invalidate = async () => {
    await queryClient.invalidateQueries({ queryKey: ["workspace", props.workspaceId, "channels"] });
  };

  const patch = useMutation({
    mutationFn: async (body: { topic?: string; archived?: boolean }) =>
      unwrap(
        await api.PATCH("/api/workspaces/{ws}/channels/{channel}", {
          params: { path: { ws: props.workspaceId, channel: props.channelId } },
          body,
        }),
      ),
    onSuccess: async () => {
      setError(null);
      setTopic(null);
      await invalidate();
    },
    onError: (err: unknown) => setError(message(err)),
  });

  const join = useMutation({
    mutationFn: async () =>
      unwrap(
        await api.POST("/api/workspaces/{ws}/channels/{channel}/members", {
          params: { path: { ws: props.workspaceId, channel: props.channelId } },
          body: {},
        }),
      ),
    onSuccess: async () => {
      setError(null);
      await invalidate();
    },
    onError: (err: unknown) => setError(message(err)),
  });

  const leave = useMutation({
    // Leaving answers 204, which has no body to unwrap.
    mutationFn: async (userId: string) => {
      const result = await api.DELETE("/api/workspaces/{ws}/channels/{channel}/members/{user}", {
        params: { path: { ws: props.workspaceId, channel: props.channelId, user: userId } },
      });
      if (result.error) throw new RequestFailed(result.response.status, result.error);
      return userId;
    },
    onSuccess: async () => {
      setError(null);
      await invalidate();
      await navigate({
        to: "/$workspace/$mode",
        params: { workspace: props.workspaceSlug, mode: "home" },
      });
    },
    onError: (err: unknown) => setError(message(err)),
  });

  if (!channels.data) {
    return channels.isError ? (
      <NotLoaded what={t("chat.channelNotRead")} onRetry={() => void channels.refetch()} />
    ) : (
      <p className="p-4 text-sm text-fg-subtle">{t("common.loading")}</p>
    );
  }
  if (!channel) {
    return <EmptyState title={t("chat.notFound")} hint={t("chat.notFoundHint")} />;
  }

  const myId = me.data?.id ?? "";
  const direct = isDirect(channel);
  const name = roomName(channel);
  return (
    <section aria-label={name} className="flex h-full flex-col">
      <header className="flex flex-wrap items-center gap-2 border-b border-border p-3">
        {/* The hash is part of the name, so it is in the heading's text and not decoration. */}
        <h2 className="min-w-0 truncate text-md font-semibold">{name}</h2>
        {channel.archived ? <Badge tone="warning">{t("chat.archived")}</Badge> : null}
        {channel.type === "private" ? <Badge>{t("chat.private")}</Badge> : null}
        <Button
          size="compact"
          variant="ghost"
          aria-haspopup="dialog"
          data-testid="channel-members"
          onClick={() => setOpened("members")}
        >
          {t("chat.members", { count: channel.member_count })}
        </Button>
        <Button
          size="compact"
          variant="ghost"
          aria-haspopup="dialog"
          onClick={() => setOpened("pins")}
        >
          {t("chat.pins")}
        </Button>
        <div className="ml-auto flex items-center gap-2">
          {channel.member ? (
            // Two people have one conversation, and it is there for whoever writes next.
            channel.type === "dm" ? null : (
              <Button
                size="compact"
                variant="ghost"
                disabled={leave.isPending || !myId}
                // Anybody finds the way back into a public one.
                onClick={() =>
                  channel.type === "public" ? leave.mutate(myId) : setOpened("leaving")
                }
              >
                {t("chat.leave")}
              </Button>
            )
          ) : (
            <Button
              size="compact"
              disabled={join.isPending || channel.archived}
              onClick={() => join.mutate()}
            >
              {join.isPending ? t("chat.joining") : t("chat.join")}
            </Button>
          )}
          {props.canArchive && !direct ? (
            <Button
              size="compact"
              variant="ghost"
              disabled={patch.isPending}
              onClick={() => patch.mutate({ archived: !channel.archived })}
            >
              {channel.archived ? t("chat.unarchive") : t("chat.archive")}
            </Button>
          ) : null}
        </div>
      </header>

      {direct ? null : (
        <form
          className="flex items-end gap-2 border-b border-border p-3"
          onSubmit={(event: FormEvent) => {
            event.preventDefault();
            patch.mutate({ topic: topic ?? "" });
          }}
        >
          <Field id={topicId} label={t("chat.topic")}>
            {(control) => (
              <Input
                {...control}
                value={topic ?? channel.topic ?? ""}
                placeholder={t("chat.topicPlaceholder")}
                maxLength={1000}
                onChange={(event) => setTopic(event.target.value)}
                className="w-64 max-w-full max-md:min-h-touch"
              />
            )}
          </Field>
          <Button
            type="submit"
            size="compact"
            variant="ghost"
            disabled={topic === null || patch.isPending}
          >
            {t("chat.topicSave")}
          </Button>
        </form>
      )}

      {channel.member ? null : (
        <div className="p-3">
          <EmptyState title={t("chat.notMember")} hint={t("chat.notMemberHint")} />
        </div>
      )}
      <ChannelTranscript
        workspaceId={props.workspaceId}
        workspaceSlug={props.workspaceSlug}
        channelId={props.channelId}
        channelName={channel.name ?? name}
        direct={direct}
        projectId={channel.project_id}
        canModerate={props.canArchive}
        member={channel.member}
        archived={channel.archived}
        linked={props.linked}
        onLinkLeft={props.onLinkLeft}
      />

      <Suspense fallback={null}>
        {opened === "members" ? (
          <Members
            workspaceId={props.workspaceId}
            channel={channel}
            myId={myId}
            onClose={() => setOpened(null)}
          />
        ) : null}
        {opened === "pins" ? (
          <Pins
            workspaceId={props.workspaceId}
            workspaceSlug={props.workspaceSlug}
            channel={channel}
            onClose={() => setOpened(null)}
          />
        ) : null}
      </Suspense>
      <Confirm
        open={opened === "leaving"}
        title={t("chat.leaveTitle", { name })}
        words={channel.member_count > 1 ? t("chat.leaveWords") : t("chat.leaveLastWords")}
        action={t("chat.leave")}
        keep={t("chat.stay")}
        onConfirm={() => {
          setOpened(null);
          leave.mutate(myId);
        }}
        onClose={() => setOpened(null)}
      />

      {error ? (
        <p role="alert" className="p-3 text-sm text-danger">
          {error}
        </p>
      ) : null}
    </section>
  );
}

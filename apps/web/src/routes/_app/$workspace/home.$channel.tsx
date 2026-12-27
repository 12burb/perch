import { t } from "@perch/ui";
import { useQuery } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import { BotChat } from "../../../chat/bot-chat.tsx";
import { ChannelView } from "../../../chat/channels.tsx";
import { botDmQuery, botsQuery, channelsQuery } from "../../../lib/queries.ts";
import { useAppShell } from "../../../shell/app-shell.tsx";
import { ModePage } from "../../../shell/mode-page.tsx";

/** One channel open in Home mode (task 2.1): its header, its people, and what is said in it. */
export const Route = createFileRoute("/_app/$workspace/home/$channel")({
  component: ChannelRoute,
  validateSearch,
});

/**
 * `?message=<id>` opens the channel at a message, in its thread when it is a reply, and
 * `?thread=<id>` with that thread beside it (spec §4 "every object has a stable URL"). Checked by
 * hand, as the other routes' are: Zod would join the initial bundle (ADR-0078).
 */
function validateSearch(search: Record<string, unknown>): { message?: string; thread?: string } {
  const id = (value: unknown) =>
    typeof value === "string" && /^[0-9a-f-]{36}$/i.test(value) ? value : null;
  const message = id(search.message);
  const thread = id(search.thread);
  return { ...(message ? { message } : {}), ...(thread ? { thread } : {}) };
}

function ChannelRoute() {
  const { channel } = Route.useParams();
  const linked = Route.useSearch();
  const navigate = Route.useNavigate();
  const { shell, workspace } = useAppShell();
  const workspaceId = workspace?.id ?? "";
  // A DM with a bot reads as a chat rather than as a room (spec §5.2 "DM-a-bot"; task 2.9).
  const channels = useQuery(channelsQuery(workspaceId)).data ?? [];
  const bots = useQuery(botsQuery(workspaceId));
  const row = channels.find((one) => one.id === channel);
  const other = row?.type === "dm" ? row.people[0] : undefined;
  const botId = other?.member_type === "bot" ? other.member_id : "";
  const bot = bots.data?.find((one) => one.id === botId);
  const chat = useQuery({ ...botDmQuery(workspaceId, bot ? botId : ""), staleTime: 0 });

  /** The reader has gone on from where the link led, so the address stops saying it. */
  const onLinkLeft = () => void navigate({ search: {}, replace: true });

  if (!workspace) return null;
  return (
    <ModePage title={t("ui.mode.home")} subtitle={workspace.name} shell={shell}>
      {botId && bots.isPending ? (
        // It is one or the other, and a room that turns into a chat is two pages in a second.
        <p className="p-4 text-sm text-fg-subtle">{t("common.loading")}</p>
      ) : bot ? (
        <BotChat
          // Each channel is its own: what was open, typed or scrolled to in one is not the next's.
          key={channel}
          workspaceId={workspace.id}
          workspaceSlug={workspace.slug}
          channelId={channel}
          bot={bot}
          canPickBrain={chat.data?.can_pick_brain ?? bot.spec.brain?.pick === true}
          brain={chat.data?.brain ?? null}
          archived={row?.archived ?? false}
          linked={linked}
          onLinkLeft={onLinkLeft}
        />
      ) : (
        <ChannelView
          key={channel}
          workspaceId={workspace.id}
          workspaceSlug={workspace.slug}
          channelId={channel}
          canArchive={workspace.role !== "member"}
          linked={linked}
          onLinkLeft={onLinkLeft}
        />
      )}
    </ModePage>
  );
}

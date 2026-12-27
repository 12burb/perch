/**
 * What is pinned in a channel (spec §5.2 "channel header with topic/pins/members"; ADR-0215), each a
 * way to the message where it was said. Read when somebody opens it; a chunk of its own.
 */
import "@perch/ui/i18n/chat";
import { Dialog, t } from "@perch/ui";
import { VirtualList } from "@perch/ui/virtual-list";
import { whenSaid } from "@perch/ui/when";
import { useQuery } from "@tanstack/react-query";
import { AppLink } from "../components/app-link.tsx";
import { NotLoaded } from "../components/not-loaded.tsx";
import { api, unwrap } from "../lib/api.ts";
import type { ChannelRow } from "../lib/queries.ts";
import { lineOf } from "./line.ts";
import { roomName } from "./rooms.ts";

export default function Pins(props: {
  workspaceId: string;
  workspaceSlug: string;
  channel: ChannelRow;
  onClose: () => void;
}) {
  const { workspaceId, channel } = props;
  const pins = useQuery({
    queryKey: ["workspace", workspaceId, "pins", channel.id],
    queryFn: async () =>
      unwrap(
        await api.GET("/api/workspaces/{ws}/channels/{channel}/pins", {
          params: { path: { ws: workspaceId, channel: channel.id } },
        }),
      ).messages,
  });
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) props.onClose();
      }}
      title={t("chat.pinsOf", { name: roomName(channel) })}
    >
      {pins.data?.length ? (
        <VirtualList
          rows={pins.data}
          label={t("chat.pins")}
          keyOf={(row) => row.id}
          estimateSize={56}
          className="max-h-[60vh]"
        >
          {(row) => (
            <AppLink
              href={`/${props.workspaceSlug}/home/${channel.id}?message=${row.id}`}
              className="flex min-h-touch flex-col justify-center rounded px-2 py-1 hover:bg-raised"
              onClick={props.onClose}
            >
              <span className="flex items-baseline gap-2">
                <span className="font-semibold">{row.author_name ?? t("chat.someone")}</span>
                <span className="text-sm text-fg-muted">{whenSaid(row.created_at)}</span>
              </span>
              <span className="truncate text-md">{lineOf(row)}</span>
            </AppLink>
          )}
        </VirtualList>
      ) : pins.data ? (
        <p role="status" className="text-sm text-fg-muted">
          {t("chat.noPins")}
        </p>
      ) : pins.isError ? (
        <NotLoaded what={t("chat.pinsNotRead")} onRetry={() => void pins.refetch()} />
      ) : (
        <p className="text-sm text-fg-muted">{t("common.loading")}</p>
      )}
    </Dialog>
  );
}

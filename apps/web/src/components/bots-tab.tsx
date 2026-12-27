import "@perch/ui/i18n/settings";
import { Badge, BotBadge, Button, EmptyState, t } from "@perch/ui";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { shownRows } from "../lib/paged.ts";
import { botsQuery } from "../lib/queries.ts";
import { AppLink } from "./app-link.tsx";

const LINK = "text-sm text-accent underline-offset-2 hover:underline";

/**
 * Bots mode (spec §4): the bots this person can talk to. The Forge, and each bot's own card with its
 * channels, tokens and test chat, are in the workspace's settings (ADR-0098), so a bot here is the
 * way to its card there.
 */
export default function BotsTab(props: { workspaceId: string; workspaceSlug: string }) {
  const bots = useQuery(botsQuery(props.workspaceId));
  const [pages, setPages] = useState(1);
  const forge = `/${props.workspaceSlug}/settings#bots-heading`;
  if (!bots.data) {
    return bots.isError ? (
      <div role="alert" className="flex flex-wrap items-center gap-2 p-4 text-sm text-danger">
        <span>{t("forge.notLoaded")}</span>
        <Button size="sm" onClick={() => void bots.refetch()}>
          {t("common.retry")}
        </Button>
      </div>
    ) : (
      <p className="p-4 text-sm text-fg-subtle">{t("common.loading")}</p>
    );
  }
  const shown = shownRows(bots.data, pages);
  return (
    <div className="flex flex-col gap-3 p-4">
      {bots.data.length === 0 ? (
        <EmptyState title={t("forge.emptyTitle")} hint={t("forge.tabEmptyHint")} />
      ) : (
        <ul aria-label={t("forge.title")} className="flex flex-col gap-2">
          {shown.rows.map((bot) => (
            <li
              key={bot.id}
              className="flex flex-wrap items-center gap-2 rounded border border-border bg-raised p-3"
            >
              <span className="font-medium">{bot.name}</span>
              <BotBadge />
              <span className="text-sm text-fg-muted">@{bot.handle}</span>
              {bot.visibility === "workspace" ? <Badge>{t("forge.shared")}</Badge> : null}
              {bot.status === "active" ? null : <Badge tone="warning">{t("forge.paused")}</Badge>}
              <AppLink
                className={`ml-auto ${LINK}`}
                href={`/${props.workspaceSlug}/settings#bot-${bot.id}`}
                aria-label={t("forge.openBot", { name: bot.name })}
              >
                {t("forge.open")}
              </AppLink>
            </li>
          ))}
        </ul>
      )}
      {shown.hidden > 0 ? (
        <Button size="sm" className="self-start" onClick={() => setPages(pages + 1)}>
          {t("ui.showMore", { count: shown.hidden })}
        </Button>
      ) : null}
      <AppLink className={`self-start ${LINK}`} href={forge}>
        {t("forge.make")}
      </AppLink>
    </div>
  );
}

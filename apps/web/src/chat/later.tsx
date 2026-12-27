/**
 * Home's Later section (spec §4 "sidebar Channels/DMs/Bots/Later"; ADR-0215): what this person saved,
 * newest save first, each leading to the message where it was said. A page at a time, because the
 * sidebar is one scroller and a list in it is as long as somebody has asked for.
 */
import "@perch/ui/i18n/chat";
import { SidebarItem, SidebarSection, t } from "@perch/ui";
import { useInfiniteQuery } from "@tanstack/react-query";
import { useSearch } from "@tanstack/react-router";
import { bookmarksQuery, type MyWorkspace } from "../lib/queries.ts";
import { NavItem } from "../shell/nav-item.tsx";
import { SectionNote } from "../shell/section-note.tsx";
import { lineOf } from "./line.ts";

export function LaterSection(props: { workspace: MyWorkspace }) {
  const saved = useInfiniteQuery(bookmarksQuery(props.workspace.id));
  const search = useSearch({ strict: false }) as { message?: string };
  const rows = saved.data?.pages.flat() ?? [];
  return (
    <SidebarSection title={t("shell.home.later")}>
      <SectionNote query={saved} count={rows.length} empty={t("shell.home.laterEmpty")} />
      {rows.map((row) => (
        <NavItem
          key={row.id}
          label={t("chat.said", { name: row.author_name ?? t("chat.someone"), text: lineOf(row) })}
          href={`/${props.workspace.slug}/home/${row.channel_id}?message=${row.id}`}
          active={search.message === row.id}
        />
      ))}
      {saved.hasNextPage ? (
        <SidebarItem label={t("chat.laterMore")} onSelect={() => void saved.fetchNextPage()} />
      ) : null}
    </SidebarSection>
  );
}

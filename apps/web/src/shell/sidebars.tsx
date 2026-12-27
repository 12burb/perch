/**
 * The per-mode sidebars (spec §4 rail tabs). Every section exists from day one with an empty hint so
 * the shape of the product is visible; the lists fill in as the phases land.
 */
import { type MessageKey, type RailMode, Sidebar, SidebarSection, t } from "@perch/ui";
import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { useNavigate, useParams, useSearch } from "@tanstack/react-router";
import { BotsSection, ChannelsSection, DirectMessagesSection } from "../chat/channels.tsx";
import { LaterSection } from "../chat/later.tsx";
import { useEditorStore } from "../code/editor-store.ts";
import { FileTree } from "../code/file-tree.tsx";
import { projectNamed } from "../code/links.ts";
import { useOpenInEditor } from "../code/open-in-editor.ts";
import { SessionsSection } from "../code/sessions-list.tsx";
import { askFor, type InboxFilter, isFilter } from "../inbox/inbox.tsx";
import {
  botsQuery,
  inboxCounts,
  inboxQuery,
  type MyWorkspace,
  previewsQuery,
  projectsQuery,
} from "../lib/queries.ts";
import {
  CyclesSection,
  IntakeSection,
  ModulesSection,
  ViewsSection,
  WorkProjectsSection,
} from "../work/planning.tsx";
import { AgentsSection } from "./agents.tsx";
import { useAppShell } from "./app-shell.tsx";
import { NavItem } from "./nav-item.tsx";
import { SectionNote } from "./section-note.tsx";

type Section = { title: MessageKey; empty: MessageKey };

const SECTIONS: Record<RailMode, Section[]> = {
  home: [
    { title: "shell.home.channels", empty: "shell.home.channelsEmpty" },
    { title: "shell.home.dms", empty: "shell.home.dmsEmpty" },
    { title: "shell.home.bots", empty: "shell.home.botsEmpty" },
    { title: "shell.home.later", empty: "shell.home.laterEmpty" },
  ],
  code: [
    { title: "shell.code.projects", empty: "shell.code.projectsEmpty" },
    { title: "shell.code.sessions", empty: "shell.code.sessionsEmpty" },
    { title: "shell.code.previews", empty: "shell.code.previewsEmpty" },
  ],
  work: [
    { title: "shell.work.projects", empty: "shell.work.projectsEmpty" },
    { title: "shell.work.cycles", empty: "shell.work.cyclesEmpty" },
    { title: "shell.work.modules", empty: "shell.work.modulesEmpty" },
    { title: "shell.work.views", empty: "shell.work.viewsEmpty" },
    { title: "shell.work.intake", empty: "shell.work.intakeEmpty" },
  ],
  bots: [
    { title: "shell.bots.agents", empty: "shell.bots.agentsEmpty" },
    { title: "shell.bots.bots", empty: "shell.bots.botsEmpty" },
    { title: "shell.bots.templates", empty: "shell.bots.inHub" },
    { title: "shell.bots.skills", empty: "shell.bots.inHub" },
    { title: "shell.bots.connections", empty: "shell.bots.inSettings" },
  ],
  inbox: [
    { title: "shell.inbox.needsYou", empty: "shell.inbox.needsYouEmpty" },
    { title: "shell.inbox.mentions", empty: "shell.inbox.mentionsEmpty" },
    { title: "shell.inbox.threads", empty: "shell.inbox.threadsEmpty" },
    { title: "shell.inbox.later", empty: "shell.inbox.laterEmpty" },
  ],
  search: [{ title: "shell.search.filters", empty: "shell.search.filtersEmpty" }],
};

/** Bots mode's sections that are a page of their own, and where each one is. */
const BOTS_PAGES: Partial<Record<MessageKey, string>> = {
  "shell.bots.templates": "hub",
  "shell.bots.skills": "hub",
  "shell.bots.connections": "settings#connections-heading",
};

/** Work mode's five sections (spec §4), each one drawn by its own component (task 3.26). */
const WORK_SECTIONS: Partial<
  Record<MessageKey, "projects" | "cycles" | "modules" | "views" | "intake">
> = {
  "shell.work.projects": "projects",
  "shell.work.cycles": "cycles",
  "shell.work.modules": "modules",
  "shell.work.views": "views",
  "shell.work.intake": "intake",
};

function WorkSection(props: {
  workspace: MyWorkspace;
  which: "projects" | "cycles" | "modules" | "views" | "intake";
}) {
  switch (props.which) {
    case "cycles":
      return <CyclesSection workspace={props.workspace} />;
    case "modules":
      return <ModulesSection workspace={props.workspace} />;
    case "views":
      return <ViewsSection workspace={props.workspace} />;
    case "intake":
      return <IntakeSection workspace={props.workspace} />;
    default:
      return <WorkProjectsSection workspace={props.workspace} />;
  }
}

/** Inbox's four sections (spec §4), each one the queue asked for differently (task 2.10). */
const INBOX_SECTIONS: Partial<Record<MessageKey, InboxFilter>> = {
  "shell.inbox.needsYou": "needs-you",
  "shell.inbox.mentions": "mentions",
  "shell.inbox.threads": "threads",
  "shell.inbox.later": "later",
};

function InboxSection(props: { workspace: MyWorkspace; title: MessageKey; filter: InboxFilter }) {
  const search = useSearch({ strict: false }) as { filter?: string };
  const params = useParams({ strict: false }) as { mode?: string };
  const queue = useInfiniteQuery(inboxQuery(askFor(props.filter)));
  const here = params.mode === "inbox";
  const active = here && (isFilter(search.filter) ? search.filter : "needs-you") === props.filter;
  const waiting = inboxCounts(queue.data).total;
  return (
    <SidebarSection title={t(props.title)}>
      <NavItem
        label={t(props.title)}
        active={active}
        {...(waiting > 0 ? { unread: waiting } : {})}
        href={`/${props.workspace.slug}/inbox?filter=${props.filter}`}
      />
      {queue.isError && !queue.data ? <SectionNote query={queue} count={0} empty="" /> : null}
    </SidebarSection>
  );
}

export function ModeSidebar(props: { mode: RailMode; workspace: MyWorkspace | null }) {
  const { startMessage } = useAppShell();
  return (
    <Sidebar
      header={
        <div className="flex min-w-0 flex-col">
          <span className="truncate font-semibold">
            {props.workspace?.name ?? t("shell.noWorkspace")}
          </span>
          <span className="truncate text-sm text-fg-muted">{t(`ui.mode.${props.mode}`)}</span>
        </div>
      }
    >
      {SECTIONS[props.mode].map((section) =>
        section.title === "shell.bots.agents" && props.workspace ? (
          <AgentsSection key={section.title} workspaceId={props.workspace.id} />
        ) : section.title === "shell.home.channels" && props.workspace ? (
          <ChannelsSection key={section.title} workspace={props.workspace} />
        ) : section.title === "shell.home.dms" && props.workspace ? (
          <DirectMessagesSection
            key={section.title}
            workspace={props.workspace}
            onNew={startMessage}
          />
        ) : section.title === "shell.home.later" && props.workspace ? (
          <LaterSection key={section.title} workspace={props.workspace} />
        ) : section.title === "shell.home.bots" && props.workspace ? (
          <BotsSection key={section.title} workspace={props.workspace} empty={section.empty} />
        ) : INBOX_SECTIONS[section.title] && props.workspace ? (
          <InboxSection
            key={section.title}
            workspace={props.workspace}
            title={section.title}
            filter={INBOX_SECTIONS[section.title] ?? "needs-you"}
          />
        ) : section.title === "shell.code.projects" && props.workspace ? (
          <ProjectsSection key={section.title} workspace={props.workspace} empty={section.empty} />
        ) : section.title === "shell.code.sessions" && props.workspace ? (
          <OpenProjectSessions
            key={section.title}
            workspace={props.workspace}
            empty={section.empty}
          />
        ) : WORK_SECTIONS[section.title] && props.workspace ? (
          // Work mode's five sections, each one a link that changes what the board is about
          // (task 3.26).
          <WorkSection
            key={section.title}
            workspace={props.workspace}
            which={WORK_SECTIONS[section.title] ?? "projects"}
          />
        ) : section.title === "shell.code.previews" && props.workspace ? (
          <OpenProjectPreviews
            key={section.title}
            workspace={props.workspace}
            empty={section.empty}
          />
        ) : section.title === "shell.bots.bots" && props.workspace ? (
          <WorkspaceBots key={section.title} workspace={props.workspace} empty={section.empty} />
        ) : BOTS_PAGES[section.title] && props.workspace ? (
          <SidebarSection key={section.title} title={t(section.title)}>
            <NavItem
              label={t(section.empty)}
              href={`/${props.workspace.slug}/${BOTS_PAGES[section.title]}`}
            />
          </SidebarSection>
        ) : (
          <SidebarSection key={section.title} title={t(section.title)}>
            <li className="px-2 py-1 text-sm text-fg-subtle">{t(section.empty)}</li>
          </SidebarSection>
        ),
      )}
    </Sidebar>
  );
}

/**
 * Code mode's Previews section (task 1.18): the ports the open project is serving, each a link that
 * puts the Preview in main. Nothing is listed until a project is open, because a port belongs to a
 * project's runner, not to the workspace.
 */
function OpenProjectPreviews(props: { workspace: MyWorkspace; empty: MessageKey }) {
  const params = useParams({ strict: false }) as { project?: string };
  const projects = useQuery(projectsQuery(props.workspace.id)).data ?? [];
  const open = projectNamed(projects, params.project);
  const previews = useQuery(previewsQuery(props.workspace.id, open?.id ?? ""));
  const ports = previews.data?.ports ?? [];
  return (
    <SidebarSection title={t("shell.code.previews")}>
      {!open ? (
        <li className="px-2 py-1 text-sm text-fg-subtle">{t(props.empty)}</li>
      ) : (
        <SectionNote query={previews} count={ports.length} empty={t(props.empty)} />
      )}
      {open &&
        ports.map((port) => (
          <NavItem
            key={port.port}
            label={`:${port.port}${port.configured ? " ★" : ""}`}
            href={`/${props.workspace.slug}/code/${open.key}?view=preview&port=${port.port}`}
            muted={port.runner_id === ""}
          />
        ))}
    </SidebarSection>
  );
}

/** The sidebar draws this many projects, or bots; the rest are one click away in main. */
const SIDEBAR_ROWS = 30;

/** Bots mode's Bots section: each one leads to its card in the settings. */
function WorkspaceBots(props: { workspace: MyWorkspace; empty: MessageKey }) {
  const query = useQuery(botsQuery(props.workspace.id));
  const bots = query.data ?? [];
  const home = `/${props.workspace.slug}`;
  return (
    <SidebarSection title={t("shell.bots.bots")}>
      <SectionNote query={query} count={bots.length} empty={t(props.empty)} />
      {bots.slice(0, SIDEBAR_ROWS).map((bot) => (
        <NavItem
          key={bot.id}
          label={`@${bot.handle}`}
          href={`${home}/settings#bot-${bot.id}`}
          muted={bot.status !== "active"}
        />
      ))}
      {bots.length > SIDEBAR_ROWS ? (
        <NavItem label={t("shell.bots.allBots", { count: bots.length })} href={`${home}/bots`} />
      ) : null}
    </SidebarSection>
  );
}

/**
 * Code mode's Projects section: the workspace's projects (task 1.4), and, with a project open, that
 * project's file tree (task 1.6) with a way back to the list.
 */
function ProjectsSection(props: { workspace: MyWorkspace; empty: MessageKey }) {
  const query = useQuery(projectsQuery(props.workspace.id));
  const projects = query.data ?? [];
  const params = useParams({ strict: false }) as { project?: string };
  const open = projectNamed(projects, params.project);
  const navigate = useNavigate();
  const { shell } = useAppShell();
  const openInEditor = useOpenInEditor({
    shell,
    navigate,
    workspace: props.workspace.slug,
    project: open,
  });
  const activePath = useEditorStore((state) =>
    open ? (state.byProject[open.id]?.active ?? null) : null,
  );
  if (open) {
    return (
      <SidebarSection title={open.name}>
        <NavItem label={t("files.backToProjects")} href={`/${props.workspace.slug}/code`} />
        <li className="h-[60vh] min-h-48">
          {open.status === "ready" ? (
            <FileTree
              // What is unfolded and looked for in one project is not the next one's.
              key={open.id}
              workspaceId={props.workspace.id}
              projectId={open.id}
              selectedPath={activePath}
              onOpen={openInEditor}
            />
          ) : (
            <p className="px-2 py-1 text-sm text-fg-subtle">{t("files.notReady")}</p>
          )}
        </li>
      </SidebarSection>
    );
  }
  return (
    <SidebarSection title={t("shell.code.projects")}>
      <SectionNote query={query} count={projects.length} empty={t(props.empty)} />
      {projects.slice(0, SIDEBAR_ROWS).map((project) => (
        <NavItem
          key={project.id}
          label={project.name}
          href={`/${props.workspace.slug}/code/${project.key}`}
          muted={project.status !== "ready"}
        />
      ))}
      {projects.length > SIDEBAR_ROWS ? (
        <NavItem
          label={t("shell.code.allProjects", { count: projects.length })}
          href={`/${props.workspace.slug}/code`}
        />
      ) : null}
    </SidebarSection>
  );
}

/** The Sessions section: the open project's sessions (task 1.12), or the hint without one. */
function OpenProjectSessions(props: { workspace: MyWorkspace; empty: MessageKey }) {
  const projects = useQuery(projectsQuery(props.workspace.id)).data ?? [];
  const params = useParams({ strict: false }) as { project?: string };
  const search = useSearch({ strict: false }) as { session?: string };
  const open = projectNamed(projects, params.project);
  const navigate = useNavigate();
  const { shell } = useAppShell();
  if (open?.status !== "ready") {
    return (
      <SidebarSection title={t("shell.code.sessions")}>
        <li className="px-2 py-1 text-fg-subtle text-sm">{t(props.empty)}</li>
      </SidebarSection>
    );
  }
  return (
    <SessionsSection
      key={open.id}
      workspaceId={props.workspace.id}
      projectId={open.id}
      activeSessionId={search.session ?? null}
      onOpen={(sessionId) => {
        if (shell.state.mobileSheet) shell.onStateChange({ ...shell.state, mobileSheet: null });
        void navigate({
          to: "/$workspace/code/$project",
          params: { workspace: props.workspace.slug, project: open.key },
          search: { session: sessionId },
        });
      }}
    />
  );
}

export function SettingsSidebar(props: {
  workspace: MyWorkspace | null;
  renderItem: (item: { key: string; label: string; to: string }) => React.ReactNode;
}) {
  const account = [
    { key: "profile", label: t("settings.profile"), to: "/settings/profile" },
    { key: "security", label: t("settings.security"), to: "/settings/security" },
  ];
  return (
    <Sidebar
      header={
        <div className="flex min-w-0 flex-col">
          <span className="truncate font-semibold">{t("settings.title")}</span>
          <span className="truncate text-sm text-fg-muted">
            {props.workspace?.name ?? t("shell.noWorkspace")}
          </span>
        </div>
      }
    >
      <SidebarSection title={t("settings.account")}>{account.map(props.renderItem)}</SidebarSection>
      {props.workspace ? (
        <SidebarSection title={t("settings.workspaceSection")}>
          {props.renderItem({
            key: "workspace",
            label: t("settings.workspace"),
            to: `/${props.workspace.slug}/settings`,
          })}
          {props.renderItem({
            key: "environments",
            label: t("environments.title"),
            to: `/${props.workspace.slug}/environments`,
          })}
        </SidebarSection>
      ) : null}
    </Sidebar>
  );
}

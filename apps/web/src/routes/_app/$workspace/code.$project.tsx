import { Button, EmptyState, t, useIsMobile } from "@perch/ui";
import { Drawer } from "@perch/ui/drawer";
import { useQuery } from "@tanstack/react-query";
import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ConfigNotice } from "../../../code/config-notice.tsx";
import { useFilesOnDisk } from "../../../code/disk-refresh.ts";
import { EditorPane } from "../../../code/editor-pane.tsx";
import { useEditorStore } from "../../../code/editor-store.ts";
import { projectNamed } from "../../../code/links.ts";
import { useOpenInEditor } from "../../../code/open-in-editor.ts";
import { useOpenSession } from "../../../code/open-session.ts";
import { PortToast } from "../../../code/port-toast.tsx";
import { RunnerNotice } from "../../../code/runner-notice.tsx";
import { SessionPane } from "../../../code/session-pane.tsx";
import { useTerminalQueue } from "../../../code/terminal-store.ts";
import { Loaded } from "../../../components/loaded.tsx";
import { useLiveProjects } from "../../../lib/live-projects.ts";
import { projectsQuery } from "../../../lib/queries.ts";
import { useAppShell } from "../../../shell/app-shell.tsx";
import { useKeys } from "../../../shell/chat-keys.ts";
import { ModePage } from "../../../shell/mode-page.tsx";
import { useOpenDrawer, useOpenPanel, useTogglePanel } from "../../../shell/open-drawer.ts";

// xterm.js loads when the drawer first shows the terminal, not with the editor route.
const TerminalDrawer = lazy(() =>
  import("../../../code/terminal.tsx").then((m) => ({ default: m.TerminalDrawer })),
);

// The Git panel loads with the drawer tab that shows it.
const GitPanel = lazy(() =>
  import("../../../code/git-panel.tsx").then((m) => ({ default: m.GitPanel })),
);

// The Preview pane loads when somebody asks for it, not with the editor.
const PreviewPane = lazy(() =>
  import("../../../code/preview-pane.tsx").then((m) => ({ default: m.PreviewPane })),
);

// Deploy and the database browser (task 2.15): one chunk, loaded with whichever tab asks for it.
const DeployPanel = lazy(() =>
  import("../../../code/ship-panel.tsx").then((m) => ({ default: m.DeployPanel })),
);
const DbPanel = lazy(() =>
  import("../../../code/ship-panel.tsx").then((m) => ({ default: m.DbPanel })),
);

// The Pull Requests page (task 3.20): its own chunk, because it only matters once there is a
// connection and something to review.
const PullRequestsPanel = lazy(() =>
  import("../../../code/pull-requests-panel.tsx").then((m) => ({
    default: m.PullRequestsPanel,
  })),
);
// The codebase index (task 2.17): its own chunk, because most sessions never open this tab.
const CodebasePanel = lazy(() =>
  import("../../../code/codebase-panel.tsx").then((m) => ({ default: m.CodebasePanel })),
);

/** A project open in Code mode (task 1.6): the file tree in the sidebar, the editor in main. */
export const Route = createFileRoute("/_app/$workspace/code/$project")({
  component: ProjectCode,
  validateSearch,
});

/**
 * `?session=<id>` names the session in the panel; `?view=preview` puts the Preview in main and
 * `?port=<n>` picks which one (spec §4). `?file=<path>&line=<n>` opens a file where something is —
 * which is what a search result links to (task 2.17). Checked by hand: Zod would join the initial
 * bundle (ADR-0078).
 */
function validateSearch(search: Record<string, unknown>): {
  session?: string;
  view?: "preview";
  port?: number;
  file?: string;
  line?: number;
} {
  const port = Number(search.port);
  const line = Number(search.line);
  return {
    ...(typeof search.session === "string" && search.session ? { session: search.session } : {}),
    ...(search.view === "preview" ? { view: "preview" as const } : {}),
    ...(Number.isInteger(port) && port > 0 && port <= 65535 ? { port } : {}),
    ...(typeof search.file === "string" && search.file ? { file: search.file } : {}),
    ...(Number.isInteger(line) && line > 0 ? { line } : {}),
  };
}

function ProjectCode() {
  const { shell, workspace, setDrawer, setPanel, setCommands } = useAppShell();
  const { project: key } = Route.useParams();
  const { session: sessionId, view, port, file, line } = Route.useSearch();
  const navigate = useNavigate();
  const mobile = useIsMobile();
  const projects = useQuery({ ...projectsQuery(workspace?.id ?? ""), enabled: workspace !== null });
  const openFile = useEditorStore((state) => state.open);
  const [drawerTab, setDrawerTab] = useState("terminal");
  const project = projectNamed(projects.data, key) ?? null;
  const projectId = project?.status === "ready" ? project.id : null;
  const projectName = project?.name ?? "";
  const workspaceId = workspace?.id ?? null;
  const workspaceSlug = workspace?.slug ?? "";
  const canAdmin = workspace !== null && workspace.role !== "member";

  // Its actions and what is wrong with its file, when that has been read again.
  useLiveProjects(workspaceId);
  // The tabs, the tree and the Git panel follow what an agent or somebody else writes.
  useFilesOnDisk(workspaceId, projectId);

  // A link that names a file opens it once the project is ready — a search result, a path in a
  // terminal, a bookmark. Opening the same file again is the editor's own no-op.
  useEffect(() => {
    if (!projectId || !file) return;
    openFile(projectId, file, line === undefined ? undefined : { line });
  }, [projectId, file, line, openFile]);

  const openInEditor = useOpenInEditor({ shell, navigate, workspace: workspaceSlug, project });

  const showPreview = useCallback(
    (on: boolean, forPort?: number) => {
      void navigate({
        to: "/$workspace/code/$project",
        params: { workspace: workspaceSlug, project: key },
        search: (previous: Record<string, unknown>) => ({
          ...previous,
          ...(on ? { view: "preview" as const } : { view: undefined }),
          ...(forPort ? { port: forPort } : {}),
        }),
      });
    },
    [navigate, workspaceSlug, key],
  );

  // ⌘⇧P toggles the Preview (spec §4 keyboard).
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (!(event.metaKey || event.ctrlKey) || !event.shiftKey) return;
      if (event.key.toLowerCase() !== "p") return;
      event.preventDefault();
      showPreview(view !== "preview");
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [showPreview, view]);

  const openSession = useCallback(
    (id: string | null) => {
      void navigate({
        to: "/$workspace/code/$project",
        params: { workspace: workspaceSlug, project: key },
        search: id ? { session: id } : {},
      });
    },
    [navigate, workspaceSlug, key],
  );

  // The project's quick actions (task 2.18): the run commands it declares plus its own actions.
  const actions = useMemo(() => project?.actions ?? [], [project]);

  /** What ⌘K's prompt actions, ⌘I and ⌘L open: the pane takes a queued action once it is mounted. */
  const showPanel = useOpenPanel(shell, mobile);
  const togglePanel = useTogglePanel(shell, mobile);
  const sessions = useOpenSession({
    workspaceId,
    projectId,
    sessionId,
    open: openSession,
    showPanel,
    togglePanel,
  });
  const { newest, fresh, act, toggle } = sessions;
  const keys = useMemo(
    () =>
      projectId
        ? [
            { id: "panel", key: "i", shift: false, shortcut: "⌘I", run: toggle },
            { id: "new", key: "l", shift: false, shortcut: "⌘L", run: fresh },
          ]
        : [],
    [projectId, toggle, fresh],
  );
  useKeys(keys);

  /** A run action types its command in the terminal, so the drawer opens on that tab. */
  const openDrawer = useOpenDrawer(shell);
  const showTerminal = useCallback(() => {
    setDrawerTab("terminal");
    openDrawer();
  }, [openDrawer]);

  // The panel holds the session pane (spec §4: panel = agent session) while ?session= names one.
  // Keyed by the session: a dialog, a rename form, a diff scope or accepted hunks belong to the
  // session they were opened in, and a switch starts the next one clean.
  useEffect(() => {
    if (!workspaceId || !projectId || !sessionId) return;
    setPanel({
      title: t("session.openInPanel"),
      content: (
        <SessionPane
          key={sessionId}
          workspaceId={workspaceId}
          projectId={projectId}
          sessionId={sessionId}
          onClose={() => openSession(null)}
          onOpenSession={(id) => openSession(id)}
          actions={actions}
          onRunCommand={showTerminal}
          onNeedOwnSession={newest}
          onOpenPath={openInEditor}
        />
      ),
    });
    return () => setPanel(null);
  }, [
    workspaceId,
    projectId,
    sessionId,
    setPanel,
    openSession,
    newest,
    openInEditor,
    actions,
    showTerminal,
  ]);

  /**
   * The same actions in ⌘K (task 2.18's acceptance: "a custom action runs from the session pane and
   * from ⌘K"). A prompt action needs a session to talk to, so it opens the newest one — or starts
   * one — and the pane sends it; a run action goes straight to the terminal.
   */
  useEffect(() => {
    if (!projectId) return;
    setCommands([
      ...actions.map((action) => ({
        id: `action-${projectId}-${action.id}`,
        label: action.name,
        group: t("session.actions"),
        run: () => {
          if (action.kind === "run" && action.command) {
            useTerminalQueue.getState().run(projectId, action.command);
            showTerminal();
            return;
          }
          if (action.prompt) act(action.id);
        },
      })),
      ...keys.map(({ id, shortcut, run }) => ({
        id: `session-${id}`,
        label: t(`session.key.${id}` as "session.key.new"),
        group: t("session.title"),
        shortcut,
        run,
      })),
    ]);
    return () => setCommands([]);
  }, [actions, projectId, setCommands, showTerminal, act, keys]);

  // Opening a session shows the panel (the sheet on a phone), once per session; the person can
  // still fold it away with ⌘. and it stays away until the next session opens.
  const shownFor = useRef<string | null>(null);
  useEffect(() => {
    if (!sessionId) {
      shownFor.current = null;
      return;
    }
    if (shownFor.current === sessionId) return;
    shownFor.current = sessionId;
    showPanel();
  }, [sessionId, showPanel]);

  // The drawer holds the terminal and the Git panel (⌘J); the shell keeps running on the runner
  // while it is closed. What a panel holds (ticked files, a message, a review) belongs to the project
  // it was made in, so those are keyed by it; the terminal changes projects by itself.
  useEffect(() => {
    if (!workspaceId || !projectId) return;
    setDrawer(
      <Drawer
        tabs={[
          {
            id: "terminal",
            label: t("terminal.title"),
            content: (
              <Suspense
                fallback={<p className="p-2 text-sm text-fg-muted">{t("common.loading")}</p>}
              >
                <TerminalDrawer
                  workspaceId={workspaceId}
                  projectId={projectId}
                  projectName={projectName}
                  onOpenPath={openInEditor}
                />
              </Suspense>
            ),
          },
          {
            id: "git",
            label: t("git.title"),
            content: (
              <Suspense
                fallback={<p className="p-2 text-sm text-fg-muted">{t("common.loading")}</p>}
              >
                <GitPanel
                  key={projectId}
                  workspaceId={workspaceId}
                  projectId={projectId}
                  canAdmin={canAdmin}
                />
              </Suspense>
            ),
          },
          {
            id: "pulls",
            label: t("pr.title"),
            content: (
              <Suspense
                fallback={<p className="p-2 text-sm text-fg-muted">{t("common.loading")}</p>}
              >
                <PullRequestsPanel
                  key={projectId}
                  workspaceId={workspaceId}
                  projectId={projectId}
                  onOpenSession={openSession}
                />
              </Suspense>
            ),
          },
          {
            id: "deploy",
            label: t("deploy.title"),
            content: (
              <Suspense
                fallback={<p className="p-2 text-sm text-fg-muted">{t("common.loading")}</p>}
              >
                <DeployPanel key={projectId} workspaceId={workspaceId} projectId={projectId} />
              </Suspense>
            ),
          },
          {
            id: "db",
            label: t("db.title"),
            content: (
              <Suspense
                fallback={<p className="p-2 text-sm text-fg-muted">{t("common.loading")}</p>}
              >
                <DbPanel workspaceId={workspaceId} />
              </Suspense>
            ),
          },
          {
            id: "codebase",
            label: t("codebase.title"),
            content: (
              <Suspense
                fallback={<p className="p-2 text-sm text-fg-muted">{t("common.loading")}</p>}
              >
                <CodebasePanel
                  key={projectId}
                  workspaceId={workspaceId}
                  projectId={projectId}
                  onOpenPath={openInEditor}
                />
              </Suspense>
            ),
          },
        ]}
        active={drawerTab}
        onSelect={setDrawerTab}
      />,
    );
    return () => setDrawer(null);
  }, [
    openInEditor,
    openSession,
    projectId,
    projectName,
    setDrawer,
    workspaceId,
    drawerTab,
    canAdmin,
  ]);

  if (!workspace) return null;
  if (projects.isSuccess && !project) {
    return (
      <ModePage title={t("ui.mode.code")} subtitle={workspace.name} shell={shell}>
        <EmptyState title={t("projects.notFound")} hint={t("projects.notFoundHint")} />
      </ModePage>
    );
  }
  if (!project) {
    return (
      <ModePage title={t("ui.mode.code")} subtitle={workspace.name} shell={shell}>
        <Loaded query={projects} className="p-4">
          {() => null}
        </Loaded>
      </ModePage>
    );
  }
  return (
    <ModePage
      title={project.name}
      subtitle={
        <Link to="/$workspace/$mode" params={{ workspace: workspace.slug, mode: "code" }}>
          {t("files.backToProjects")}
        </Link>
      }
      shell={shell}
    >
      {project.status === "ready" ? (
        <div className="flex h-full min-h-0 flex-col">
          {project.runner_id ? (
            <RunnerNotice workspaceId={workspace.id} runnerId={project.runner_id} />
          ) : null}
          {sessions.error ? (
            <div
              role="alert"
              className="flex flex-wrap items-center gap-2 border-border border-b px-3 py-2 text-danger text-sm"
            >
              <span>{t("session.notOpened", { why: sessions.error.message })}</span>
              <Button size="compact" onClick={sessions.dismiss}>
                {t("common.dismiss")}
              </Button>
            </div>
          ) : null}
          <ConfigNotice key={project.id} workspaceId={workspace.id} project={project} />
          <div className="relative min-h-0 flex-1">
            <PortToast
              workspaceId={workspace.id}
              projectId={project.id}
              previewing={view === "preview"}
              onOpen={(detected) => showPreview(true, detected)}
            />
            {view === "preview" ? (
              <div className="flex h-full min-h-0 flex-col">
                <div className="flex items-center justify-between gap-2 px-2 pt-2">
                  <h2 className="text-sm font-semibold">{t("preview.title")}</h2>
                  <Button variant="ghost" size="sm" onClick={() => showPreview(false)}>
                    {t("preview.close")}
                  </Button>
                </div>
                <Suspense
                  fallback={<p className="p-4 text-sm text-fg-muted">{t("common.loading")}</p>}
                >
                  <PreviewPane
                    workspaceId={workspace.id}
                    projectId={project.id}
                    projectName={project.name}
                    port={port ?? null}
                    onPort={(next) => showPreview(true, next)}
                    onOpenPath={openInEditor}
                  />
                </Suspense>
              </div>
            ) : (
              // Keyed as the panels are: a save on its way, or the question it ended in, is its project's.
              <EditorPane key={project.id} workspaceId={workspace.id} projectId={project.id} />
            )}
          </div>
        </div>
      ) : (
        <EmptyState
          title={t(`projects.status.${project.status}`)}
          hint={project.status_message ?? t("files.notReady")}
        />
      )}
    </ModePage>
  );
}

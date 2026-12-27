import { existsSync } from "node:fs";
import { type ApiToRunnerMethod, dialAddress, type RunnerRequestParams } from "@perch/events";
import { checkpoint, gitApply, restore } from "./checkpoints.ts";
import { endProject } from "./end-project.ts";
import { exec } from "./exec.ts";
import { fsList, fsRead, fsSearch, fsStat, fsWrite } from "./fs.ts";
import {
  gitBranch,
  gitChange,
  gitCommit,
  gitDiff,
  gitMerge,
  gitPush,
  gitStatus,
  worktreeCommit,
  worktreeCreate,
  worktreeRemove,
  worktreeStatus,
} from "./git.ts";
import { HttpTunnel } from "./http-tunnel.ts";
import { isolation } from "./identity.ts";
import { McpHost } from "./mcp.ts";
import type { Notify } from "./notify.ts";
import { type RunnerPolicy, runnerPolicy } from "./policy.ts";
import { PortTable } from "./ports.ts";
import { PreviewManager, type PreviewOptions } from "./preview.ts";
import { ProjectWatch } from "./project-watch.ts";
import {
  type ProjectsOptions,
  projectConfig,
  projectsRoot,
  removeProject,
  setupProject,
} from "./projects.ts";
import { PtyManager, type PtyOptions, tmuxServersAtWork } from "./pty.ts";
import { visit } from "./screenshot.ts";
import { SessionManager, type SessionsOptions } from "./sessions.ts";
import type { StreamOpener } from "./streams.ts";

export type RunnerHandler<M extends ApiToRunnerMethod> = (
  params: RunnerRequestParams<M>,
) => Promise<unknown>;

export type RunnerHandlers = { [M in ApiToRunnerMethod]?: RunnerHandler<M> };

export type HandlerOptions = {
  projects?: Partial<ProjectsOptions>;
  /** The policy hook every fs, git, and exec call goes through (default: the built-in rules). */
  policy?: RunnerPolicy;
  /** Where fs.changed and other handler-originated notifications go. */
  notify?: Notify;
  /** Shell options (tmux, grace, homes) and how the runner reaches the api's stream endpoint. */
  pty?: Omit<PtyOptions, "root" | "notify" | "streams">;
  streams?: StreamOpener;
  /** Session options (the ACP agents this runner may launch, the default agent, idle reaping). */
  sessions?: Omit<SessionsOptions, "root" | "policy" | "notify" | "homes">;
  /** Dev servers this runner starts for projects (task 4.8). */
  previews?: Omit<PreviewOptions, "root" | "policy">;
};

/** What is going on in a runner, as its heartbeat says it (ADR-0205); calls are its client's to add. */
export type RunnerActivity = {
  sessions: string[];
  terminals: number;
  servers: number;
  calls: number;
};

/** Handlers plus what the runner must shut down with them (shells, agent sessions, tunnels). */
export type RunnerServices = {
  handlers: RunnerHandlers;
  ptys: PtyManager;
  sessions: SessionManager;
  /** The preview tunnel (task 1.19); the stream client hands it the sockets for its tokens. */
  tunnel: HttpTunnel;
  /** The MCP servers this runner hosts (task 3.24), on their own streams. */
  mcp: McpHost;
  /** The dev servers this runner started (task 4.8). */
  previews: PreviewManager;
  /** `ports`: how many something in this runner is listening on, whoever started it. */
  activity(ports: number): RunnerActivity;
  /** What is listening here, and whose it is (ADR-0209). */
  ports: PortTable;
  /** Says when a file Perch reads has changed in a project (ADR-0216). */
  watch: ProjectWatch;
  close(): void;
};

/**
 * What every runner answers today (tasks 1.4, 1.5, 1.7, 1.9, 1.19 and 3.24): projects, the fs,
 * git, worktree, ports, exec, pty, session methods (ACP agents), the preview tunnel, and the MCP
 * servers it hosts itself.
 */
export function defaultHandlers(options: HandlerOptions = {}): RunnerHandlers {
  return createServices(options).handlers;
}

export function createServices(options: HandlerOptions = {}): RunnerServices {
  const projects: ProjectsOptions = { root: projectsRoot(), ...options.projects };
  const policy = options.policy ?? runnerPolicy();
  const fs = { root: projects.root, policy, ...(options.notify ? { notify: options.notify } : {}) };
  const git = {
    root: projects.root,
    policy,
    ...(options.notify ? { notify: options.notify } : {}),
  };
  // Isolated members' homes are wherever isolation keeps them (ADR-0171).
  const isolated = isolation();
  const homes = isolated
    ? { homes: isolated.homesRoot }
    : process.env.PERCH_HOMES_DIR || existsSync("/data/homes")
      ? { homes: process.env.PERCH_HOMES_DIR ?? "/data/homes" }
      : {};
  const ptys = new PtyManager({
    root: projects.root,
    ...homes,
    ...options.pty,
    ...(options.notify ? { notify: options.notify } : {}),
    ...(options.streams ? { streams: options.streams } : {}),
  });
  const sessions = new SessionManager({
    root: projects.root,
    policy,
    ...homes,
    ...(options.notify ? { notify: options.notify } : {}),
    ...options.sessions,
  });
  const previews = new PreviewManager({ root: projects.root, policy, ...options.previews });
  const ports = new PortTable({
    root: projects.root,
    started: () => previews.started(),
    engines: () => sessions.enginePorts(),
  });
  const tunnel = new HttpTunnel({
    port: (params) => ports.forPreview(params),
    ...(options.streams ? { streams: options.streams } : {}),
  });
  const mcp = new McpHost({
    root: projects.root,
    policy,
    ...(options.streams ? { streams: options.streams } : {}),
  });
  const watch = new ProjectWatch({
    root: projects.root,
    ...(options.notify ? { notify: options.notify } : {}),
    ...(projects.watchIntervalMs === undefined ? {} : { intervalMs: projects.watchIntervalMs }),
  });
  const commands = new Map<string, () => void>();
  const handlers: RunnerHandlers = {
    "ports.list": async ({ owners }) => {
      const found = await ports.look();
      return {
        ports: owners
          ? found
          : found.map(({ port, pid }) => ({ port, ...(pid === undefined ? {} : { pid }) })),
      };
    },
    "http.open": (params) => tunnel.open(params),
    // An MCP server inside the runner (task 3.24): the api opens the stream it answers with and
    // speaks MCP down it, the same protocol it speaks to a URL.
    "mcp.spawn": async (params) => mcp.spawn(params),
    // The visit rather than the picture (task 3.21): the caller gets both, and preflight is the
    // one that reads the console. A panel asking for a screenshot ignores the rest.
    // The project's own dev server (task 4.8): started here so it outlives the tab that asked.
    "preview.start": (params) => previews.start(params),
    "preview.stop": (params) => previews.stop(params),
    "preview.status": (params) => previews.status(params),
    "preview.screenshot": async (params) =>
      visit({
        port: params.port,
        path: params.path,
        host: dialAddress((await ports.forPreview(params))?.address),
        ...(params.width === undefined ? {} : { width: params.width }),
        ...(params.height === undefined ? {} : { height: params.height }),
      }),
    "session.create": (params) => sessions.create(params),
    "session.send": (params) => sessions.send(params),
    "session.permission": (params) => sessions.permission(params),
    "session.cancel": (params) => sessions.cancel(params),
    "session.close": async (params) => ({ closed: await sessions.close(params.session_id) }),
    "session.events": async (params) => sessions.events(params),
    "session.checkpoint": (params) => checkpoint(git, params),
    "session.restore": (params) => restore(git, params),
    "pty.open": (params) => ptys.open(params),
    "pty.input": async (params) => ({ written: ptys.write(params.pty_id, params.data) }),
    "pty.resize": async (params) => ({
      resized: ptys.resize(params.pty_id, params.cols, params.rows),
    }),
    "pty.close": async (params) => ({ closed: ptys.close(params.pty_id) }),
    "pty.end": (params) => ptys.end(params),
    "project.setup": (params) => setupProject(projects, params),
    "project.remove": async (params) => {
      watch.forget(params.project);
      await endProject(projects.root, { ptys, sessions, previews, mcp }, params);
      return removeProject(projects, params);
    },
    "project.config": (params) => projectConfig(projects, params),
    "fs.list": (params) => fsList(fs, params),
    "fs.read": (params) => fsRead(fs, params),
    "fs.write": (params) => fsWrite(fs, params),
    "fs.stat": (params) => fsStat(fs, params),
    "fs.search": (params) => fsSearch(fs, params),
    "git.status": (params) => gitStatus(git, params),
    "git.diff": (params) => gitDiff(git, params),
    "git.apply": (params) => gitApply(git, params),
    "git.change": (params) => gitChange(git, params),
    "git.commit": (params) => gitCommit(git, params),
    "git.push": (params) => gitPush(git, params),
    "git.branch": (params) => gitBranch(git, params),
    "git.merge": (params) => gitMerge(git, params),
    "worktree.create": (params) => worktreeCreate(git, params),
    "worktree.remove": (params) => worktreeRemove(git, params),
    "worktree.status": (params) => worktreeStatus(git, params),
    "worktree.commit": (params) => worktreeCommit(git, params),
    exec: (params) => exec({ ...git, running: commands }, params),
    "exec.cancel": async ({ id }) => {
      const end = commands.get(id);
      end?.();
      return { cancelled: end !== undefined };
    },
  };
  return {
    handlers: watching(watch, handlers),
    ptys,
    sessions,
    tunnel,
    mcp,
    previews,
    activity: (ports) => ({
      sessions: sessions.ids(),
      // The ones a tab is open on, or was a moment ago, and what still runs in the others.
      terminals: ptys.size + tmuxServersAtWork(),
      // One that has not opened its port yet is a server too.
      servers: Math.max(ports, previews.size),
      calls: mcp.size,
    }),
    ports,
    watch,
    close: () => {
      watch.close();
      ptys.closeAll();
      tunnel.close();
      void mcp.closeAll();
      previews.closeAll();
      void sessions.closeAll();
    },
  };
}

/** The same handlers, with every project they are called for looked after from then on. */
function watching(watch: ProjectWatch, handlers: RunnerHandlers): RunnerHandlers {
  const used = <M extends ApiToRunnerMethod>(method: M, handler: RunnerHandler<M>) => {
    const answer: RunnerHandler<M> = (params) => {
      const { project } = params as { project?: string };
      if (project && method !== "project.remove") watch.use(params.workspace_id, project);
      return handler(params);
    };
    return answer;
  };
  return Object.fromEntries(
    implementedMethods(handlers).map((method) => {
      const handler = handlers[method] as RunnerHandler<typeof method>;
      return [method, used(method, handler)];
    }),
  );
}

export function implementedMethods(handlers: RunnerHandlers): ApiToRunnerMethod[] {
  return (Object.keys(handlers) as ApiToRunnerMethod[]).filter((m) => handlers[m] !== undefined);
}

/** A JSON-RPC error code carried by a thrown error (PolicyDenied), else the internal code. */
export function errorCode(error: unknown, fallback: number): number {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "number" ? code : fallback;
}

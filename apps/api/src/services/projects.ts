/**
 * Projects (spec §5.1, task 1.4, ADR-0069): a row in the workspace and a directory on a runner. The
 * row is created at once; the directory is set up asynchronously on the workspace's runner (or one the
 * supervisor is asked to start), or on a machine of the member's own when they chose it, and the row's
 * status follows: pending → setting_up → ready | error, each step a project.updated event. Clone credentials pass straight through to the
 * runner over the control channel: a token is never stored, the deploy key is decrypted only here.
 */
import type { Bus } from "@perch/bus";
import { type Db, type Project, projectConfigSchema, projects, type Runner } from "@perch/db";
import {
  type ProjectConfigResult,
  type ProjectSetupResult,
  projectConfigResultSchema,
  projectSetupResultSchema,
  type RunnerCallParams,
  type RunnerLink,
} from "@perch/events";
import type { Queue } from "@perch/jobs";
import { stackById, stackFiles } from "@perch/templates";
import type { Vault } from "@perch/vault";
import { inArray } from "drizzle-orm";
import { z } from "zod";
import type { ActorContext } from "../auth/authorize.ts";
import { PerchError } from "../errors.ts";
import type { Logger } from "../logging.ts";
import {
  deleteProject as deleteRow,
  findProject,
  findProjectByKey,
  insertProject,
  listProjects as listRows,
  updateProject,
} from "../repos/projects.ts";
import { oweRemoval, type Place } from "../repos/removals.ts";
import { findRunnerById, findRunnerByLink } from "../repos/runners.ts";
import type { StartState } from "../runners/hosted.ts";
import type { RunnerRegistry } from "../runners/registry.ts";
import { decryptDeployKey } from "./deploy-keys.ts";
import { removeDirectory } from "./removals.ts";
import { callBudget, runnerCall } from "./runners.ts";
import { slugify } from "./workspaces.ts";

export type ProjectDeps = {
  db: Db;
  bus: Bus;
  vault: Vault;
  queue: Queue;
  registry: RunnerRegistry;
  log: Logger;
  /**
   * The credential for a clone that runs on a connection (task 1.16). Functions rather than the
   * service so this module stays free of it; the api wires ConnectionsService in at boot. `check`
   * answers before there is a project, and mints nothing: whether the connection may be used for
   * the repository at all (it throws), and whether it is the person's own or the workspace's
   * (ADR-0200).
   */
  connectionGit?: {
    check: (input: ConnectionClone) => Promise<{ own: boolean }>;
    credential: (
      input: ConnectionClone & { runnerId: string },
    ) => Promise<{ token: string; username: string }>;
  };
};

/** One clone on a connection: who asked, through which, for the repository where. */
export type ConnectionClone = {
  workspaceId: string;
  userId: string;
  connectionId: string;
  repoUrl: string;
};

export type CloneAuth =
  | { kind: "token"; token: string; username?: string }
  | { kind: "deploy_key" }
  /** A connection (task 1.16): the token is minted when the clone runs and never stored here. */
  | { kind: "connection"; connectionId: string };

export type ProjectSourceInput =
  | { kind: "empty"; defaultBranch?: string }
  | { kind: "upload" }
  | { kind: "clone"; repoUrl: string; branch?: string; auth?: CloneAuth }
  /** A starter stack (task 4.8): set up empty, then the stack's files are written into it. */
  | { kind: "template"; templateId: string; defaultBranch?: string };

export type CreateProjectInput = {
  workspaceId: string;
  name: string;
  key?: string;
  source: ProjectSourceInput;
  /** A machine of this member's own to put it on; without one it goes to the workspace's runner. */
  runnerId?: string;
  /** The member creating it; local runners serve only their owner. */
  userId: string;
  by: ActorContext;
};

export type SetupOptions = {
  /** How long to wait for a runner the supervisor was asked to start. */
  runnerWaitMs?: number;
};

/** How long a project waits for a runner with nothing new of it, before it is marked failed. */
export const RUNNER_WAIT_MS = 120_000;
/** How long a call waits for the runner it needs: a start, and a second one when the first is stuck. */
export const RUNNER_CALL_WAIT_MS = 90_000;

export const PROJECT_KEY = /^[a-z0-9][a-z0-9-]{0,62}$/;

/** Credentials never travel inside a URL: they go in the auth field, to the runner, and nowhere else. */
export function validateRepoUrl(url: string): string {
  const trimmed = url.trim();
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) {
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      throw PerchError.validation("repo_url is not a valid URL", { field: "repo_url" });
    }
    if (!["https:", "http:", "ssh:", "git:"].includes(parsed.protocol)) {
      throw PerchError.validation("repo_url must be https, http, ssh, or git", {
        field: "repo_url",
      });
    }
    // ssh://git@host is the ssh user, not a secret; anything with a password, or a user on http(s), is.
    const httpUser = ["https:", "http:"].includes(parsed.protocol) && parsed.username;
    if (parsed.password || httpUser) {
      throw PerchError.validation("put the token in auth, not in repo_url", { field: "repo_url" });
    }
    return trimmed;
  }
  // scp-like: git@github.com:owner/repo.git
  if (/^[A-Za-z0-9._-]+@[A-Za-z0-9.-]+:[^\s]+$/.test(trimmed)) return trimmed;
  throw PerchError.validation("repo_url must be an https, ssh, or git@host:path URL", {
    field: "repo_url",
  });
}

export function projectKeyFrom(name: string): string {
  const slug = slugify(name).slice(0, 63);
  return PROJECT_KEY.test(slug) ? slug : "project";
}

function scrub(text: string): string {
  return text.replace(/(\w+:\/\/)[^/@\s]+@/g, "$1***@");
}

/** A quick action, merged from the project's run commands and its own actions (task 2.18). */
export type QuickAction = {
  id: string;
  name: string;
  kind: "prompt" | "run";
  prompt?: string;
  command?: string;
  mode?: "plan" | "build";
  reasoning?: "auto" | "low" | "medium" | "high";
};

/**
 * The buttons a project offers (spec §5.1 "quick actions from .perch/project.json run commands plus
 * custom actions"). Every `run` command is an action by itself — a project that declares `test`
 * already said what pressing Test should do — and the project's own `actions` come after, able to
 * take over a run key by using its id.
 */
export function projectActions(project: Project): QuickAction[] {
  const byId = new Map<string, QuickAction>();
  for (const [id, command] of Object.entries(project.config.run ?? {})) {
    byId.set(id, { id, name: id, kind: "run", command });
  }
  for (const one of project.config.actions ?? []) {
    byId.set(one.id, {
      id: one.id,
      name: one.name,
      kind: one.prompt === undefined ? "run" : "prompt",
      ...(one.prompt === undefined ? {} : { prompt: one.prompt }),
      // A run action names a command in `run`; a name that is not there is the command itself.
      ...(one.run === undefined ? {} : { command: project.config.run?.[one.run] ?? one.run }),
      ...(one.mode ? { mode: one.mode } : {}),
      ...(one.reasoning ? { reasoning: one.reasoning } : {}),
    });
  }
  return [...byId.values()];
}

export function listProjects(db: Db, workspaceId: string): Promise<Project[]> {
  return listRows(db, workspaceId);
}

export function getProject(db: Db, workspaceId: string, id: string): Promise<Project | null> {
  return findProject(db, workspaceId, id);
}

/** The row now, and a promise for the directory (routes drop it; tests await it). */
export async function createProject(
  deps: ProjectDeps,
  input: CreateProjectInput,
  options: SetupOptions = {},
): Promise<{ project: Project; setup: Promise<Project> }> {
  const key = (input.key ?? projectKeyFrom(input.name)).toLowerCase();
  if (!PROJECT_KEY.test(key)) {
    throw PerchError.validation("key must be lowercase letters, digits, and dashes", {
      field: "key",
    });
  }
  if (await findProjectByKey(deps.db, input.workspaceId, key)) {
    throw PerchError.conflict("a project with this key already exists", { key });
  }
  const source = input.source;
  const repoUrl = source.kind === "clone" ? validateRepoUrl(source.repoUrl) : null;
  const auth = source.kind === "clone" ? source.auth : undefined;
  // The deploy key is the workspace's, and so is a connection that is not this person's own.
  let workspaceOnly = auth?.kind === "deploy_key";
  if (auth?.kind === "connection" && repoUrl) {
    // Here rather than when the clone runs: a repository the connection is not for is an answer to
    // whoever asked, not a project left standing in an error.
    const { connectionId } = auth;
    const checked = await deps.connectionGit?.check({
      workspaceId: input.workspaceId,
      userId: input.userId,
      connectionId,
      repoUrl,
    });
    workspaceOnly = checked?.own === false;
  }
  const machine = await chosenMachine(deps, input, workspaceOnly);
  if (source.kind === "template" && !stackById(source.templateId)) {
    throw PerchError.validation(`no such template: ${source.templateId}`, { field: "template" });
  }
  const defaultBranch =
    source.kind === "empty" || source.kind === "template"
      ? source.defaultBranch
      : source.kind === "clone"
        ? source.branch
        : undefined;
  const project = await insertProject(deps.db, {
    workspaceId: input.workspaceId,
    key,
    name: input.name.trim(),
    source: source.kind,
    repoUrl,
    ...(defaultBranch ? { defaultBranch } : {}),
    createdBy: input.userId,
  });
  await deps.bus.publish(
    "project.created",
    { workspaceId: project.workspaceId, projectId: project.id },
    input.by,
  );
  const setup = runSetup(deps, project, source, input.userId, input.by, {
    ...options,
    machine,
  }).catch((error: unknown) => {
    deps.log.error({ err: error, projectId: project.id }, "project setup crashed");
    return project;
  });
  return { project, setup };
}

/**
 * The connected runners a new project may go to without anybody choosing: the workspace's own hosted one
 * first, then the shared one, or the one in this process. Somebody's own machine is not among them,
 * not even for them: their colleagues could open nothing on it, and it is away whenever it sleeps
 * (ADR-0205).
 */
async function workspaceRunners(
  deps: Pick<ProjectDeps, "db" | "registry">,
  workspaceId: string,
): Promise<RunnerLink[]> {
  const out: { link: RunnerLink; own: boolean }[] = [];
  for (const entry of deps.registry.forWorkspace(workspaceId)) {
    const row = await findRunnerByLink(deps.db, entry.link.id);
    if (row?.ownerUserId) continue;
    out.push({ link: entry.link, own: entry.workspaceId !== null });
  }
  return out.sort((a, b) => Number(b.own) - Number(a.own)).map((one) => one.link);
}

/**
 * The machine somebody chose for a new project, when it is one of their own; null for the workspace's
 * runner, which is what they get by choosing nothing.
 */
async function chosenMachine(
  deps: Pick<ProjectDeps, "db" | "registry">,
  input: Pick<CreateProjectInput, "workspaceId" | "userId" | "runnerId">,
  workspaceOnly: boolean,
): Promise<Runner | null> {
  if (!input.runnerId) return null;
  const row = await findRunnerById(deps.db, input.runnerId);
  if (!row || (row.workspaceId !== null && row.workspaceId !== input.workspaceId)) {
    throw PerchError.notFound("runner");
  }
  if (row.ownerUserId === null) return null;
  // It serves its owner and nobody else.
  if (row.ownerUserId !== input.userId) throw PerchError.notFound("runner");
  if (workspaceOnly) {
    throw PerchError.validation(
      "the workspace's credentials are not given to a member's own machine; clone with a connection of your own, or without one to use your machine's git sign-in",
      { field: "runner_id" },
    );
  }
  if (!deps.registry.get(row.id)) {
    throw PerchError.conflict(`${row.name} is offline; connect it, or choose another runner`, {
      reason: "runner_offline",
      runner_id: row.id,
    });
  }
  return row;
}

/** What a project's row says while its runner is on the way. */
const WAITING: Record<StartState, string> = {
  starting: "starting the workspace's runner",
  pulling:
    "downloading the runner image; this happens once for each release, and can take several minutes",
  failed: "the workspace's runner did not start; trying again",
};

/**
 * Setup runs in this process only (pending → setting_up → ready | error, ADR-0069): a restart in
 * the middle left the row there for ever, and every later call refused it with "not ready yet".
 * Run at boot, before anything can ask: what was mid-setup is marked error with the reason, and a
 * person makes the project again (ADR-0165).
 */
export async function resetInterruptedSetups(db: Db): Promise<number> {
  const rows = await db
    .update(projects)
    .set({
      status: "error",
      statusMessage: "setup was interrupted by a restart; create the project again",
      updatedAt: new Date(),
    })
    .where(inArray(projects.status, ["pending", "setting_up"]))
    .returning({ id: projects.id });
  return rows.length;
}

type RunnerSource = RunnerCallParams<"project.setup">["source"];

async function runnerSource(
  deps: ProjectDeps,
  project: Project,
  source: ProjectSourceInput,
  userId: string,
  runnerId: string,
): Promise<RunnerSource> {
  switch (source.kind) {
    // A template is an empty checkout until its files are written into it (task 4.8): git is set
    // up the same way, and the stack arrives on top.
    case "template":
    case "empty":
      return { kind: "empty", defaultBranch: project.defaultBranch };
    case "upload":
      return { kind: "upload" };
    case "clone": {
      const base = { kind: "clone" as const, url: project.repoUrl ?? source.repoUrl };
      const branch = source.branch ? { branch: source.branch } : {};
      if (!source.auth) return { ...base, ...branch };
      if (source.auth.kind === "token") {
        const username = source.auth.username ? { username: source.auth.username } : {};
        return {
          ...base,
          ...branch,
          auth: { kind: "token", token: source.auth.token, ...username },
        };
      }
      if (source.auth.kind === "connection") {
        // Minted here, handed to the runner for this one clone, and never written down.
        if (!deps.connectionGit) {
          throw new Error("this instance cannot clone through a connection");
        }
        const { token, username } = await deps.connectionGit.credential({
          workspaceId: project.workspaceId,
          userId,
          connectionId: source.auth.connectionId,
          repoUrl: base.url,
          runnerId,
        });
        return { ...base, ...branch, auth: { kind: "token", token, username } };
      }
      const privateKey = await decryptDeployKey(deps, project.workspaceId);
      if (!privateKey) {
        throw new Error("this workspace has no deploy key yet; open the deploy key first");
      }
      return { ...base, ...branch, auth: { kind: "ssh", privateKey } };
    }
  }
}

/** What a finished setup writes back: validated config, defaults applied, the checkout facts. */
/**
 * Re-read `.perch/project.json` where the project already is (task 2.18, ADR-0111). The file is
 * the project's own document — it changes with a pull, an edit, or an agent — and before this the
 * only way Perch noticed was to set the project up again, which means re-cloning it.
 */
export async function reloadProjectConfig(
  deps: ProjectDeps,
  project: Project,
  userId: string,
): Promise<Project> {
  const link = await projectRunnerLink(deps, project, userId);
  const raw = await runnerCall(link, "project.config", {
    workspace_id: project.workspaceId,
    user_id: userId,
    project: project.id,
  });
  const result = projectConfigResultSchema.parse(raw);
  const { config, configError, devcontainer, devcontainerError } = readConfigFiles(project, result);
  const notes = devcontainerError ? scrub(devcontainerError).slice(0, 1000) : null;
  const updated =
    (await updateProject(deps.db, project.id, {
      config,
      configError,
      devcontainer,
      defaultEngine: config.engine ?? project.defaultEngine,
      statusMessage: notes,
    })) ?? project;
  await deps.bus.publish(
    "project.updated",
    { workspaceId: project.workspaceId, projectId: project.id, changes: ["config"] },
    { actor: { type: "user", id: userId }, meta: {} },
  );
  return updated;
}

/** What Perch does something with in a devcontainer.json; anything else in one is not looked at. */
const devcontainerSchema = z.object({
  name: z.string().max(200).optional().catch(undefined),
  postCreateCommand: z
    .union([z.string(), z.array(z.string())])
    .optional()
    .catch(undefined),
});

/**
 * The part of a devcontainer.json Perch uses, or null when it is not one. The project's record is
 * the whole workspace's to read, so it holds no more of a file than it needs (ADR-0200); a row
 * written before that is narrowed on its way out by the same rule.
 */
export function devcontainerOf(value: unknown): Record<string, unknown> | null {
  const parsed = devcontainerSchema.safeParse(value);
  if (!parsed.success) return null;
  return Object.fromEntries(Object.entries(parsed.data).filter(([, one]) => one !== undefined));
}

/** The two checked-in files as columns: what setup and reload both do with them. */
function readConfigFiles(
  project: Project,
  result: Pick<ProjectSetupResult, "config" | "configError" | "devcontainer" | "devcontainerError">,
) {
  const parsed = projectConfigSchema.safeParse(result.config ?? {});
  const config = parsed.success ? parsed.data : {};
  const configError = result.configError
    ? result.configError
    : parsed.success
      ? null
      : `.perch/project.json: ${parsed.error.issues
          .map((issue) => `${issue.path.join(".") || "root"}: ${issue.message}`)
          .join("; ")}`;
  const devcontainer = devcontainerOf(result.devcontainer);
  void project;
  return {
    config,
    configError,
    devcontainer,
    ...(result.devcontainerError ? { devcontainerError: result.devcontainerError } : {}),
  };
}

export function applySetupResult(project: Project, result: ProjectSetupResult) {
  const parsed = projectConfigSchema.safeParse(result.config ?? {});
  const config = parsed.success ? parsed.data : {};
  const configError = result.configError
    ? result.configError
    : parsed.success
      ? null
      : `.perch/project.json: ${parsed.error.issues
          .map((issue) => `${issue.path.join(".") || "root"}: ${issue.message}`)
          .join("; ")}`;
  const devcontainer = devcontainerOf(result.devcontainer);
  const notes: string[] = [];
  if (result.devcontainerError) notes.push(result.devcontainerError);
  if (result.postCreate && result.postCreate.exitCode !== 0) {
    const tail = result.postCreate.output.trim().split("\n").slice(-3).join(" ");
    notes.push(`postCreateCommand exited ${result.postCreate.exitCode}${tail ? `: ${tail}` : ""}`);
  }
  return {
    status: "ready" as const,
    statusMessage: notes.length ? scrub(notes.join(" · ")).slice(0, 1000) : null,
    head: result.head,
    defaultBranch: result.defaultBranch ?? project.defaultBranch,
    defaultEngine: config.engine ?? project.defaultEngine,
    config,
    configError,
    devcontainer,
  };
}

/**
 * The port a project made from a stack gets: the stack's own, or the next one that no other project of
 * the workspace names and nothing on the machine has. Two of them could not run side by side
 * otherwise, and in laptop mode Perch itself is on the first (ADR-0209).
 */
async function stackPort(
  deps: Pick<ProjectDeps, "db" | "registry">,
  project: Project,
  first: number,
  link: RunnerLink,
): Promise<number> {
  const neighbours = await listRows(deps.db, project.workspaceId);
  const taken = new Set([
    ...neighbours.map((one) => (one.id === project.id ? undefined : one.config?.preview?.port)),
    ...(deps.registry.get(link.id)?.ports.map((one) => one.port) ?? []),
  ]);
  for (let port = first; port < first + 100; port += 1) {
    if (!taken.has(port) && !deps.registry.isOwnPort(link, port)) return port;
  }
  return first;
}

/**
 * Writes a starter stack into a checkout that was just set up, and reads back the
 * `.perch/project.json` it brought (task 4.8).
 */
async function writeStack(
  deps: Pick<ProjectDeps, "db" | "registry">,
  project: Project,
  templateId: string,
  link: RunnerLink,
  userId: string,
): Promise<ProjectConfigResult> {
  const stack = stackById(templateId);
  if (!stack) throw new Error(`no such template: ${templateId}`);
  for (const file of stackFiles(stack, await stackPort(deps, project, stack.port, link))) {
    await link.call("fs.write", {
      workspace_id: project.workspaceId,
      user_id: userId,
      project: project.id,
      path: validateProjectPath(file.path),
      content: file.content,
      encoding: "utf8",
    });
  }
  const raw = await link.call("project.config", {
    workspace_id: project.workspaceId,
    user_id: userId,
    project: project.id,
  });
  return projectConfigResultSchema.parse(raw);
}

async function runSetup(
  deps: ProjectDeps,
  project: Project,
  source: ProjectSourceInput,
  userId: string,
  by: ActorContext,
  options: SetupOptions & { machine: Runner | null },
): Promise<Project> {
  const publish = (changes: string[]) =>
    deps.bus.publish(
      "project.updated",
      { workspaceId: project.workspaceId, projectId: project.id, changes },
      by,
    );
  const fail = async (message: string) => {
    const row = await updateProject(deps.db, project.id, {
      status: "error",
      statusMessage: scrub(message).slice(0, 1000),
    });
    await publish(["status"]);
    return row;
  };
  const { machine } = options;
  const look = async () =>
    (machine
      ? deps.registry.get(machine.id)?.link
      : (await workspaceRunners(deps, project.workspaceId))[0]) ?? null;
  let state: StartState | null = null;
  const link =
    machine || !deps.registry.hosted
      ? await look()
      : await deps.registry.hosted.until(project.workspaceId, look, {
          waitMs: options.runnerWaitMs ?? RUNNER_WAIT_MS,
          throughDownload: true,
          onState: async (now) => {
            state = now;
            await updateProject(deps.db, project.id, { statusMessage: WAITING[now] });
            await publish(["status"]);
          },
        });
  if (!link) {
    if (machine) return fail(`${machine.name} went offline; create the project again`);
    return fail(
      state === "failed"
        ? "no runner is available for this workspace: the one it has did not start, and the supervisor's log says why"
        : "no runner is available for this workspace; a machine of your own has to be chosen when the project is created",
    );
  }
  const runnerRow = await findRunnerByLink(deps.db, link.id);
  await updateProject(deps.db, project.id, {
    status: "setting_up",
    statusMessage: null,
    runnerId: runnerRow?.id ?? null,
  });
  await publish(["status", "runner_id"]);
  try {
    const params = await runnerSource(deps, project, source, userId, link.id);
    const setup = {
      workspace_id: project.workspaceId,
      user_id: userId,
      project: project.id,
      source: params,
    };
    // As long as a clone and a postCreateCommand can take, not the link's short default.
    const raw = await link.call("project.setup", setup, {
      timeoutMs: callBudget("project.setup", setup),
    });
    const result = projectSetupResultSchema.parse(raw);
    // A starter stack lands on the empty checkout before anything is told the project is ready,
    // and the `.perch/project.json` it brought is read in the same breath: "ready" has to mean the
    // files are there and Perch knows the run commands, or the Preview tab opens on nothing.
    const settled =
      source.kind === "template"
        ? { ...result, ...(await writeStack(deps, project, source.templateId, link, userId)) }
        : result;
    const row = await updateProject(deps.db, project.id, applySetupResult(project, settled));
    await publish(["status", "head", "config"]);
    return row;
  } catch (error) {
    // Deleted meanwhile: what the runner went on writing after its directory was removed goes too.
    if (!(await getProject(deps.db, project.workspaceId, project.id))) {
      const doomed = { workspaceId: project.workspaceId, projectId: project.id, userId };
      const place = await placeOf(deps, runnerRow?.id ?? null);
      if (!(await removeDirectory(deps, link, doomed)) && place) {
        await oweRemoval(deps.db, place, doomed);
      }
      return project;
    }
    return fail(error instanceof Error ? error.message : String(error));
  }
}

/** Paths a client may write: relative, no `..`, no drive letters. */
export function validateProjectPath(path: string): string {
  const normalized = path.replace(/\\/g, "/").replace(/^\.\//, "");
  if (
    !normalized ||
    normalized.startsWith("/") ||
    /^[A-Za-z]:/.test(normalized) ||
    normalized.split("/").some((part) => part === ".." || part === "")
  ) {
    throw PerchError.validation(`invalid path: ${path}`, { field: "file" });
  }
  return normalized;
}

/** Whether a runner has a project's directory: null when it could not say. */
async function holds(link: RunnerLink, project: Project, userId: string): Promise<boolean | null> {
  try {
    const raw = await link.call("fs.stat", {
      workspace_id: project.workspaceId,
      user_id: userId,
      project: project.id,
      path: ".",
    });
    return (raw as { exists?: unknown } | null)?.exists === true;
  } catch (error) {
    // The refusal every file method gives for a project it does not have.
    const said = error instanceof Error ? error.message : "";
    return said.includes("does not exist on this runner") ? false : null;
  }
}

/**
 * The connected runner a project's files are on, or null while it is not connected. A project is bound
 * to its runner (ADR-0205): no other is asked to do anything, only, where the row cannot say which it
 * is, whether it has the directory. That is a project whose runner was removed and made again, or from
 * before a change of PERCH_RUNNER_MODE: the volumes are the same ones.
 */
async function runnerOf(
  deps: Pick<ProjectDeps, "db" | "registry">,
  project: Project,
  userId: string,
): Promise<RunnerLink | null> {
  const { registry } = deps;
  if (project.runnerId) {
    const live = registry.get(project.runnerId);
    if (live) return live.link;
    const row = await findRunnerById(deps.db, project.runnerId);
    if (row && (row.kind !== "hosted" || !registry.hosted || registry.hosted.isCurrent(row))) {
      return null;
    }
  }
  for (const link of await workspaceRunners(deps, project.workspaceId)) {
    const row = await findRunnerByLink(deps.db, link.id);
    // The runner in this process has no row, so a project on it names none.
    if (!row) return link;
    const has = await holds(link, project, userId);
    if (has === null) continue;
    if (!has) {
      throw PerchError.conflict(
        "this project's files were on a machine that is no longer in the workspace",
        { reason: "runner_removed" },
      );
    }
    await updateProject(deps.db, project.id, { runnerId: row.id });
    await registry.events.publish(
      "project.updated",
      { workspaceId: project.workspaceId, projectId: project.id, changes: ["runner_id"] },
      { actor: { type: "system" } },
    );
    return link;
  }
  return null;
}

export type RunnerLinkOptions = {
  /** False for whoever only wants to know what is there: a runner that is not is not started. */
  start?: boolean;
  waitMs?: number;
};

/**
 * The link to call for a project's files (task 1.6): the runner they are on, and no other. A hosted
 * one that has been stopped is started for whoever needs it, and waited for (ADR-0205); anybody's own
 * machine is there or it is not. A project still being set up is a conflict.
 */
export async function projectRunnerLink(
  deps: Pick<ProjectDeps, "db" | "registry">,
  project: Project,
  userId: string,
  options: RunnerLinkOptions = {},
): Promise<RunnerLink> {
  if (project.status !== "ready") {
    throw PerchError.conflict("the project is not ready yet", { status: project.status });
  }
  const look = () => runnerOf(deps, project, userId);
  const here = await look();
  if (here) return here;
  const row = project.runnerId ? await findRunnerById(deps.db, project.runnerId) : null;
  const { hosted } = deps.registry;
  const machine = row && row.kind !== "hosted" ? row : null;
  if (machine || !hosted || options.start === false) {
    throw PerchError.conflict(
      machine
        ? `the project's runner is offline: its files are on ${machine.name}, and nothing can be done with them until that machine is connected`
        : "the project's runner is offline",
      { reason: "runner_offline", ...(row ? { runner_id: row.id } : {}) },
    );
  }
  let state: StartState = "starting";
  const started = await hosted.until(project.workspaceId, look, {
    waitMs: options.waitMs ?? RUNNER_CALL_WAIT_MS,
    onState: (now) => {
      state = now;
    },
  });
  if (started) return started;
  throw PerchError.conflict(STILL_AWAY[state], { reason: "runner_starting", state });
}

/** What somebody is told whose call has waited for as long as one can. */
const STILL_AWAY: Record<StartState, string> = {
  starting:
    "the project's runner is offline, and is still being started; try again in a moment. If it stays so, the supervisor's log says why",
  pulling:
    "the project's runner is offline: its image is being downloaded, which happens once for each release and can take several minutes; try again when that is done",
  failed: "the project's runner is offline and could not be started; the supervisor's log says why",
};

/** Git's own directory, which no upload writes: what is in it is the runner's to keep. */
function isGits(path: string): boolean {
  return path.toLowerCase().split("/")[0] === ".git";
}

/**
 * Writes uploaded files into a ready project on its runner. A refusal names its file and says how
 * many went before it; the one that can be known beforehand is, so that it leaves nothing half done.
 */
export async function uploadProjectFiles(
  deps: ProjectDeps,
  project: Project,
  files: { path: string; content: Uint8Array }[],
  userId: string,
  by: ActorContext,
): Promise<{ written: number }> {
  const link = await projectRunnerLink(deps, project, userId);
  const uploads = files.map((file) => ({
    path: validateProjectPath(file.path),
    content: file.content,
  }));
  const gits = uploads.find((one) => isGits(one.path));
  if (gits) {
    throw new PerchError(
      "policy_violation",
      `${gits.path} is git's own and cannot be uploaded; leave .git out, or clone the repository`,
      { path: gits.path, written: 0 },
    );
  }
  let written = 0;
  try {
    for (const { path, content } of uploads) {
      try {
        await runnerCall(link, "fs.write", {
          workspace_id: project.workspaceId,
          user_id: userId,
          project: project.id,
          path,
          content: Buffer.from(content).toString("base64"),
          encoding: "base64",
        });
      } catch (error) {
        if (!(error instanceof PerchError)) throw error;
        throw new PerchError(error.code, `${path}: ${error.message}`, {
          ...error.details,
          path,
          written,
        });
      }
      written += 1;
    }
  } finally {
    // Also when it stopped half way: what did arrive is in the project.
    if (written > 0) {
      await deps.bus.publish(
        "project.updated",
        { workspaceId: project.workspaceId, projectId: project.id, changes: ["files"] },
        by,
      );
    }
  }
  return { written };
}

/** Where a project's files are, when that is a place that can be away: the runner in this process cannot. */
async function placeOf(
  deps: Pick<ProjectDeps, "db" | "registry">,
  runnerId: string | null,
): Promise<Place | null> {
  const row = runnerId ? await findRunnerByLink(deps.db, runnerId) : null;
  if (row && row.kind !== "hosted") return { machine: row.id };
  // A hosted runner whose row has been removed leaves its volume, and the next one has that.
  return row || deps.registry.hosted ? "hosted" : null;
}

/**
 * Removes the row and the directory on the project's runner. When that runner is away, what it has to
 * remove is written down with the row's removal, and it is asked for it when it is next there
 * (services/removals.ts); a hosted one is started for that. No other runner is asked (ADR-0205).
 */
export async function deleteProject(
  deps: ProjectDeps,
  project: Project,
  userId: string,
  by: ActorContext,
): Promise<boolean> {
  const doomed = { workspaceId: project.workspaceId, projectId: project.id, userId };
  // Where no runner has had it, or none has it any more, there is nothing to remove.
  let had = project.runnerId !== null || project.status === "ready";
  const link = await runnerOf(deps, project, userId).catch(() => {
    had = false;
    return null;
  });
  const gone = link ? await removeDirectory(deps, link, doomed) : !had;
  const place = gone ? null : await placeOf(deps, project.runnerId);
  const removed = await deps.db.transaction(async (tx) => {
    if (!(await deleteRow(tx, project.workspaceId, project.id))) return false;
    if (place) await oweRemoval(tx, place, doomed);
    return true;
  });
  if (!removed) return false;
  if (place === "hosted" && !link) await deps.registry.hosted?.ask(project.workspaceId);
  await deps.bus.publish(
    "project.deleted",
    { workspaceId: project.workspaceId, projectId: project.id },
    by,
  );
  return true;
}

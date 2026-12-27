/**
 * What a project's own files say, kept as they say it (task 2.18, ADR-0111, ADR-0216). They change
 * with a save in the editor, an upload, a pull, an agent, or a command in a terminal: what a person
 * sends through the api is read before that is answered, and of the rest the runner tells
 * (`fs.changed`). Reads of one project take turns, so an older one never has the last word.
 */
import { isDeepStrictEqual } from "node:util";
import type { Unsubscribe } from "@perch/bus";
import type { Project, ProjectConfig } from "@perch/db";
import {
  DEVCONTAINER_FILES,
  PROJECT_CONFIG_FILE,
  PROJECT_FILES,
  projectConfigResultSchema,
  type RunnerLink,
} from "@perch/events";
import type { ActorContext } from "../auth/authorize.ts";
import { findProject, projectById, updateProject } from "../repos/projects.ts";
import { findMembership, listMembers } from "../repos/workspaces.ts";
import type { RegisteredRunner } from "../runners/registry.ts";
import {
  type ProjectDeps,
  postCreateNote,
  projectRunnerLink,
  readConfigFiles,
  scrub,
} from "./projects.ts";
import { runnerCall } from "./runners.ts";

type ConfigDeps = Pick<ProjectDeps, "db" | "bus" | "registry" | "log">;

export type ReloadOptions = {
  by: ActorContext;
  /** Whether somebody has the file itself read: then all of it holds, and not without them. */
  asked: boolean;
  /** False for whoever only looks: a runner that is not there is not started for it. */
  start?: boolean;
};

const reading = new Map<string, Promise<unknown>>();

function inTurn<T>(projectId: string, work: () => Promise<T>): Promise<T> {
  const mine = (reading.get(projectId) ?? Promise.resolve()).then(work, work);
  const settled = mine.catch(() => {});
  reading.set(projectId, settled);
  void settled.then(() => {
    if (reading.get(projectId) === settled) reading.delete(projectId);
  });
  return mine;
}

/** Reads the project's files where they are, and publishes what is new in them. */
export function reloadProjectConfig(
  deps: ConfigDeps,
  project: Project,
  userId: string,
  options: ReloadOptions,
): Promise<Project> {
  return inTurn(project.id, async () => {
    const before = (await findProject(deps.db, project.workspaceId, project.id)) ?? project;
    const { by, asked, ...start } = options;
    const link = await projectRunnerLink(deps, before, userId, start);
    const raw = await runnerCall(link, "project.config", {
      workspace_id: project.workspaceId,
      user_id: userId,
      project: project.id,
    });
    const read = readConfigFiles(projectConfigResultSchema.parse(raw));
    const { config, held } = asked
      ? { config: read.config, held: [] }
      : holding(before, read.config);
    const note = read.devcontainerError ? scrub(read.devcontainerError).slice(0, 1000) : null;
    const patch = {
      config,
      configError:
        read.configError ??
        (held.length > 0
          ? `${PROJECT_CONFIG_FILE}: not in force until somebody has it read again, because it lets more run without asking: ${held.join(", ")}`
          : null),
      devcontainer: read.devcontainer,
      defaultEngine: config.engine ?? before.defaultEngine,
      // What else is said there, of the setup's command for one, is as true as it was.
      statusMessage:
        note ?? (isDevcontainerNote(before.statusMessage) ? null : before.statusMessage),
    };
    const was = Object.fromEntries(
      Object.keys(patch).map((key) => [key, before[key as keyof typeof patch]]),
    );
    if (isDeepStrictEqual(was, patch)) return before;
    const updated = await updateProject(deps.db, project.id, patch);
    await deps.bus.publish(
      "project.updated",
      { workspaceId: project.workspaceId, projectId: project.id, changes: ["config"] },
      by,
    );
    return updated;
  });
}

function isDevcontainerNote(message: string | null): boolean {
  return DEVCONTAINER_FILES.some((path) => message?.startsWith(`${path}: `));
}

/**
 * The file as it holds when nobody asked for it to be read. Which tools run with nobody asked, and
 * whether the project's tests run by themselves after a round, is for a person to widen: the file is
 * in reach of the agents it speaks of. `held` is what waits for one; anything narrower holds at once.
 */
function holding(
  before: Project,
  config: ProjectConfig,
): { config: ProjectConfig; held: string[] } {
  const { unattended, testLoop, ...others } = config.background ?? {};
  const allowed = new Set(before.config.background?.unattended);
  const added = unattended?.filter((name) => !allowed.has(name)) ?? [];
  const starts = loops(config) && !loops(before.config);
  if (added.length === 0 && !starts) return { config, held: [] };
  return {
    config: {
      ...config,
      background: {
        ...others,
        ...(unattended ? { unattended: unattended.filter((name) => allowed.has(name)) } : {}),
        ...(testLoop && !starts ? { testLoop } : {}),
      },
    },
    held: [...added, ...(starts ? ["testLoop"] : [])],
  };
}

function loops({ background }: ProjectConfig): boolean {
  return background?.testLoop !== undefined && background.testLoop.enabled !== false;
}

/**
 * After a person has written files of a project through the api. An uploaded project's setup ran before
 * there was anything in it, so its devcontainer's command runs after the upload that brings the file,
 * and nobody's request waits for that.
 */
export async function afterWriting(
  deps: ConfigDeps,
  project: Project,
  write: { paths: readonly string[]; upload?: boolean; userId: string; by: ActorContext },
): Promise<void> {
  const paths = write.paths.filter((path) => PROJECT_FILES.includes(path));
  if (paths.length === 0) return;
  try {
    const now = await reloadProjectConfig(deps, project, write.userId, {
      by: write.by,
      asked: paths.includes(PROJECT_CONFIG_FILE),
    });
    const brought = paths.some((path) => path !== PROJECT_CONFIG_FILE);
    if (write.upload && project.source === "upload" && brought && now.devcontainer) {
      void runPostCreate(deps, now, write.userId, write.by).catch((error: unknown) => {
        deps.log.warn({ err: error, projectId: project.id }, "postCreateCommand was not run");
      });
    }
  } catch (error) {
    // The files are written all the same; the runner says when they can be read.
    deps.log.warn({ err: error, projectId: project.id }, "a project's files were not read again");
  }
}

/** What an upload's command may take, as long as in a setup, and room to answer. */
const POST_CREATE_MS = 630_000;

async function runPostCreate(
  deps: ConfigDeps,
  project: Project,
  userId: string,
  by: ActorContext,
): Promise<void> {
  const ran = async (): Promise<string | null | undefined> => {
    const link = await projectRunnerLink(deps, project, userId);
    const raw = await runnerCall(
      link,
      "project.config",
      {
        workspace_id: project.workspaceId,
        user_id: userId,
        project: project.id,
        postCreate: true,
      },
      { timeoutMs: POST_CREATE_MS },
    );
    const { postCreate } = projectConfigResultSchema.parse(raw);
    return postCreate && postCreateNote(postCreate);
  };
  // The runner went away, for one: what the project needs may not be there, and nobody waits to hear it.
  const note = await ran().catch(
    (error: unknown) =>
      `postCreateCommand did not finish: ${error instanceof Error ? error.message : String(error)}`,
  );
  if (note === undefined) return;
  await updateProject(deps.db, project.id, {
    statusMessage: note ? scrub(note).slice(0, 1000) : null,
  });
  await deps.bus.publish(
    "project.updated",
    { workspaceId: project.workspaceId, projectId: project.id, changes: ["files", "status"] },
    by,
  );
}

/** Reads a project's files again whenever its runner says that one of them has changed. */
export function watchProjectFiles(deps: ConfigDeps): Unsubscribe {
  return deps.registry.onNotification((runner, said) => {
    if (said.method !== "fs.changed") return;
    if (!said.params.paths.some((path) => PROJECT_FILES.includes(path))) return;
    const projectId = said.params.project;
    void readFor(deps, runner, projectId).catch((error: unknown) => {
      deps.log.warn({ err: error, projectId }, "a project's files were not read again");
    });
  });
}

async function readFor(deps: ConfigDeps, runner: RegisteredRunner, id: string): Promise<void> {
  const project = await projectById(deps.db, id);
  // One that is being set up is read when that is done.
  if (project?.status !== "ready" || !isOn(project, runner.link)) return;
  if (runner.workspaceId !== null && runner.workspaceId !== project.workspaceId) return;
  const userId = runner.ownerUserId ?? (await someMember(deps, project));
  if (!userId) return;
  await reloadProjectConfig(deps, project, userId, {
    by: { actor: { type: "system" }, meta: {} },
    asked: false,
    start: false,
  });
}

function isOn(project: Project, link: RunnerLink): boolean {
  return project.runnerId === null || project.runnerId === link.id;
}

/** Who a file everybody in the workspace may read is read as: whoever made the project, or an owner. */
async function someMember(deps: ConfigDeps, project: Project): Promise<string | null> {
  const { workspaceId, createdBy } = project;
  if (createdBy && (await findMembership(deps.db, workspaceId, createdBy))) return createdBy;
  const members = await listMembers(deps.db, workspaceId);
  return members.find(({ membership }) => membership.role === "owner")?.user.id ?? null;
}

/**
 * Projects on a runner (spec §5.1, task 1.4, ADR-0069): each project is a directory at
 * <projects root>/<workspace id>/<project id>, created empty, cloned (a token through git's credential
 * helper, or the workspace deploy key through GIT_SSH_COMMAND; neither touches the command line or a
 * log), or filled by uploads. After setup the runner reads back .perch/project.json and
 * devcontainer.json (JSONC) and runs the devcontainer's postCreateCommand.
 */
import { existsSync, lstatSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { platform } from "node:os";
import { isAbsolute, join, normalize, relative, resolve, sep } from "node:path";
import {
  JSON_RPC_ERRORS,
  type ProjectConfigResult,
  type ProjectSetupResult,
  type RunnerRequestParams,
  RunnerRpcError,
} from "@perch/events";
import { simpleGit } from "simple-git";
import { childEnv } from "./env.ts";
import { killTree, shell } from "./exec.ts";
import { readRegularFile } from "./files.ts";
import {
  assertCredentialTransport,
  gitAuth,
  type RemoteOrigin,
  recordOrigin,
  remoteOrigin,
  runnerStateDir,
} from "./git-auth.ts";
import {
  asUser,
  asUserFs,
  asUserGit,
  CREDENTIALED_GIT,
  closeProjectDir,
  isolation,
  openProjectDir,
  prepareProjectDir,
  prepareWorkspaceDir,
  type RunAs,
  userTempDir,
} from "./identity.ts";
import { collectOutputs } from "./output.ts";
import { realish } from "./paths.ts";

export type ProjectsOptions = {
  /** Where projects live; PERCH_PROJECTS_DIR, else /data/projects (the runner image). */
  root: string;
  /** postCreateCommand budget. */
  postCreateTimeoutMs?: number;
  /** git clone budget. */
  cloneTimeoutMs?: number;
  /** How often to look whether the files Perch reads have changed (ProjectWatch); 0 is never. */
  watchIntervalMs?: number;
};

/**
 * Host variables git must not inherit on a runner: askpass, editor, pager, proxy, and ssh overrides
 * would let the host inject a program into a git call, and GIT_CONFIG* would override the
 * credential helper below (the same list simple-git refuses to pass through).
 */
const STRIPPED_GIT_ENV =
  /^(EDITOR|VISUAL|PAGER|PREFIX|GIT_ASKPASS|SSH_ASKPASS|GIT_SSH|GIT_SSH_COMMAND|GIT_CONFIG.*|GIT_DIR|GIT_WORK_TREE|GIT_EDITOR|GIT_SEQUENCE_EDITOR|GIT_EXEC_PATH|GIT_EXTERNAL_DIFF|GIT_PAGER|GIT_PROXY_COMMAND|GIT_TEMPLATE_DIR)$/;

export function cloneEnv(
  base: Record<string, string | undefined>,
  extra: Record<string, string>,
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(childEnv(base))) {
    if (!STRIPPED_GIT_ENV.test(key)) env[key] = value;
  }
  return { ...env, GIT_TERMINAL_PROMPT: "0", ...extra };
}

/** Credentials embedded in a URL (https://user:token@host/…) must never reach a log or an error. */
export function scrubUrl(text: string): string {
  return text.replace(/(\w+:\/\/)[^/@\s]+@/g, "$1***@");
}

/**
 * Runs git with an explicit environment, as `user` (a member, nobody, or `CREDENTIALED_GIT` when it
 * holds a credential; ADR-0171); throws on a non-zero exit. Returns what git said, both streams
 * scrubbed and trimmed, for a person to read; `raw` returns stdout exactly as git wrote it, for a
 * caller that reads data out of it (a diff's last blank line and its URLs are part of the diff).
 * With `max`, no more than that many characters are kept, and one more that says there were more.
 */
export async function runGit(
  args: string[],
  options: {
    cwd: string;
    env: Record<string, string>;
    timeoutMs: number;
    user: RunAs;
    raw?: boolean;
    max?: number;
  },
): Promise<string> {
  // A workspace's repositories are its members' together (ADR-0171): see Isolation.git.
  const safe = isolation() ? ["-c", "safe.directory=*"] : [];
  const run = asUser(options.user, ["git", ...safe, ...args], options.env, options.cwd);
  const { env } = run;
  const given = { cwd: options.cwd, stdin: "ignore" } as const;
  let proc: Bun.Subprocess;
  let said: [Promise<string>, Promise<string>];
  if (options.max === undefined) {
    const all = Bun.spawn(run.argv, { ...given, env, stdout: "pipe", stderr: "pipe" });
    proc = all;
    said = [new Response(all.stdout).text(), new Response(all.stderr).text()];
  } else {
    const some = collectOutputs(options.max, (stdout, stderr) =>
      Bun.spawn(run.argv, { ...given, env, stdout, stderr }),
    );
    proc = some.proc;
    said = [some.out.text, some.err.text];
  }
  const timer = setTimeout(() => proc.kill(), options.timeoutMs);
  const [stdout, stderr, exitCode] = await Promise.all([...said, proc.exited]);
  clearTimeout(timer);
  // What `-c` is given is a setting, not what git was asked to do.
  const verb =
    args.find((arg, i) => !arg.startsWith("-") && args[i - 1] !== "-c" && arg !== "clone") ??
    args[0];
  if (exitCode !== 0) {
    const detail = scrubUrl(stderr.trim().split("\n").slice(-3).join(" ")) || `exit ${exitCode}`;
    throw new Error(`git ${args.includes("clone") ? "clone" : verb} failed: ${detail}`);
  }
  return options.raw ? stdout : scrubUrl(`${stdout}${stderr}`.trim());
}

export function projectsRoot(env: Record<string, string | undefined> = process.env): string {
  return env.PERCH_PROJECTS_DIR ?? "/data/projects";
}

export function projectDir(root: string, workspaceId: string, projectId: string): string {
  return join(root, workspaceId, projectId);
}

/** Where a project's worktrees live: one directory beside the project's own. */
export function worktreesDir(dir: string): string {
  return `${dir}.worktrees`;
}

/**
 * A path inside a project, refusing anything that escapes it — as written, and as it resolves on
 * disk: a symlink inside the project that points outside it is followed no further than the
 * project's edge, and a caller that says so gets no symlink at all on the way (ADR-0164).
 */
export function resolveInside(
  dir: string,
  relativePath: string,
  options: { throughSymlinks?: boolean } = {},
): string {
  const target = resolve(dir, normalize(relativePath));
  const rel = relative(dir, target);
  const insideAsWritten =
    rel === "" || (!rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel));
  if (!insideAsWritten) throw new Error(`path escapes the project: ${relativePath}`);
  const realDir = realish(dir);
  const realTarget = realish(target);
  const realRel = relative(realDir, realTarget);
  const insideOnDisk =
    realRel === "" || (!realRel.startsWith(`..${sep}`) && realRel !== ".." && !isAbsolute(realRel));
  if (!insideOnDisk) throw new Error(`path escapes the project through a link: ${relativePath}`);
  if (options.throughSymlinks === false && realTarget !== resolve(realDir, rel)) {
    throw new Error(`path goes through a link: ${relativePath}`);
  }
  return target;
}

type Setup = RunnerRequestParams<"project.setup">;

export { gitAuth } from "./git-auth.ts";

function parseJson(text: string, jsonc: boolean): { value: unknown } | { error: string } {
  try {
    return { value: jsonc ? Bun.JSONC.parse(text) : JSON.parse(text) };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}

/** The largest .perch/project.json or devcontainer.json that is read; a real one is a few lines. */
const MAX_CONFIG_BYTES = 256 * 1024;

type ConfigFile = { path: string } & ({ text: string } | { error: string });

/**
 * The first of `candidates` (paths in the project) that is there, read as a file of the project's
 * own (ADR-0200). What is in it ends up in the project's record, which the whole workspace reads,
 * so "the member could have opened it" is not enough: a link out of the project is refused, and so
 * is anything that is not a file or is too large to be a config, each with its reason. Null when
 * none is there.
 */
function readConfigFile(dir: string, candidates: string[], user: RunAs): ConfigFile | null {
  return asUserFs(user, () => {
    for (const path of candidates) {
      try {
        // The link itself, when it is one: a link that leads nowhere is worth saying too.
        if (!lstatSync(join(dir, path), { throwIfNoEntry: false })) continue;
        const { bytes, size } = readRegularFile(resolveInside(dir, path), {
          maxBytes: MAX_CONFIG_BYTES,
          inside: dir,
          name: path,
        });
        if (size > MAX_CONFIG_BYTES) {
          return { path, error: `it is larger than ${MAX_CONFIG_BYTES / 1024} KB` };
        }
        return { path, text: bytes.toString("utf8") };
      } catch (error) {
        const code = (error as { code?: unknown } | null)?.code;
        // `.perch` or `.devcontainer` is itself a file: then there is no config in it.
        if (code === "ENOTDIR") continue;
        if (typeof code === "string") return { path, error: `it could not be read (${code})` };
        return { path, error: error instanceof Error ? error.message : String(error) };
      }
    }
    return null;
  });
}

/**
 * .perch/project.json (JSON) and .devcontainer/devcontainer.json or .devcontainer.json (JSONC), read
 * with `user`'s filesystem credentials (ADR-0171) and only from inside the project (ADR-0200).
 */
export async function readProjectFiles(
  dir: string,
  user: RunAs = null,
): Promise<
  Pick<ProjectSetupResult, "config" | "configError" | "devcontainer" | "devcontainerError">
> {
  const out: Pick<
    ProjectSetupResult,
    "config" | "configError" | "devcontainer" | "devcontainerError"
  > = { config: null, devcontainer: null };
  const config = readConfigFile(dir, [".perch/project.json"], user);
  if (config) {
    const parsed = "error" in config ? config : parseJson(config.text, false);
    if ("error" in parsed) out.configError = `${config.path}: ${parsed.error}`;
    else out.config = parsed.value;
  }
  const devcontainer = readConfigFile(
    dir,
    [".devcontainer/devcontainer.json", ".devcontainer.json"],
    user,
  );
  if (devcontainer) {
    const parsed = "error" in devcontainer ? devcontainer : parseJson(devcontainer.text, true);
    if ("error" in parsed) out.devcontainerError = `${devcontainer.path}: ${parsed.error}`;
    else out.devcontainer = parsed.value;
  }
  return out;
}

function postCreateCommandOf(devcontainer: unknown): string | null {
  if (typeof devcontainer !== "object" || devcontainer === null) return null;
  const value = (devcontainer as Record<string, unknown>).postCreateCommand;
  if (typeof value === "string" && value.trim()) return value;
  if (Array.isArray(value) && value.every((v) => typeof v === "string")) {
    return value.map((v: string) => (/\s/.test(v) ? JSON.stringify(v) : v)).join(" ");
  }
  return null;
}

const OUTPUT_LIMIT = 64 * 1024;

/**
 * The devcontainer's command, with a budget that covers all of it: on a timeout the whole tree goes,
 * as `exec`'s does, since a child left holding the pipe would keep the setup waiting on it.
 */
export async function runPostCreate(
  dir: string,
  command: string,
  timeoutMs: number,
  user: RunAs = null,
): Promise<{ command: string; exitCode: number; output: string }> {
  // A devcontainer's command is written for a POSIX shell, on Windows too, where Git brings one.
  const { argv, group } =
    platform() === "win32" ? { argv: ["sh", "-c", command], group: false } : shell(command);
  const run = asUser(user, argv, childEnv(process.env, { CI: "1", PERCH: "1" }), dir);
  const { proc, out, err } = collectOutputs(OUTPUT_LIMIT, (stdout, stderr) =>
    Bun.spawn(run.argv, { cwd: dir, stdin: "ignore", stdout, stderr, env: run.env }),
  );
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    killTree(proc, group);
    out.stop();
    err.stop();
  }, timeoutMs);
  const [stdout, stderr, exitCode] = await Promise.all([out.text, err.text, proc.exited]);
  clearTimeout(timer);
  const output = `${stdout}${stderr ? `\n${stderr}` : ""}`;
  const shown = output.length > OUTPUT_LIMIT ? `${output.slice(0, OUTPUT_LIMIT)}\n…` : output;
  return {
    command,
    exitCode,
    output: timedOut ? `${shown}\n(stopped after ${Math.round(timeoutMs / 1000)} s)` : shown,
  };
}

/**
 * A project's checked-in files, re-read where the project already is (task 2.18): this is the api
 * asking what `.perch/project.json` says now. Nothing about the checkout is touched, unless the
 * devcontainer's command is asked for, which an uploaded project can only have after its upload.
 */
export async function projectConfig(
  options: ProjectsOptions,
  params: Omit<RunnerRequestParams<"project.config">, "cap">,
): Promise<ProjectConfigResult> {
  const dir = projectDir(options.root, params.workspace_id, params.project);
  if (!existsSync(dir)) {
    throw new RunnerRpcError(JSON_RPC_ERRORS.invalidParams, "the project is not on this runner");
  }
  const files = await readProjectFiles(dir, params.user_id);
  const command = params.postCreate ? postCreateCommandOf(files.devcontainer) : null;
  if (!command) return files;
  const budget = options.postCreateTimeoutMs ?? 600_000;
  return { ...files, postCreate: await runPostCreate(dir, command, budget, params.user_id) };
}

/** simple-git in a directory, as `user` (ADR-0171). */
function gitIn(dir: string, user: RunAs) {
  const run = asUserGit(user, cloneEnv(process.env, {}), dir);
  return simpleGit({ baseDir: dir, ...run.options }).env(run.env);
}

export async function setupProject(
  options: ProjectsOptions,
  params: Setup,
): Promise<ProjectSetupResult> {
  const dir = projectDir(options.root, params.workspace_id, params.project);
  prepareWorkspaceDir(join(options.root, params.workspace_id));
  if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
  rmSync(worktreesDir(dir), { recursive: true, force: true });
  // Made here, before anything is put in it: on a hosted runner it is the workspace's, setgid and
  // group-writable, whoever fills it (ADR-0171).
  prepareProjectDir(dir);
  const shared = isolation() !== null;
  const source = params.source;
  // Where the clone came from, recorded once it has: a later credentialed push must go there.
  let cloned: RemoteOrigin | null = null;
  if (source.kind === "clone") {
    let keyDir: string | null = null;
    // A clone that holds a credential runs as the account nothing else runs as, so neither the
    // token in git's environment nor the key file is readable by the member's own processes. What it
    // brings is the member's all the same, once git is done (ADR-0216).
    const who: RunAs = source.auth ? CREDENTIALED_GIT : params.user_id;
    try {
      let keyFile: string | undefined;
      if (source.auth?.kind === "ssh") {
        const key = source.auth.privateKey;
        keyDir = userTempDir(who, "perch-key-", {
          id: { content: key.endsWith("\n") ? key : `${key}\n`, mode: 0o600 },
        });
        keyFile = join(keyDir, "id");
      }
      // A credential goes only over its own transport, to the host the URL names, and git holding
      // it runs no hook and asks no helper but Perch's, which answers for that host only (ADR-0171).
      let origin: RemoteOrigin | null = remoteOrigin(source.url);
      if (source.auth) origin = assertCredentialTransport(source.auth, origin);
      cloned = origin;
      const auth = gitAuth(source.auth, keyFile, origin ?? undefined);
      // git is spawned directly: the credential helper and the ssh command are ours, the environment
      // is explicit, and no URL or token is ever placed on the command line by this code.
      const args = [
        ...auth.config.flatMap((entry) => ["-c", entry]),
        "clone",
        ...(shared ? ["--config", "core.sharedRepository=group"] : []),
        ...(source.branch ? ["--branch", source.branch] : []),
        "--",
        source.url,
        dir,
      ];
      if (source.auth) closeProjectDir(dir);
      await runGit(args, {
        cwd: join(options.root, params.workspace_id),
        env: cloneEnv(process.env, auth.env),
        timeoutMs: options.cloneTimeoutMs ?? 600_000,
        user: who,
      });
      if (source.auth) await openProjectDir(dir, params.user_id);
    } catch (error) {
      rmSync(dir, { recursive: true, force: true });
      throw error;
    } finally {
      const scratch = keyDir;
      if (scratch) asUserFs(who, () => rmSync(scratch, { recursive: true, force: true }));
    }
  } else {
    await gitIn(dir, params.user_id).init([
      "--initial-branch",
      source.kind === "empty" ? (source.defaultBranch ?? "main") : "main",
      ...(shared ? ["--shared=group"] : []),
    ]);
  }
  if (cloned)
    recordOrigin(runnerStateDir(options.root), params.workspace_id, params.project, cloned);
  const git = gitIn(dir, params.user_id);
  let head: string | null = null;
  let defaultBranch: string | null = null;
  try {
    head = (await git.revparse(["HEAD"])).trim() || null;
  } catch {
    // An empty repository has no HEAD yet.
  }
  try {
    // symbolic-ref works on an unborn branch too (an empty project has no commit yet).
    defaultBranch = (await git.raw(["symbolic-ref", "--short", "HEAD"])).trim() || null;
  } catch {
    defaultBranch = null; // detached HEAD
  }
  const files = await readProjectFiles(dir, params.user_id);
  const result: ProjectSetupResult = { path: dir, defaultBranch, head, ...files };
  const command = postCreateCommandOf(files.devcontainer);
  if (command && params.postCreate !== false && source.kind !== "empty") {
    result.postCreate = await runPostCreate(
      dir,
      command,
      options.postCreateTimeoutMs ?? 600_000,
      params.user_id,
    );
  }
  return result;
}

export async function removeProject(
  options: ProjectsOptions,
  params: RunnerRequestParams<"project.remove">,
): Promise<{ removed: boolean }> {
  const dir = projectDir(options.root, params.workspace_id, params.project);
  if (!existsSync(dir)) return { removed: false };
  // What ran in it has just ended, and Windows lets go of a directory a moment later.
  const all = { recursive: true, force: true, maxRetries: 5, retryDelay: 100 };
  // Its worktrees sit beside it and are its files too: nothing else ever removes them.
  rmSync(worktreesDir(dir), all);
  rmSync(dir, all);
  return { removed: true };
}

export async function writeProjectFile(
  options: ProjectsOptions,
  params: RunnerRequestParams<"fs.write">,
): Promise<{ bytes: number }> {
  const dir = projectDir(options.root, params.workspace_id, params.project);
  if (!existsSync(dir)) throw new Error("project directory does not exist on this runner");
  const bytes =
    params.encoding === "base64"
      ? Buffer.from(params.content, "base64")
      : Buffer.from(params.content, "utf8");
  asUserFs(params.user_id, () => {
    const target = resolveInside(dir, params.path);
    mkdirSync(join(target, ".."), { recursive: true });
    writeFileSync(target, bytes);
  });
  return { bytes: bytes.length };
}

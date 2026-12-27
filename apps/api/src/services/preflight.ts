/**
 * Preflight before push (spec §5.6 "Preflight before push: run test/lint/build from project.json,
 * then an agent visual smoke over the configured routes (screenshot each, fail on console errors)
 * → checklist card; configurable warn or block"; task 3.21).
 *
 * Two halves. The first is the project's own commands, which is what CI would have said in ten
 * minutes' time. The second is the half a test suite cannot do: open each of the project's routes
 * in a browser and look at it — a page that throws on load passes every unit test ever written.
 *
 * What comes back is a checklist, not a log. A row per thing checked, and for the ones that failed,
 * the reason and nothing else: preflight is read at the moment somebody is trying to push.
 *
 * Every push Perch makes goes through `gate`: the Git panel's two buttons, an agent bot's pull
 * request, and the answer to a review (ADR-0203).
 */
import type { Project } from "@perch/db";
import {
  execResultSchema,
  gitStatusResultSchema,
  type RunnerLink,
  screenshotResultSchema,
  worktreeCreateResultSchema,
} from "@perch/events";
import type { Logger } from "pino";
import { PerchError } from "../errors.ts";
import type { RunnerRegistry } from "../runners/registry.ts";
import { runnerCall } from "./runners.ts";

export type PreflightVerdict = "off" | "warn" | "block";

export type PreflightRow = {
  name: string;
  kind: "command" | "route";
  ok: boolean;
  detail?: string;
  /** The picture of a route, when one was taken and somewhere was found to keep it. */
  png?: string;
};

export type PreflightResult = {
  verdict: Exclude<PreflightVerdict, "off">;
  passed: boolean;
  rows: PreflightRow[];
};

export type PreflightDeps = {
  log: Logger;
  /** Which ports are serving, which is how the project's preview is found. */
  registry: Pick<RunnerRegistry, "forWorkspace">;
  /** How long each of the project's own commands gets. */
  commandTimeoutMs?: number;
};

/** The commands preflight runs, in the order a person would: fast ones first. */
const COMMANDS = ["lint", "test", "build"] as const;
/**
 * Requests the browser makes on its own behalf, which the page never asked for. A project with no
 * favicon is every project on its first afternoon, and refusing a push over one would teach people
 * to turn preflight off.
 */
const UNASKED = /\/(favicon\.(ico|png|svg)|apple-touch-icon(-precomposed)?\.png)(\?|$)/i;
const COMMAND_TIMEOUT_MS = 10 * 60_000;
const TAIL = 2_000;

/** What the project says to do about a failure; absent is off. */
export function preflightVerdict(project: Project): PreflightVerdict {
  return project.config.preview?.preflight ?? "off";
}

/** A row as an answer carries it: the picture stays on the server's side of this. */
export function bareRow(row: PreflightRow): Omit<PreflightRow, "png"> {
  const { png: _picture, ...rest } = row;
  return rest;
}

/** The rows that did not pass, by name: what fits on a card and in an error. */
export function whatFailed(result: PreflightResult): string {
  return result.rows
    .filter((one) => !one.ok)
    .map((one) => one.name)
    .join("; ");
}

type Run = {
  project: Project;
  link: RunnerLink;
  userId: string;
  /** The dev server's port, when one is up. Without it the routes are not looked at. */
  port?: number | undefined;
};

/** Where a branch's files are: what the project has checked out, a worktree, or nowhere. */
type Place = { kind: "project" } | { kind: "worktree"; path: string } | { kind: "nowhere" };

export class PreflightService {
  constructor(private readonly deps: PreflightDeps) {}

  /**
   * What stands between a branch and its push (spec §5.6 "configurable warn or block"): null when
   * the project asks for nothing, the checklist when the push may go, and a 409 with the checklist
   * when the project blocks on what was found. The branch is judged by its own files, wherever
   * they are checked out.
   */
  async gate(input: Omit<Run, "port"> & { branch: string }): Promise<PreflightResult | null> {
    if (preflightVerdict(input.project) === "off") return null;
    const result = await this.run({ ...input, port: this.portOf(input.project) });
    if (result.passed || result.verdict !== "block") return result;
    // Not a new error code: §7.8's set is the set, and a push the project's own state refuses is a
    // conflict with that state.
    throw new PerchError(
      "conflict",
      `preflight found something, and this project blocks a push on that: ${whatFailed(result)}`,
      { preflight: result.rows.map(bareRow) },
      409,
    );
  }

  /** The port this project's preview is on, when something is serving it. */
  private portOf(project: Project): number | undefined {
    const configured = project.config.preview?.port;
    const up = this.deps.registry
      .forWorkspace(project.workspaceId)
      .some((runner) => runner.ports.some((one) => one.port === configured));
    return up ? configured : undefined;
  }

  /**
   * Run it, on what the project has checked out or on a branch's own files. A project with no
   * commands and no routes passes a preflight of nothing, which is the honest answer — it has not
   * told us what "ready" means.
   */
  async run(input: Run & { branch?: string | undefined }): Promise<PreflightResult> {
    const verdict = preflightVerdict(input.project);
    const { run, preview } = input.project.config;
    const rows: PreflightRow[] = [];
    if (COMMANDS.some((key) => run?.[key]) || preview?.routes?.length) {
      const place = await this.placeOf(input);
      if (place.kind === "nowhere") {
        rows.push({
          name: "the branch",
          kind: "command",
          ok: false,
          detail: `${input.branch} is checked out nowhere on this runner, so there is nothing to run its checks on; switch the project to it first`,
        });
      } else {
        const cwd = place.kind === "worktree" ? place.path : undefined;
        rows.push(...(await this.commands(input, cwd)), ...(await this.routes(input, cwd)));
      }
    }
    return {
      verdict: verdict === "off" ? "warn" : verdict,
      passed: rows.every((one) => one.ok),
      rows,
    };
  }

  private async placeOf(input: Run & { branch?: string | undefined }): Promise<Place> {
    const { project, link, branch } = input;
    if (!branch) return { kind: "project" };
    const base = {
      workspace_id: project.workspaceId,
      user_id: input.userId,
      project: project.id,
    };
    const branchAt = async (worktree?: string) => {
      const raw = await runnerCall(link, "git.status", {
        ...base,
        ...(worktree ? { worktree } : {}),
      });
      return gitStatusResultSchema.parse(raw).branch;
    };
    if ((await branchAt()) === branch) return { kind: "project" };
    // Asked about before it is asked for: `worktree.create` would make one that is not there.
    const there = await branchAt(branch).catch(() => null);
    if (there !== branch) return { kind: "nowhere" };
    const raw = await runnerCall(link, "worktree.create", { ...base, branch });
    return { kind: "worktree", path: worktreeCreateResultSchema.parse(raw).path };
  }

  /** The project's own lint, test and build — whichever of them it has. */
  private async commands(input: Run, cwd: string | undefined): Promise<PreflightRow[]> {
    const run = input.project.config.run ?? {};
    const rows: PreflightRow[] = [];
    for (const key of COMMANDS) {
      const command = run[key];
      if (!command) continue;
      try {
        const raw = await runnerCall(input.link, "exec", {
          workspace_id: input.project.workspaceId,
          user_id: input.userId,
          ...(cwd ? { cwd } : { project: input.project.id }),
          command,
          timeout: this.deps.commandTimeoutMs ?? COMMAND_TIMEOUT_MS,
        });
        const result = execResultSchema.parse(raw);
        const ok = (result.exitCode ?? 1) === 0;
        rows.push({
          name: `${key}: ${command}`,
          kind: "command",
          ok,
          ...(ok ? {} : { detail: tail(`${result.stdout}\n${result.stderr}`) }),
        });
      } catch (error) {
        // A command that could not be run is not a command that passed.
        rows.push({
          name: `${key}: ${command}`,
          kind: "command",
          ok: false,
          detail: error instanceof Error ? error.message : String(error),
        });
      }
    }
    return rows;
  }

  /**
   * Each configured route, opened in the runner's own browser. A console error or a request that
   * did not come back is a failure: both are things a person would have noticed and a suite does
   * not. The preview serves the project's own directory, so for a branch in a worktree there is
   * nothing to look at, and the checklist says that rather than judge it by somebody else's files.
   */
  private async routes(input: Run, cwd: string | undefined): Promise<PreflightRow[]> {
    const routes = input.project.config.preview?.routes ?? [];
    if (routes.length === 0) return [];
    if (cwd) {
      return [
        {
          name: "the preview",
          kind: "route",
          ok: true,
          detail:
            "not looked at: the preview shows the project's own directory, and this branch is in one of its own",
        },
      ];
    }
    if (!input.port) {
      return [
        {
          name: "the preview",
          kind: "route",
          ok: false,
          detail: "nothing is serving this project's preview, so its routes were not looked at",
        },
      ];
    }

    const rows: PreflightRow[] = [];
    for (const route of routes.slice(0, 20)) {
      try {
        const raw = await runnerCall(input.link, "preview.screenshot", {
          workspace_id: input.project.workspaceId,
          user_id: input.userId,
          port: input.port,
          path: route,
        });
        const seen = screenshotResultSchema.parse(raw);
        const errors = (seen.console ?? []).filter((one) => one.level === "error");
        const failed = (seen.failed ?? []).filter((one) => !UNASKED.test(one.url));
        const why = [
          ...errors.map((one) => one.text),
          ...failed.map((one) => `${one.status} ${one.url}`),
        ];
        rows.push({
          name: route,
          kind: "route",
          ok: why.length === 0,
          png: seen.png,
          ...(why.length === 0 ? {} : { detail: tail(why.join("\n")) }),
        });
      } catch (error) {
        rows.push({
          name: route,
          kind: "route",
          ok: false,
          detail: error instanceof Error ? error.message : String(error),
        });
      }
    }
    return rows;
  }
}

function tail(text: string, max = TAIL): string {
  const trimmed = text.trim();
  return trimmed.length <= max ? trimmed : `…${trimmed.slice(trimmed.length - max)}`;
}

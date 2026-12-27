/**
 * Spec bots, synced from a project's repository (spec §5.3 "hot-reload on push"; task 3.1).
 *
 * The repository is the source of truth for what a bot is. A sync reads `bots/<handle>/` on the
 * project's runner, turns each directory into a bot, and makes the workspace's bots match: new
 * directories become bots, changed ones are rewritten, and one whose directory is gone is switched
 * off. What people gave a bot stays theirs (ADR-0212): the channels it is in, a switch they turned
 * off, a brain they chose. So does the bot itself, until somebody deletes it. A bot made in the Forge
 * is never touched — this service only ever looks at rows that name this project.
 *
 * Everything is read before anything is written. A read that failed says nothing about what is in the
 * repository, so whatever it was about stays as it is. Neither does another branch than the project's
 * default one say that a bot is gone: somebody may try a bot on it, and switches none off with it.
 *
 * A directory that does not make a bot is not a reason to lose the rest: the error is kept on the
 * row, the bot is paused, and every other bot in the repository still syncs.
 */

import {
  botDirOf,
  parseSpecBot,
  SPEC_BOT_FILE,
  SPEC_BOTS_DIR,
  SPEC_CODE_FILE,
  SPEC_PERSONA_FILE,
  SPEC_SKILLS_DIR,
  type SpecBot,
  SpecBotError,
  type SpecBotFiles,
} from "@perch/bots/spec";
import type { Bus } from "@perch/bus";
import type { Bot, Db, NewBot, Project } from "@perch/db";
import { errorText } from "@perch/db";
import {
  fsListResultSchema,
  fsReadResultSchema,
  gitStatusResultSchema,
  type RunnerLink,
} from "@perch/events";
import { can } from "@perch/policy";
import type { ActorContext } from "../auth/authorize.ts";
import { isUniqueViolation, PerchError } from "../errors.ts";
import type { Logger } from "../logging.ts";
import { findBotByHandle, insertBot, listSpecBots, updateBot } from "../repos/bots.ts";
import { handleTaken } from "../repos/users.ts";
import { findMembership } from "../repos/workspaces.ts";
import { type BotsService, botCreated, botUpdated } from "./bots.ts";
import { runnerCall } from "./runners.ts";

/** A skill bigger than this is not one; a repository is not asked to prove it. */
const MAX_SKILL_FILE_BYTES = 200_000;
/** How many bot directories one sync reads. */
const MAX_BOTS = 50;
/** How many skills one bot may carry, matching `botSpecSchema`. */
const MAX_SKILLS = 20;

export type SpecBotsDeps = {
  db: Db;
  bus: Bus;
  /** A synced bot's `schedule` triggers become cron jobs like any other bot's (task 2.6). */
  bots: Pick<BotsService, "reschedule">;
  log: Logger;
};

/** What a sync did, in the shape the route answers and the Git panel shows. */
export type SpecBotSync = {
  added: string[];
  updated: string[];
  /** Switched off, because their directory is gone from the repository. */
  removed: string[];
  /** What could not be read or done, and why. Nothing else in the repository is held up by it. */
  failed: { handle: string; error: string }[];
};

type Ctx = { workspaceId: string; userId: string; projectId: string; by: ActorContext };

type Entry = { name: string; type: "file" | "dir" | "symlink" | "other"; size: number };

/** What one directory under `bots/` turned out to be. */
type Found =
  | { kind: "bot"; bot: SpecBot }
  /** Its files do not make a bot. */
  | { kind: "wrong"; error: string }
  /** The runner did not hand its files over, so nothing is known about it. */
  | { kind: "unread"; error: string }
  /** No `bot.yaml`, which means it is not a bot. */
  | { kind: "none" };

export class SpecBotsService {
  constructor(private readonly deps: SpecBotsDeps) {}

  /** Whether this person answers for the workspace's bots (`bots.admin`). */
  private async answersForBots(workspaceId: string, userId: string): Promise<boolean> {
    const membership = await findMembership(this.deps.db, workspaceId, userId);
    return can({ userId, role: membership?.role ?? null }, "bots.admin", {
      type: "workspace",
      id: workspaceId,
    });
  }

  private async list(link: RunnerLink, ctx: Ctx, at: string): Promise<Entry[]> {
    const raw = await runnerCall(link, "fs.list", {
      workspace_id: ctx.workspaceId,
      user_id: ctx.userId,
      project: ctx.projectId,
      path: at,
    });
    return fsListResultSchema.parse(raw).entries;
  }

  /** The text of a file that is there. One that is not text, or not whole, is not a bot's file. */
  private async read(link: RunnerLink, ctx: Ctx, path: string): Promise<string> {
    const raw = fsReadResultSchema.parse(
      await runnerCall(link, "fs.read", {
        workspace_id: ctx.workspaceId,
        user_id: ctx.userId,
        project: ctx.projectId,
        path,
      }),
    );
    if (raw.encoding === "base64") throw new SpecBotError(path, "is not text");
    if (raw.truncated) throw new SpecBotError(path, "is too large to be read whole");
    return raw.content;
  }

  /** Every `skills/**\/SKILL.md` under one bot, two directories deep, which is as deep as it goes. */
  private async skillsOf(
    link: RunnerLink,
    ctx: Ctx,
    dir: string,
  ): Promise<{ path: string; text: string }[]> {
    const out: { path: string; text: string }[] = [];
    const add = async (at: string, entry: Entry) => {
      if (entry.type !== "file" || entry.name.toUpperCase() !== "SKILL.MD") return;
      const path = `${dir}/${at}/${entry.name}`;
      if (entry.size > MAX_SKILL_FILE_BYTES)
        throw new SpecBotError(path, "is too large for a skill");
      if (out.length >= MAX_SKILLS) {
        throw new SpecBotError(path, `is one skill too many: a bot has at most ${MAX_SKILLS}`);
      }
      out.push({ path: `${at}/${entry.name}`, text: await this.read(link, ctx, path) });
    };
    for (const entry of await this.list(link, ctx, `${dir}/${SPEC_SKILLS_DIR}`)) {
      if (entry.type !== "dir") {
        await add(SPEC_SKILLS_DIR, entry);
        continue;
      }
      const at = `${SPEC_SKILLS_DIR}/${entry.name}`;
      for (const inner of await this.list(link, ctx, `${dir}/${at}`)) await add(at, inner);
    }
    return out;
  }

  /**
   * One bot directory's files, or null when it has no `bot.yaml`. What is there is decided by the
   * listing: a file that is listed and cannot be read is an error, never a file that is not there.
   */
  private async filesOf(link: RunnerLink, ctx: Ctx, dir: string): Promise<SpecBotFiles | null> {
    const entries = await this.list(link, ctx, dir);
    const read = async (name: string) =>
      entries.some((one) => one.name === name && one.type !== "dir")
        ? await this.read(link, ctx, `${dir}/${name}`)
        : undefined;
    const yaml = await read(SPEC_BOT_FILE);
    if (yaml === undefined) return null;
    return {
      yaml,
      systemMd: await read(SPEC_PERSONA_FILE),
      code: await read(SPEC_CODE_FILE),
      skills: entries.some((one) => one.name === SPEC_SKILLS_DIR && isFolder(one))
        ? await this.skillsOf(link, ctx, dir)
        : [],
    };
  }

  private async find(link: RunnerLink, ctx: Ctx, name: string): Promise<Found> {
    let files: SpecBotFiles | null;
    try {
      files = await this.filesOf(link, ctx, `${SPEC_BOTS_DIR}/${name}`);
    } catch (error) {
      return error instanceof SpecBotError
        ? { kind: "wrong", error: error.message }
        : { kind: "unread", error: `could not be read, so nothing was changed: ${reason(error)}` };
    }
    if (!files) return { kind: "none" };
    try {
      return { kind: "bot", bot: parseSpecBot(name, files) };
    } catch (error) {
      return { kind: "wrong", error: errorText(error) };
    }
  }

  /** Every directory under `bots/`, by its path. Throws when the runner cannot say which there are. */
  private async findAll(link: RunnerLink, ctx: Ctx): Promise<Map<string, Found>> {
    const found = new Map<string, Found>();
    const root = await this.list(link, ctx, ".");
    if (!root.some((one) => one.name === SPEC_BOTS_DIR && isFolder(one))) return found;
    for (const entry of await this.list(link, ctx, SPEC_BOTS_DIR)) {
      if (entry.type !== "dir") continue;
      found.set(
        `${SPEC_BOTS_DIR}/${entry.name}`,
        found.size < MAX_BOTS
          ? await this.find(link, ctx, entry.name)
          : { kind: "unread", error: `was not read: a project has at most ${MAX_BOTS} bots` },
      );
    }
    return found;
  }

  /** The branch that is checked out, or null on none. */
  private async branchOf(link: RunnerLink, ctx: Ctx): Promise<string | null> {
    const raw = await runnerCall(link, "git.status", {
      workspace_id: ctx.workspaceId,
      user_id: ctx.userId,
      project: ctx.projectId,
    });
    return gitStatusResultSchema.parse(raw).branch;
  }

  /**
   * The sync a push brings (spec §5.3 "hot-reload on push"), or null when it was not a push of the
   * default branch, or another one is checked out: that is somebody's work in progress, which they
   * did not ask to have synced. It never fails the push: what went wrong is in the report.
   */
  async afterPush(
    link: RunnerLink,
    project: Project,
    userId: string,
    pushed: string,
    by: ActorContext,
  ): Promise<SpecBotSync | null> {
    if (pushed !== project.defaultBranch) return null;
    const ctx: Ctx = { workspaceId: project.workspaceId, userId, projectId: project.id, by };
    try {
      const branch = await this.branchOf(link, ctx);
      return branch === pushed ? await this.syncFrom(link, ctx, project, branch) : null;
    } catch (error) {
      this.deps.log.warn({ err: error, projectId: project.id }, "spec bots did not sync");
      const failed = [{ handle: SPEC_BOTS_DIR, error: `was not read: ${reason(error)}` }];
      return { added: [], updated: [], removed: [], failed };
    }
  }

  /**
   * Makes the workspace's spec bots match what is in the repository. Idempotent: syncing twice
   * without a change to the files changes nothing and says so.
   */
  async sync(
    link: RunnerLink,
    project: Project,
    userId: string,
    by: ActorContext,
  ): Promise<SpecBotSync> {
    const ctx: Ctx = { workspaceId: project.workspaceId, userId, projectId: project.id, by };
    return await this.syncFrom(link, ctx, project, await this.branchOf(link, ctx));
  }

  private async syncFrom(
    link: RunnerLink,
    ctx: Ctx,
    project: Project,
    branch: string | null,
  ): Promise<SpecBotSync> {
    const { userId } = ctx;
    const found = await this.findAll(link, ctx);
    if ((await this.branchOf(link, ctx)) !== branch) {
      throw PerchError.conflict(
        "another branch was checked out while the bots were read: nothing was changed, try again",
      );
    }

    // Who is syncing decides what the sync may do, as it does in the Forge (ADR-0096): a bot the
    // whole workspace can talk to, or one that directs others, is an admin's to make, and a bot
    // somebody else made is theirs or an admin's to change. The file does not get a say in that.
    const admin = await this.answersForBots(project.workspaceId, userId);
    const mine = (bot: Bot) => admin || bot.ownerId === userId;
    const existing = await listSpecBots(this.deps.db, project.id);
    const byPath = new Map<string, Bot>(existing.map((bot) => [bot.sourcePath ?? bot.handle, bot]));
    /** Bots whose directory is gone. A new directory with the handle of one is that one, renamed. */
    const gone = new Map<string, Bot>();
    for (const [path, bot] of byPath) {
      if ((found.get(path)?.kind ?? "none") === "none") gone.set(bot.handle.toLowerCase(), bot);
    }
    const report: SpecBotSync = { added: [], updated: [], removed: [], failed: [] };

    for (const [path, one] of found) {
      if (one.kind === "none") continue;
      if (one.kind !== "bot") {
        const was = byPath.get(path);
        report.failed.push({ handle: path.slice(SPEC_BOTS_DIR.length + 1), error: one.error });
        // A bot whose files stopped making sense stops answering, and says why on its row.
        if (one.kind === "wrong" && was && mine(was)) await this.switchOff(was, one.error, ctx.by);
        continue;
      }
      const parsed = one.bot;
      let was = byPath.get(path);
      if (!was) {
        was = gone.get(parsed.handle);
        gone.delete(parsed.handle);
      }

      const values = {
        handle: parsed.handle,
        name: parsed.name,
        level: parsed.level,
        code: parsed.code,
        // The brain somebody gave it here is not the file's to take back.
        spec: was?.ownBrain ? { ...parsed.spec, brain: was.ownBrain } : parsed.spec,
        // A file that does not say is as wide as its syncer may make it; one that asks for more
        // than that gets less, and the report says so.
        visibility: admin ? (parsed.visibility ?? "workspace") : "private",
        orchestrator: admin && parsed.orchestrator,
        budget: parsed.budget,
        // A sync turns on what a sync turned off, which is what the error on the row says.
        status: was && was.sourceError === null ? was.status : "active",
        sourceProjectId: project.id,
        sourcePath: path,
        sourceError: null,
      } satisfies Partial<NewBot>;
      const narrowed = !admin && (parsed.visibility === "workspace" || parsed.orchestrator);
      const narrowedNote = {
        handle: parsed.handle,
        error: `@${parsed.handle} is private: a bot the whole workspace talks to, or an orchestrator, is an admin's to make`,
      };

      // Somebody else's bot is theirs or an admin's to change, from a repository as in the Forge.
      // Its reach is not this sync's to judge, so only the rest of the file is compared.
      if (was && !mine(was)) {
        const rest = { ...values, visibility: was.visibility, orchestrator: was.orchestrator };
        if (changed(was, rest)) {
          report.failed.push({
            handle: was.handle,
            error: `@${was.handle} is somebody else's: their sync or an admin's changes it`,
          });
        }
        continue;
      }
      if (was && !changed(was, values)) {
        if (narrowed) report.failed.push(narrowedNote);
        continue;
      }
      // A handle is a name people type; a repository may not take one the workspace already uses.
      const taken =
        was?.handle.toLowerCase() === parsed.handle
          ? null
          : await this.takenBy(project.workspaceId, parsed.handle);
      const saved = taken ? null : await this.save(was, values, ctx);
      if (!saved) {
        report.failed.push({
          handle: parsed.handle,
          error: `@${parsed.handle} is already ${taken ?? "a bot"} in this workspace`,
        });
        continue;
      }
      if (narrowed) report.failed.push(narrowedNote);
      await this.deps.bots.reschedule(saved);
      (was ? report.updated : report.added).push(parsed.handle);
    }

    // One of the directories that could not be read may be a bot under its new name.
    const blind = [...found.values()].some((one) => one.kind === "unread");
    for (const bot of gone.values()) {
      const why = `${bot.sourcePath}/${SPEC_BOT_FILE} is not in the repository any more`;
      if (!onForSync(bot, why)) continue;
      if (branch !== project.defaultBranch) {
        report.failed.push({
          handle: bot.handle,
          error: `${bot.sourcePath}/${SPEC_BOT_FILE} is not on ${branch ?? "what is checked out"}, so @${bot.handle} was left as it is: only ${project.defaultBranch} switches a bot off`,
        });
      } else if (blind) {
        report.failed.push({
          handle: bot.handle,
          error: `${why}, but not all of it could be read`,
        });
      } else if (!mine(bot)) {
        report.failed.push({
          handle: bot.handle,
          error: `@${bot.handle} is somebody else's: their sync or an admin's switches it off`,
        });
      } else {
        await this.switchOff(bot, why, ctx.by);
        report.removed.push(bot.handle);
      }
    }
    this.deps.log.info(
      {
        projectId: project.id,
        added: report.added.length,
        updated: report.updated.length,
        removed: report.removed.length,
        failed: report.failed.length,
      },
      "spec bots synced",
    );
    return report;
  }

  /** Whose a handle is already, or null when a bot may have it: the Forge's rule (`create`). */
  private async takenBy(workspaceId: string, handle: string): Promise<string | null> {
    if (await findBotByHandle(this.deps.db, workspaceId, handle)) return "a bot";
    return (await handleTaken(this.deps.db, handle, workspaceId)) ? "somebody's handle" : null;
  }

  /** Writes one bot; null when another took its handle in the meantime. */
  private async save(
    was: Bot | undefined,
    values: Partial<NewBot> & Pick<NewBot, "handle" | "name">,
    ctx: Ctx,
  ): Promise<Bot | null> {
    const { db, bus } = this.deps;
    const { workspaceId, userId: ownerId, by } = ctx;
    try {
      if (!was) {
        const made = await insertBot(db, { ...values, workspaceId, ownerId });
        await botCreated(bus, made, by);
        return made;
      }
      const saved = await updateBot(db, was.id, values);
      if (saved) await botUpdated(bus, was, saved, by);
      return saved;
    } catch (error) {
      if (!isUniqueViolation(error, "bots_workspace_handle_idx")) throw error;
      return null;
    }
  }

  /** Switches a bot off and keeps why: its channels, tokens, memories and runs stay with it. */
  private async switchOff(bot: Bot, why: string, by: ActorContext): Promise<void> {
    if (!onForSync(bot, why)) return;
    const row = await updateBot(this.deps.db, bot.id, { status: "paused", sourceError: why });
    if (!row) return;
    await botUpdated(this.deps.bus, bot, row, by);
    await this.deps.bots.reschedule(row);
  }
}

/**
 * Whether switching this bot off for this reason changes anything. One that is off with no reason on
 * its row was switched off by a person, and stays theirs to switch on: a reason would make it a
 * sync's, and the next one would turn it on again.
 */
function onForSync(bot: Bot, why: string): boolean {
  return bot.sourceError === null ? bot.status === "active" : bot.sourceError !== why;
}

/** A directory, or a link that may lead to one. */
function isFolder(entry: Entry): boolean {
  return entry.type === "dir" || entry.type === "symlink";
}

/** What a failed call says to a person. Anything that was not meant for one is not repeated. */
function reason(error: unknown): string {
  return error instanceof PerchError ? error.message : "the runner's answer made no sense";
}

/**
 * Whether a sync would actually change the row, so an unchanged repository is a no-op.
 *
 * The comparison is order-insensitive because jsonb is: what Postgres hands back has its keys in
 * its own order, not the one they were written in, and a repository nobody touched must not look
 * like a repository that changed.
 */
function changed(was: Bot, values: Partial<NewBot>): boolean {
  return (
    was.handle !== values.handle ||
    was.name !== values.name ||
    was.level !== values.level ||
    was.code !== values.code ||
    was.visibility !== values.visibility ||
    was.orchestrator !== values.orchestrator ||
    was.status !== values.status ||
    was.sourceError !== values.sourceError ||
    was.sourcePath !== values.sourcePath ||
    !same(was.spec, values.spec) ||
    !same(was.budget, values.budget)
  );
}

function same(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a) || Array.isArray(b)) {
    return (
      Array.isArray(a) &&
      Array.isArray(b) &&
      a.length === b.length &&
      a.every((one, at) => same(one, b[at]))
    );
  }
  if (a === null || b === null || typeof a !== "object" || typeof b !== "object") return false;
  const left = a as Record<string, unknown>;
  const right = b as Record<string, unknown>;
  const keys = new Set([...Object.keys(left), ...Object.keys(right)]);
  for (const key of keys) {
    if (left[key] === undefined && right[key] === undefined) continue;
    if (!same(left[key], right[key])) return false;
  }
  return true;
}

/** Whether a set of changed paths could have changed a bot (spec §5.3 "hot-reload on push"). */
export function touchesBots(paths: readonly string[]): boolean {
  return paths.some((path) => botDirOf(path) !== null);
}

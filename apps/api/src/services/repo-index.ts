/**
 * Repo intelligence (spec §5.7 "codebase index (symbols + embeddings in pgvector) behind
 * @codebase; semantic search across code, chat, docs; generated repo docs and an AGENTS.md draft";
 * task 2.17).
 *
 * Indexing is: ask the runner what files the project has, read the ones worth reading, cut each
 * into chunks (`@perch/repo`), embed them when the workspace has a brain for it, and write the rows.
 * Asking is the other direction: the words always, the meaning too when there are vectors, and the
 * two lists merged so a hit that both halves found comes first.
 *
 * The embedding is optional on purpose (ADR-0110). A Perch with no embedding model still has an
 * index — the tsvector half — and `@codebase` still cites the right file; a workspace that names an
 * embedding brain also gets the half that finds a thing by what it does rather than by its name.
 */
import { unlessStopped } from "@perch/bots";
import type { Bus } from "@perch/bus";
import type { Db, ModelProfile, Project, RepoChunk } from "@perch/db";
import {
  fsListResultSchema,
  fsReadResultSchema,
  fsStatResultSchema,
  type RunnerLink,
} from "@perch/events";
import { type CallUsage, EmbeddingError } from "@perch/gateway";
import {
  agentsDraft,
  chunkFile,
  codebaseContext,
  indexable,
  mentionsCodebase,
  questionOf,
  type RepoFacts,
} from "@perch/repo";
import type { Logger } from "pino";
import type { ActorContext } from "../auth/authorize.ts";
import { PerchError } from "../errors.ts";
import { listProfiles } from "../repos/brains.ts";
import {
  type Hit,
  type IndexedChunk,
  type IndexStatus,
  indexStatus,
  replaceProjectIndex,
  searchVector,
  searchWords,
} from "../repos/repo-index.ts";
import type { BrainsService } from "./brains.ts";
import type { BudgetsService } from "./budgets.ts";
import { lookedFor } from "./limits.ts";
import type { ModelGatewayService } from "./model-gateway.ts";
import type { PolicyService } from "./policy.ts";
import { getProject } from "./projects.ts";
import { runnerCall } from "./runners.ts";

/** The queue an index pass runs on, so reading a repository never happens inside a request. */
export const REPO_INDEX_QUEUE = "repo-index";

/** Files bigger than this are skipped: a generated bundle is not what `@codebase` is for. */
const MAX_FILE_BYTES = 400_000;
/** How many files one index pass reads. A repository larger than this indexes its first slice. */
const MAX_FILES = 3_000;
/** How much that is there may be unreadable before a pass gives up: a runner is failing, not a file. */
const MAX_UNREAD = 100;
/** How many chunks go to the embedding provider in one request. */
const EMBED_BATCH = 64;

export type RepoIndexDeps = {
  db: Db;
  bus: Bus;
  brains: BrainsService;
  /** Which models may read this project (ADR-0196). */
  policy: Pick<PolicyService, "evaluate">;
  /** What may still be spent, and where what was spent is written down (ADR-0206). */
  budgets: Pick<BudgetsService, "check">;
  usage: Pick<ModelGatewayService, "cost" | "record">;
  log: Logger;
};

export type IndexResult = {
  commitSha: string;
  files: number;
  chunks: number;
  embedded: number;
  /** Why nothing was embedded, when nothing was: no brain, or the provider refused. */
  embeddingSkipped?: string;
  /** There is more in this project than one pass reads. */
  truncated: boolean;
  /** Files and directories that are there and could not be read: the index has what it had of them. */
  unread: string[];
};

/** A project on its runner, and whose reads these are. */
type Reader = { link: RunnerLink; workspaceId: string; userId: string; projectId: string };

/** What a walk found, and what it could not look at. */
type Walked = { files: string[]; truncated: boolean; unread: string[] };

/** `fs.list` answers with names inside a directory (§7.6); the path is the walk's to keep. */
type Listed = { name: string; type: "file" | "dir" | "symlink" | "other"; size: number };

function asked(from: Reader, path: string) {
  return {
    workspace_id: from.workspaceId,
    user_id: from.userId,
    project: from.projectId,
    path,
  };
}

async function listDir(from: Reader, at: string): Promise<Listed[]> {
  const raw = fsListResultSchema.parse(await runnerCall(from.link, "fs.list", asked(from, at)));
  const out: Listed[] = [];
  for (const entry of raw.entries) {
    if (!entry.name) continue;
    out.push({ name: entry.name, type: entry.type, size: entry.size });
  }
  return out;
}

/**
 * What to do about a read that failed. Something deleted in the meantime is not there any more;
 * something that is there and cannot be read goes on the list of what this pass did not see. A
 * runner that cannot tell the two apart is not answering, and that error ends the pass: a file that
 * was not read is never taken for one that is gone (ADR-0212).
 */
async function setAside(from: Reader, path: string, unread: string[]): Promise<void> {
  const raw = await runnerCall(from.link, "fs.stat", asked(from, path));
  if (!fsStatResultSchema.parse(raw).exists) return;
  unread.push(path);
  if (unread.length > MAX_UNREAD) {
    throw new PerchError(
      "upstream_failed",
      `over ${MAX_UNREAD} files of this project could not be read, so its index was left as it is`,
    );
  }
}

/**
 * Every file in the project, flat. Breadth-first so a repository past `MAX_FILES` indexes its
 * shallowest files — the ones an answer is most often about — rather than one deep branch of it.
 */
async function walk(from: Reader, signal?: AbortSignal): Promise<Walked> {
  const files: string[] = [];
  const unread: string[] = [];
  const queue: string[] = [];
  let at: string | undefined = ".";
  while (at !== undefined) {
    signal?.throwIfAborted();
    let entries: Listed[] = [];
    try {
      entries = await listDir(from, at);
    } catch (error) {
      if (at === ".") throw error;
      await setAside(from, at, unread);
    }
    for (const entry of entries) {
      const path = at === "." ? entry.name : `${at}/${entry.name}`;
      if (entry.type === "dir") {
        // `indexable` decides on files; a directory is only pruned when its name is one to skip.
        if (indexable(`${path}/x.ts`)) queue.push(path);
        continue;
      }
      // A symlink is followed by whatever it points at, which is already in this walk or outside it.
      if (entry.type !== "file") continue;
      if (!indexable(path) || entry.size > MAX_FILE_BYTES) continue;
      if (files.length >= MAX_FILES) return { files, truncated: true, unread };
      files.push(path);
    }
    at = queue.shift();
  }
  return { files, truncated: false, unread };
}

export class RepoIndexService {
  constructor(private readonly deps: RepoIndexDeps) {}

  status(projectId: string): Promise<IndexStatus> {
    return indexStatus(this.deps.db, projectId);
  }

  /** The brain a workspace embeds with, when it has named one. */
  async embeddingProfile(workspaceId: string): Promise<ModelProfile | null> {
    const profiles = await listProfiles(this.deps.db, workspaceId);
    return profiles.find((one) => one.defaultFor === "embedding") ?? null;
  }

  /**
   * One pass over a project. The pass's rows replace the project's in one transaction, so a search
   * during a reindex finds the old answer rather than none, and a file deleted since the last pass
   * is gone from the index after this one. What is there and could not be read keeps the rows it had,
   * and a pass that lost its runner changes nothing.
   */
  async index(input: {
    project: Project;
    link: RunnerLink;
    userId: string;
    by: ActorContext;
    /** Whoever runs this is stopping: the pass ends where it is, with the index as it was. */
    signal?: AbortSignal;
  }): Promise<IndexResult> {
    const { project } = input;
    const commitSha = project.head ?? "working";
    const from: Reader = {
      link: input.link,
      workspaceId: project.workspaceId,
      userId: input.userId,
      projectId: project.id,
    };
    const { files, truncated, unread } = await walk(from, input.signal);

    const chunks: IndexedChunk[] = [];
    let readFiles = 0;
    for (const path of files) {
      input.signal?.throwIfAborted();
      let read: ReturnType<typeof fsReadResultSchema.parse>;
      try {
        read = fsReadResultSchema.parse(await runnerCall(input.link, "fs.read", asked(from, path)));
      } catch {
        await setAside(from, path, unread);
        continue;
      }
      readFiles += 1;
      if (read.encoding === "base64") continue;
      let chunkNo = 0;
      for (const piece of chunkFile(path, read.content)) {
        chunks.push({
          projectId: project.id,
          commitSha,
          path,
          chunkNo: chunkNo++,
          kind: piece.kind,
          symbol: piece.symbol ?? null,
          startLine: piece.startLine,
          endLine: piece.endLine,
          content: piece.content,
        });
      }
    }

    const embedded = await this.addEmbeddings(project, input.userId, chunks, input);
    await replaceProjectIndex(this.deps.db, project.id, chunks, unread);

    const result: IndexResult = {
      commitSha,
      files: readFiles,
      chunks: chunks.length,
      embedded: embedded.count,
      ...(embedded.skipped ? { embeddingSkipped: embedded.skipped } : {}),
      truncated,
      unread,
    };
    await this.deps.bus.publish(
      "project.updated",
      {
        workspaceId: project.workspaceId,
        projectId: project.id,
        changes: [`index:${result.chunks}`],
      },
      input.by,
    );
    return result;
  }

  /**
   * The draft, written into the project, where an engine reads it at the start of a session. One that
   * is there already was written by somebody, so it is replaced only when they were asked (ADR-0207).
   */
  async writeDraft(input: {
    project: Project;
    link: RunnerLink;
    userId: string;
    markdown: string;
    replace: boolean;
    by: ActorContext;
  }): Promise<string> {
    const path = "AGENTS.md";
    const at = {
      workspace_id: input.project.workspaceId,
      user_id: input.userId,
      project: input.project.id,
      path,
    };
    if (!input.replace) {
      // Looked at first: a runner older than `if_match` would write all the same.
      const there = fsStatResultSchema.parse(await runnerCall(input.link, "fs.stat", at));
      if (there.exists) {
        throw PerchError.conflict(`this project has an ${path} already`, {
          reason: "exists",
          path,
        });
      }
    }
    await runnerCall(input.link, "fs.write", {
      ...at,
      content: input.markdown,
      encoding: "utf8",
      ...(input.replace ? {} : { if_match: null }),
    });
    await this.deps.bus.publish(
      "project.updated",
      {
        workspaceId: input.project.workspaceId,
        projectId: input.project.id,
        changes: ["files"],
      },
      input.by,
    );
    return path;
  }

  /**
   * Whether the policy lets this model have the project's source (ADR-0196): embedding a repository
   * sends all of it. Asked without a `policy.violation`, because nobody asked for the vectors: the
   * index is made either way, and says why it has none.
   */
  private async mayRead(project: Project, profile: ModelProfile): Promise<boolean> {
    const decision = await this.deps.policy.evaluate(
      { workspaceId: project.workspaceId, project },
      { kind: "model", ref: `${profile.provider}/${profile.modelId}`, profile: profile.name },
    );
    return decision.allow;
  }

  /** Why these texts may not be embedded for this person now, or null when they may (ADR-0148). */
  private async overBudget(
    workspaceId: string,
    userId: string,
    by: ActorContext,
  ): Promise<string | null> {
    const verdict = await this.deps.budgets.check(
      workspaceId,
      [{ type: "workspace" }, { type: "user", id: userId }],
      by,
    );
    return verdict.ok ? null : verdict.reason;
  }

  /** One request to the embedding brain, and its row in the ledger: a model call like any other. */
  private async embed(
    profile: ModelProfile,
    userId: string,
    texts: readonly string[],
    by: ActorContext,
  ): Promise<number[][]> {
    const record = (used: CallUsage) =>
      this.deps.usage.record({
        workspaceId: profile.workspaceId,
        actorType: "user",
        actorId: userId,
        provider: profile.provider,
        modelId: profile.modelId,
        inputTokens: used.input,
        outputTokens: used.output,
        estimated: used.estimated,
        costUsd: this.deps.usage.cost(profile, used),
        by,
      });
    try {
      const { vectors, usage } = await this.deps.brains.embed(profile, userId, texts);
      await record(usage);
      return vectors;
    } catch (error) {
      if (error instanceof EmbeddingError && error.usage) await record(error.usage);
      throw error;
    }
  }

  /**
   * The vectors, when the workspace has a brain for them. A provider that refuses does not fail the
   * index: the rows go in with no embedding and the words still find them. Neither does a budget,
   * which is asked before every request: a repository is many of them, and any one may be the last.
   */
  private async addEmbeddings(
    project: Project,
    userId: string,
    chunks: IndexedChunk[],
    { by, signal }: { by: ActorContext; signal?: AbortSignal },
  ): Promise<{ count: number; skipped?: string }> {
    const { workspaceId } = project;
    if (chunks.length === 0) return { count: 0 };
    const profile = await this.embeddingProfile(workspaceId);
    if (!profile) {
      return { count: 0, skipped: "no brain is the workspace's embedding model" };
    }
    if (!(await this.mayRead(project, profile))) {
      return { count: 0, skipped: "the policy keeps that embedding model out of this project" };
    }
    try {
      await this.deps.brains.credentialOf(profile, userId);
    } catch (error) {
      if (!(error instanceof PerchError)) throw error;
      return { count: 0, skipped: error.message };
    }
    let count = 0;
    for (let at = 0; at < chunks.length; at += EMBED_BATCH) {
      signal?.throwIfAborted();
      const slice = chunks.slice(at, at + EMBED_BATCH);
      const refused = await this.overBudget(workspaceId, userId, by);
      if (refused) return { count, skipped: refused };
      try {
        const texts = slice.map((one) =>
          one.symbol ? `${one.path} ${one.symbol}\n${one.content}` : `${one.path}\n${one.content}`,
        );
        const vectors = await unlessStopped(signal, this.embed(profile, userId, texts, by));
        for (let i = 0; i < slice.length; i++) {
          const chunk = slice[i];
          const vector = vectors[i];
          if (chunk && vector) {
            chunk.embedding = vector;
            count += 1;
          }
        }
      } catch (error) {
        // Stopped is not a provider that failed: the index stays as it was, for the next pass.
        signal?.throwIfAborted();
        // Never repeat the request: it carried a key. The index is still written, without vectors.
        const why = error instanceof EmbeddingError ? error.message : "the embedding call failed";
        this.deps.log.warn({ workspaceId, err: error }, "embedding a repository failed");
        return { count, skipped: why };
      }
    }
    return { count };
  }

  /**
   * What the index knows about a question. The words and the meaning are asked separately and then
   * merged: a chunk both halves found is more likely to be the answer than one either found alone.
   */
  async search(input: {
    project: Project;
    userId: string;
    query: string;
    limit?: number;
  }): Promise<Hit[]> {
    const query = lookedFor(input.query).trim();
    if (!query) return [];
    const limit = Math.min(Math.max(input.limit ?? 8, 1), 50);
    const words = await searchWords(this.deps.db, {
      projectId: input.project.id,
      query,
      limit: limit * 2,
    });
    const vectors = await this.searchByMeaning({ ...input, query }, limit * 2);
    return merge(words, vectors).slice(0, limit);
  }

  private async searchByMeaning(
    input: { project: Project; userId: string; query: string },
    limit: number,
  ): Promise<Hit[]> {
    const { workspaceId } = input.project;
    const by: ActorContext = { actor: { type: "user", id: input.userId }, meta: {} };
    const profile = await this.embeddingProfile(workspaceId);
    if (!profile || !(await this.mayRead(input.project, profile))) return [];
    if (!(await this.deps.brains.usable(profile, input.userId))) return [];
    if (await this.overBudget(workspaceId, input.userId, by)) return [];
    try {
      const [vector] = await this.embed(profile, input.userId, [input.query], by);
      if (!vector) return [];
      return await searchVector(this.deps.db, {
        projectId: input.project.id,
        embedding: vector,
        limit,
      });
    } catch (error) {
      // A question still gets an answer from the words when the provider is down.
      this.deps.log.debug({ err: error }, "searching by meaning failed");
      return [];
    }
  }

  /**
   * The AGENTS.md a project is offered (spec §5.7). Built from what the repository shows — its
   * layout, its scripts, its README — with the judgement calls left as prompts for a person.
   */
  async agentsDraft(input: {
    project: Project;
    link: RunnerLink;
    userId: string;
  }): Promise<string> {
    const { project } = input;
    const from: Reader = {
      link: input.link,
      workspaceId: project.workspaceId,
      userId: input.userId,
      projectId: project.id,
    };
    const entries = await listDir(from, ".");
    const rootFiles: string[] = [];
    const directories: string[] = [];
    for (const entry of entries) {
      // A dot file is Perch's or the tool's, not the project's, and says nothing about the work.
      if (entry.name.startsWith(".")) continue;
      if (entry.type === "dir") {
        if (indexable(`${entry.name}/x.ts`)) directories.push(entry.name);
      } else if (entry.type === "file" && indexable(entry.name)) {
        rootFiles.push(entry.name);
      }
    }

    // Listed a moment ago, so one that cannot be read is an error and not a project without it.
    const read = async (path: string): Promise<string> =>
      fsReadResultSchema.parse(await runnerCall(input.link, "fs.read", asked(from, path))).content;

    const facts: RepoFacts = {
      name: project.name,
      rootFiles: rootFiles.sort(),
      directories: directories.sort(),
    };
    const manifest = rootFiles.includes("package.json") ? await read("package.json") : null;
    if (manifest) {
      try {
        const parsed = JSON.parse(manifest) as { scripts?: Record<string, unknown> };
        const scripts: Record<string, string> = {};
        for (const [name, command] of Object.entries(parsed.scripts ?? {})) {
          if (typeof command === "string") scripts[name] = command;
        }
        if (Object.keys(scripts).length > 0) facts.scripts = scripts;
      } catch {
        // A package.json that does not parse says nothing about the commands.
      }
    }
    const readmePath = rootFiles.find((one) => /^readme(\.md)?$/i.test(one));
    if (readmePath) {
      const readme = await read(readmePath);
      const paragraph = readme
        .split("\n")
        .filter((line) => !line.startsWith("#"))
        .join("\n")
        .trim()
        .split("\n\n")[0];
      if (paragraph) facts.readme = paragraph.slice(0, 600);
    }
    return agentsDraft(facts);
  }
}

/**
 * Two ranked lists into one. Each list's own rank is what it contributes — reciprocal rank fusion,
 * which needs no shared scale between "how well the words matched" and "how near the vectors are".
 */
export function merge(words: readonly Hit[], vectors: readonly Hit[], k = 60): Hit[] {
  const scores = new Map<string, { hit: Hit; score: number }>();
  const add = (list: readonly Hit[]) => {
    for (let at = 0; at < list.length; at++) {
      const hit = list[at];
      if (!hit) continue;
      const found = scores.get(hit.id);
      const score = 1 / (k + at + 1);
      if (found) found.score += score;
      else scores.set(hit.id, { hit, score });
    }
  };
  add(words);
  add(vectors);
  return [...scores.values()]
    .sort((a, b) => b.score - a.score)
    .map((one) => ({ ...one.hit, score: one.score }));
}

/** A hit as `@codebase` and the search page both want it. */
export function hitView(hit: RepoChunk & { score?: number }) {
  return {
    path: hit.path,
    symbol: hit.symbol,
    kind: hit.kind,
    start_line: hit.startLine,
    end_line: hit.endLine,
    content: hit.content,
    score: hit.score ?? 0,
  };
}

/** The project a `@codebase` turn is about must be indexed before it can answer. */
export function requireIndexed(status: IndexStatus): void {
  if (status.chunks === 0) {
    throw PerchError.conflict("this project has not been indexed yet", { rule: "index.empty" });
  }
}

/**
 * What `@codebase` puts in front of the engine (spec §5.7; task 2.17), or `""` when there is
 * nothing to put there. A turn that does not say `@codebase` is never searched for — the index is
 * asked for, not assumed — and one that does gets the places it names, each citing its file and
 * lines.
 *
 * This is deliberately separate from the turn itself (ADR-0110): the transcript keeps the person's
 * words, and the context rides alongside them to the engine. An index that is empty, or a search
 * that fails, returns `""` — an agent that has to look for itself is worse off than one that was
 * handed the file, and better off than one that was handed an error.
 */
export async function codebaseContextFor(
  deps: { db: Db; repoIndex: RepoIndexService; log: Logger },
  session: { workspaceId: string; projectId: string },
  userId: string,
  text: string,
): Promise<string> {
  if (!mentionsCodebase(text)) return "";
  try {
    const project = await getProject(deps.db, session.workspaceId, session.projectId);
    if (!project) return "";
    const hits = await deps.repoIndex.search({
      project,
      userId,
      query: questionOf(text),
      limit: 6,
    });
    return codebaseContext(
      hits.map((hit) => ({
        path: hit.path,
        startLine: hit.startLine,
        endLine: hit.endLine,
        content: hit.content,
        symbol: hit.symbol,
      })),
    );
  } catch (error) {
    deps.log.debug({ err: error }, "@codebase context could not be built");
    return "";
  }
}

/**
 * The runner protocol (spec §7.6, wss:///api/runner): JSON-RPC 2.0 over one control WebSocket. Every
 * api → runner request carries workspace_id, user_id, and a per-request capability token the runner
 * verifies; a local runner refuses requests for users other than its owner unless a grant is attached.
 */
import { z } from "zod";
import {
  engineEventSchema,
  fileDiffSchema,
  modelRefSchema,
  reasoningLevelSchema,
  sessionModeSchema,
} from "./engine.ts";

export const jsonRpcIdSchema = z.union([z.string(), z.number().int()]);

/** Fields every api → runner request carries (spec §7.6). */
export const runnerRequestContextSchema = z.object({
  workspace_id: z.uuid(),
  user_id: z.uuid(),
  /** Per-request capability token, verified by the runner against the api's signing key. */
  cap: z.string().min(1),
  /** Present when the api acts for a user other than a local runner's owner. */
  grant: z.string().min(1).optional(),
});
export type RunnerRequestContext = z.infer<typeof runnerRequestContextSchema>;

const ctx = runnerRequestContextSchema.shape;

/** The project a port's process belongs to. */
export const portOwnerSchema = z.object({ workspace_id: z.uuid(), project: z.uuid() });
export type PortOwner = z.infer<typeof portOwnerSchema>;

/** A port a runner's machine is listening on (`ports.list`, `ports.changed`). */
export const listeningPortSchema = z.object({
  port: z.number().int().min(1).max(65535),
  pid: z.number().int().optional(),
  /** Where it is bound: `127.0.0.1`, `::1`, `0.0.0.0`, one of the machine's own addresses. */
  address: z.string().optional(),
  /**
   * Whose it is: a project's, or null for something on the machine that is no project's, which a
   * preview never shows. Absent where the runner cannot tell (ADR-0209).
   */
  owner: portOwnerSchema.nullable().optional(),
});
export type ListeningPort = z.infer<typeof listeningPortSchema>;

/** Whether only the machine itself can reach what is bound here; false when nobody said where. */
export function isLoopbackAddress(address: string | undefined): boolean {
  return address !== undefined && (address === "::1" || address.startsWith("127."));
}

/** Where the machine itself reaches what is bound here: on loopback, unless it is bound elsewhere. */
export function dialAddress(address: string | undefined): string {
  return !address || address === "0.0.0.0" || address === "::" || address === "*"
    ? "127.0.0.1"
    : address;
}

/**
 * Whether a preview of this workspace may show this port, and of one project if one is named. What
 * the runner cannot tell is let through: a dev server in a container of its own, for one, is held by
 * the container engine.
 */
export function mayPreview(
  port: Pick<ListeningPort, "owner">,
  of: { workspaceId: string; project?: string | undefined },
): boolean {
  if (port.owner === undefined) return true;
  if (port.owner === null || port.owner.workspace_id !== of.workspaceId) return false;
  return of.project === undefined || port.owner.project === of.project;
}

/** Runner → api. */
export const runnerToApiParams = {
  "runner.register": z.object({
    name: z.string().min(1),
    kind: z.enum(["hosted", "local", "remote"]),
    capabilities: z.record(z.string(), z.unknown()),
    versions: z.record(z.string(), z.string()),
    /**
     * The hostname the api can reach this runner's listening ports on, for previews (spec §5.6;
     * task 1.18). Only a runner that believes the api can route to it says so — a laptop behind
     * NAT stays silent and gets the tunnel of task 1.19 instead. Additive to §7.6 (ADR-0084).
     */
    preview_host: z.string().min(1).optional(),
    /**
     * Which process this is, made up when it started: the same one again after a dropped socket, or
     * another machine with the same token. Additive to §7.6 (ADR-0205).
     */
    instance: z.string().min(1).max(64).optional(),
  }),
  "runner.heartbeat": z.object({
    load: z.object({ cpu: z.number().min(0), memoryMb: z.number().nonnegative() }).partial(),
    sessions: z.array(z.uuid()),
    /**
     * What is going on besides the sessions: terminals, servers listening on a port, and calls
     * being answered. A hosted runner's container is stopped only when all of it is nothing.
     * Additive to §7.6 (ADR-0205); a runner from before it says nothing here.
     */
    activity: z
      .object({
        terminals: z.number().int().nonnegative(),
        servers: z.number().int().nonnegative(),
        calls: z.number().int().nonnegative(),
      })
      .optional(),
  }),
  "ports.changed": z.object({ ports: z.array(listeningPortSchema) }),
  /** `n` counts the round's events from 1, so that one lost with a socket is missed (ADR-0213). */
  "session.event": z.object({
    session_id: z.uuid(),
    event: engineEventSchema,
    n: z.number().int().positive().optional(),
  }),
  "pty.data": z.object({ pty_id: z.string(), data: z.string() }),
  "pty.exit": z.object({ pty_id: z.string(), code: z.number().int() }),
  "fs.changed": z.object({
    project: z.uuid(),
    paths: z.array(z.string()),
    kind: z.enum(["create", "change", "delete"]),
  }),
} as const;

/**
 * One MCP server a session may reach (spec §7.5): a name, Perch's gateway URL for it, and the
 * bearer Perch minted for this session. Never a provider's own token (AGENTS.md §1.6).
 */
/**
 * An MCP server a session may reach. §7.6 declares the HTTP shape — Perch's own gateway, with a
 * token minted for that session (task 1.17) — and task 3.21 adds the other transport MCP has: a
 * command the runner spawns beside the agent. Playwright's is the reason (spec §5.6 "@playwright/mcp
 * in the runner attached to sessions when a preview is open"): a browser has to be where the page
 * is, which is the runner, so there is nothing for the api to serve over HTTP (ADR-0139).
 */
export const sessionMcpServerSchema = z.union([
  z.object({
    name: z.string().min(1),
    url: z.url(),
    token: z.string().min(1),
  }),
  z.object({
    name: z.string().min(1),
    /** The executable, as the runner will find it. */
    command: z.string().min(1),
    args: z.array(z.string()).max(64).optional(),
    /** Never a credential: this is a command line on a machine Perch does not own. */
    env: z.record(z.string(), z.string()).optional(),
  }),
]);
export type SessionMcpServer = z.infer<typeof sessionMcpServerSchema>;

/** The kinds of attachment a turn may carry: what is written in it, or a picture. */
export const SESSION_FILE_KINDS = ["text", "image"] as const;
export type SessionFileKind = (typeof SESSION_FILE_KINDS)[number];
/** One attachment of a turn as an engine gets it: `data` is its text, or a picture's bytes in base64. */
export const sessionFileSchema = z.object({
  name: z.string().min(1),
  kind: z.enum(SESSION_FILE_KINDS),
  mime: z.string().min(1),
  data: z.string(),
});
export type SessionFile = z.infer<typeof sessionFileSchema>;

/** Api → runner. */
/**
 * What a branch may be called on the wire (ADR-0164): what `git check-ref-format --branch`
 * accepts, minus anything that could read as an option or a refspec on argv — no leading dash or
 * dot, no `:` or `+`, no whitespace, none of the characters a ref cannot carry.
 */
export const BRANCH_NAME =
  /^(?![-./])(?!.*(?:\.\.|@\{|\/\/|\/\.|\.lock(?:\/|$)))[^\s~^:?*[\\+]+(?<![./])$/;
const branchName = z.string().min(1).max(200).regex(BRANCH_NAME, "not a branch name");
/** A tree as git names it, and a change as the two trees it is between (ADR-0227). */
const treeName = z.string().regex(/^[0-9a-f]{40,64}$/);
const changeName = z.string().regex(/^[0-9a-f]{40,64}:[0-9a-f]{40,64}$/);
/**
 * Additive (tasks 1.13, 3.14): the branch whose worktree a snapshot, diff, patch or restore is
 * about. Absent means the project's own directory.
 */
const inWorktree = { worktree: branchName.optional() };
/**
 * Additive (ADR-0216): what is too much for one answer is cut, and the answer says `truncated`. Only
 * for whoever asks: the answers' schemas are strict, and a part of something is no use to a caller
 * who takes it for all of it. Everybody else gets all of it, or `tooLarge`.
 */
const mayCut = { cut: z.boolean().optional() };

export const apiToRunnerParams = {
  "session.create": z.object({
    ...ctx,
    session_id: z.uuid(),
    project: z.uuid(),
    engine: z.string(),
    /**
     * Which program the engine runs: an ACP agent id (gemini, codex, …) or a CLI id. Absent means
     * the runner's default. Additive to §7.6 (ADR-0081): the model's provider names a model
     * provider now that brains exist, so it can no longer double as the program's name.
     */
    agent: z.string().optional(),
    model: modelRefSchema,
    mode: sessionModeSchema,
    worktree: z.string().optional(),
    env: z.record(z.string(), z.string()).optional(),
    /**
     * The MCP servers to put in front of the agent (spec §7.5; task 1.17). Every one is Perch's
     * own gateway, and every token is Perch's own minting: a provider's credential never reaches a
     * runner (AGENTS.md §1.6). Additive to §7.6 (ADR-0083).
     */
    mcp_servers: z.array(sessionMcpServerSchema).optional(),
    /**
     * The engine's own id of the conversation this session had, to go on with it where the engine
     * can. The answer's `resumed` says whether it did. Additive to §7.6 (ADR-0213).
     */
    resume: z.string().min(1).optional(),
  }),
  "session.send": z.object({
    ...ctx,
    session_id: z.uuid(),
    turn: z.object({
      text: z.string(),
      attachments: z.array(z.string()).optional(),
      /** What the attachments hold: additive, for a runner whose session `takes` them (ADR-0213). */
      files: z.array(sessionFileSchema).max(32).optional(),
    }),
    mode: sessionModeSchema.optional(),
    /** How hard to think (task 2.18, ADR-0111): additive, and an engine that cannot say so ignores it. */
    reasoning: reasoningLevelSchema.optional(),
    /**
     * What the session's MCP servers are from this turn on, when that is not what it was last told
     * (ADR-0139, ADR-0204): additive. Absent means nothing changed, and an empty list that there
     * are none any more.
     */
    mcp_servers: z.array(sessionMcpServerSchema).optional(),
  }),
  "session.permission": z.object({
    ...ctx,
    session_id: z.uuid(),
    permission_id: z.string(),
    answer: z.enum(["allow", "always", "deny"]),
  }),
  "session.cancel": z.object({ ...ctx, session_id: z.uuid() }),
  /**
   * Additive (ADR-0213): the session is over, or its round was given up on. Its agent ends, and with
   * it everything the agent started.
   */
  "session.close": z.object({ ...ctx, session_id: z.uuid() }),
  /**
   * Additive (ADR-0213): the running round's events after the `after`th, for an api whose socket to
   * this runner was gone while they were said.
   */
  "session.events": z.object({
    ...ctx,
    session_id: z.uuid(),
    after: z.number().int().nonnegative(),
  }),
  /** `project` is additive (ADR-0079): the runner snapshots the project even when the session is not open here. */
  "session.checkpoint": z.object({
    ...ctx,
    session_id: z.uuid(),
    turn: z.number().int().positive(),
    project: z.uuid(),
    ...inWorktree,
  }),
  "session.restore": z.object({
    ...ctx,
    session_id: z.uuid(),
    turn: z.number().int().positive(),
    project: z.uuid(),
    /** Additive (ADR-0079): the checkpoint's commit, so a fork restores turns it inherited. */
    git_ref: z
      .string()
      .regex(/^[0-9a-f]{7,64}$/)
      .optional(),
    ...inWorktree,
  }),
  "pty.open": z.object({
    ...ctx,
    cols: z.number().int().positive(),
    rows: z.number().int().positive(),
    cwd: z.string(),
    user: z.string(),
    /** Additive (ADR-0073): reattach to a shell the runner still holds (a reload, a closed drawer). */
    pty_id: z.string().optional(),
    /**
     * The project's own environment (spec §5.7 "injected into runner, previews, sessions"), so a
     * dev server started in this shell has what it needs. Additive to §7.6 (ADR-0103).
     */
    env: z.record(z.string(), z.string()).optional(),
  }),
  "pty.input": z.object({ ...ctx, pty_id: z.string(), data: z.string() }),
  "pty.resize": z.object({
    ...ctx,
    pty_id: z.string(),
    cols: z.number().int().positive(),
    rows: z.number().int().positive(),
  }),
  "pty.close": z.object({ ...ctx, pty_id: z.string() }),
  /**
   * Additive (ADR-0199): every shell this person has in this workspace, ended at once with what runs
   * in it. `pty.close` is one shell, and leaves the tmux session behind it for them to come back to;
   * this is for somebody who will not be coming back.
   */
  "pty.end": z.object({ ...ctx }),
  "fs.list": z.object({ ...ctx, project: z.uuid(), path: z.string(), ...mayCut }),
  "fs.read": z.object({
    ...ctx,
    project: z.uuid(),
    path: z.string(),
    /**
     * Additive (ADR-0207): answer with the file's version as well. Asked for, because the answer's
     * schema is strict and an api from before it would refuse one it did not ask for.
     */
    version: z.boolean().optional(),
  }),
  "fs.write": z.object({
    ...ctx,
    project: z.uuid(),
    path: z.string(),
    content: z.string(),
    /** base64 for binary content (uploads); utf8 otherwise. */
    encoding: z.enum(["utf8", "base64"]).optional(),
    /**
     * Additive (ADR-0207): the version the content was made from; null for a file that is not to be
     * there yet. When the file is anything else by now nothing is written and the answer is
     * `conflict`. Left out, the write replaces whatever is there.
     */
    if_match: z.string().nullable().optional(),
  }),
  "fs.stat": z.object({ ...ctx, project: z.uuid(), path: z.string() }),
  "fs.search": z.object({
    ...ctx,
    project: z.uuid(),
    query: z.string(),
    glob: z.string().optional(),
    limit: z.number().int().positive().optional(),
    /** Additive (ADR-0070): the query is a literal unless regex is true; case follows ignoreCase. */
    regex: z.boolean().optional(),
    ignoreCase: z.boolean().optional(),
  }),
  "git.status": z.object({ ...ctx, project: z.uuid(), ...inWorktree, ...mayCut }),
  /**
   * `ref` alone: the working tree (untracked files included, ignores honored) against the ref;
   * with `to`: one ref against another (ADR-0079). Neither: the working tree against HEAD, tracked
   * files only (task 1.5).
   */
  "git.diff": z.object({
    ...ctx,
    project: z.uuid(),
    ref: z.string().optional(),
    to: z.string().optional(),
    ...inWorktree,
    ...mayCut,
  }),
  /** Additive (ADR-0079): a unified patch applied to the working tree, forward or in reverse. */
  "git.apply": z.object({
    ...ctx,
    project: z.uuid(),
    patch: z.string().min(1).max(4_000_000),
    reverse: z.boolean().optional(),
    ...inWorktree,
  }),
  /**
   * Additive (ADR-0227): what a commit of these paths, or of everything, would bring, and a name for
   * exactly that change. The text comes in parts: `from` is the `next` of the answer before, asked
   * with the `change` it was about. A method of its own rather than a field on `git.diff`: a runner
   * from before it would drop the field and leave out what this is there to show.
   */
  "git.change": z.object({
    ...ctx,
    project: z.uuid(),
    paths: z.array(z.string()).optional(),
    change: changeName.optional(),
    from: z.number().int().nonnegative().optional(),
  }),
  "git.commit": z.object({
    ...ctx,
    project: z.uuid(),
    message: z.string(),
    paths: z.array(z.string()).optional(),
    /** Additive (ADR-0227): only this change, and a refusal when the files are no longer it. */
    change: changeName.optional(),
    /** Additive (ADR-0070): the committer identity; the api passes the member's. */
    author: z.object({ name: z.string().min(1), email: z.string().min(1) }).optional(),
  }),
  "git.push": z.object({
    ...ctx,
    project: z.uuid(),
    branch: branchName.optional(),
    /** Additive (ADR-0070): credentials for the push, the same shapes as a clone's. */
    auth: z
      .discriminatedUnion("kind", [
        z.object({
          kind: z.literal("token"),
          username: z.string().min(1).optional(),
          token: z.string().min(1),
        }),
        z.object({ kind: z.literal("ssh"), privateKey: z.string().min(1) }),
        /**
         * A connection's token, with the origins (`https://github.com`) it may be shown to: what
         * the push is about to reach has to be one of them. A kind of its own rather than a field
         * of `token`, so that a runner from before it refuses the push instead of not looking
         * (ADR-0200).
         */
        z.object({
          kind: z.literal("connection"),
          username: z.string().min(1).optional(),
          token: z.string().min(1),
          origins: z.array(z.string().min(1)).min(1),
        }),
      ])
      .optional(),
  }),
  "git.branch": z.object({
    ...ctx,
    project: z.uuid(),
    name: branchName.optional(),
    create: z.boolean().optional(),
  }),
  /**
   * Land a branch on another one (spec §5.7 "merge queue with rebase, conflict detection"; task
   * 3.15). Additive to §7.6's git.* list (ADR-0131): a queue has to rebase and fast-forward as one
   * operation on the runner, because two of them racing from the api side is the thing a queue
   * exists to prevent.
   */
  "git.merge": z.object({
    ...ctx,
    project: z.uuid(),
    branch: branchName,
    /** The branch it lands on; the project's default branch when absent. */
    into: branchName.optional(),
    /** Rebase the branch onto `into` first. On by default: a queue lands in order. */
    rebase: z.boolean().optional(),
  }),
  // Additive (ADR-0069): a project's directory on the runner, created from nothing, a clone, or an
  // upload, with .perch/project.json and devcontainer.json read back.
  "project.setup": z.object({
    ...ctx,
    project: z.uuid(),
    source: z.discriminatedUnion("kind", [
      z.object({ kind: z.literal("empty"), defaultBranch: z.string().min(1).optional() }),
      z.object({ kind: z.literal("upload") }),
      z.object({
        kind: z.literal("clone"),
        url: z.string().min(1),
        branch: z.string().min(1).optional(),
        auth: z
          .discriminatedUnion("kind", [
            z.object({
              kind: z.literal("token"),
              username: z.string().min(1).optional(),
              token: z.string().min(1),
            }),
            z.object({ kind: z.literal("ssh"), privateKey: z.string().min(1) }),
          ])
          .optional(),
      }),
    ]),
    /** Run devcontainer.json's postCreateCommand after a clone or upload (default true). */
    postCreate: z.boolean().optional(),
  }),
  "project.remove": z.object({ ...ctx, project: z.uuid() }),
  /**
   * Re-read a project's checked-in files without touching the checkout (task 2.18, ADR-0111).
   * `.perch/project.json` is the project's own document: it changes with a pull or an edit, and
   * before this the only way Perch noticed was to set the project up again.
   */
  "project.config": z.object({
    ...ctx,
    project: z.uuid(),
    /** Additive (ADR-0216): then the devcontainer's postCreateCommand is run, as setup runs it. */
    postCreate: z.boolean().optional(),
  }),
  "worktree.create": z.object({
    ...ctx,
    project: z.uuid(),
    branch: branchName,
    base: z.string().optional(),
  }),
  /**
   * Refused while the worktree holds something no commit or branch has (ADR-0202), unless `discard`
   * says that what is in it may go.
   */
  "worktree.remove": z.object({
    ...ctx,
    project: z.uuid(),
    branch: branchName,
    discard: z.boolean().optional(),
  }),
  /**
   * Additive (ADR-0202): where a branch is checked out and what is there that is not committed, and
   * with `diff` also the tree a commit of it would have, and all it would change. A method of its own
   * rather than a `worktree` on `git.status`: a runner from before it says it has no such method,
   * where a field it does not know would be dropped and the answer be about the project's own
   * directory. `since` asks for what the whole branch would bring (ADR-0213): from where it left the
   * first of these branches that is here, its own commits included.
   */
  "worktree.status": z.object({
    ...ctx,
    project: z.uuid(),
    branch: branchName,
    diff: z.boolean().optional(),
    since: z.array(branchName).max(4).optional(),
  }),
  /**
   * Additive (ADR-0202): commits everything in a branch's worktree, if it is still that `tree`. The one
   * method that commits a worktree, so that nothing is committed there that was not read first.
   */
  "worktree.commit": z.object({
    ...ctx,
    project: z.uuid(),
    branch: branchName,
    tree: treeName,
    message: z.string().min(1),
    author: z.object({ name: z.string().min(1), email: z.string().min(1) }).optional(),
  }),
  /**
   * `owners` asks for the address and the owner of each port too. An api from before they were there
   * takes no answer that has them, so they are only given when asked for (ADR-0209).
   */
  "ports.list": z.object({ ...ctx, owners: z.boolean().optional() }),
  "http.open": z.object({
    ...ctx,
    port: z.number().int().min(1).max(65535),
    path: z.string(),
    method: z.string(),
    headers: z.array(z.tuple([z.string(), z.string()])),
    upgrade: z.boolean().optional(),
    protocols: z.string().nullable().optional(),
    /** The one project it may reach, for a share of it; any of the workspace's otherwise. */
    project: z.uuid().optional(),
    /**
     * The api acknowledges what it takes of the answer, and is sent no more than this much ahead of it
     * (`TUNNEL_WINDOW`). A runner that does the same with the request says so in what it answers.
     */
    window: z.number().int().positive().optional(),
  }),
  /**
   * A picture of a page the dev server is serving (spec §5.6 "Screenshot via headless Chromium in
   * the runner"; task 2.16, ADR-0108). Additive to §7.6: the runner is where the port is.
   */
  "preview.screenshot": z.object({
    ...ctx,
    /** The project whose page it is; any of the workspace's otherwise. */
    project: z.uuid().optional(),
    port: z.number().int().min(1).max(65535),
    path: z.string(),
    width: z.number().int().min(200).max(4000).optional(),
    height: z.number().int().min(200).max(4000).optional(),
  }),
  /**
   * Start a project's dev server (task 4.8, ADR-0154). Additive to §7.6, for the same reason
   * `preview.screenshot` is: the process belongs on the machine the port is on. The runner holds it
   * and its log, so pressing Start twice is not two dev servers and closing the tab is not none.
   */
  "preview.start": z.object({
    ...ctx,
    project: z.uuid(),
    command: z.string().min(1),
    /** The project's own environment (spec §5.7), the way pty.open takes it. */
    env: z.record(z.string(), z.string()).optional(),
  }),
  /** Stop it again, with everything it started (task 4.8). */
  "preview.stop": z.object({ ...ctx, project: z.uuid() }),
  /** Is it running, and what has it said (task 4.8)? */
  "preview.status": z.object({ ...ctx, project: z.uuid() }),
  /**
   * An MCP server that runs inside the runner (spec §7.6 "mcp.spawn {command, args} → stream
   * token"; task 3.24). `project` is the same optional shape `exec` takes (ADR-0135): named, the
   * server runs in that project's directory, which is where a project's own tools expect to be.
   */
  "mcp.spawn": z.object({
    ...ctx,
    command: z.string(),
    args: z.array(z.string()),
    project: z.uuid().optional(),
  }),
  exec: z.object({
    ...ctx,
    command: z.string(),
    /**
     * Where to run it. §7.6 writes this as required; it is optional here, and a caller that names
     * a `project` instead gets that project's directory (task 3.18, ADR-0135). Which directory a
     * project is in is the runner's business, and an api that has to know is an api that has to
     * agree with it.
     */
    cwd: z.string().optional(),
    project: z.uuid().optional(),
    timeout: z.number().int().positive(),
    /** Additive (ADR-0213): a name for this run, for `exec.cancel` to end it by. */
    id: z.uuid().optional(),
  }),
  /** Additive (ADR-0213): ends a command that is running, with everything it started. */
  "exec.cancel": z.object({ ...ctx, id: z.uuid() }),
} as const;

/**
 * The api's answer to `runner.register` (a JSON-RPC request, the first message on the socket). A
 * runner from before ADR-0205 refuses an answer with a field it does not know, so whatever is added
 * here is sent only to one that says its `instance`.
 */
export const runnerRegisterResultSchema = z.object({
  runner_id: z.uuid(),
  /** The per-connection secret the api mints capability tokens with (runner-cap.ts). */
  cap_secret: z.string().min(1),
  heartbeat_ms: z.number().int().positive(),
  /** The user a local or remote runner serves; null for hosted runners. */
  owner_user_id: z.uuid().nullable(),
  /** The api's clock, ms since the epoch: what the runner holds capability tokens' expiry to. */
  api_time_ms: z.number().int().positive().optional(),
});
export type RunnerRegisterResult = z.infer<typeof runnerRegisterResultSchema>;

/**
 * The close code of a control socket whose place another machine has taken, with the same connect
 * token (ADR-0205). Whoever gets it stops; anything else is a connection to open again.
 */
export const RUNNER_REPLACED_CLOSE = 4409;

/**
 * The largest message a runner sends on its control socket. The api's end closes on one of 16 MB, and
 * with it goes what everybody else has under way there, so an answer that is larger is an error for
 * the call that asked and for no other (ADR-0216).
 */
export const RUNNER_MESSAGE_LIMIT = 15 * 1024 * 1024;

/** Heartbeat period the api asks for; three missed heartbeats close the connection. */
export const RUNNER_HEARTBEAT_MS = 15_000;
/** A runner must register this soon after the socket opens. */
export const RUNNER_REGISTER_TIMEOUT_MS = 5_000;

export type RunnerToApiMethod = keyof typeof runnerToApiParams & string;
export type ApiToRunnerMethod = keyof typeof apiToRunnerParams & string;
export type RunnerMethod = RunnerToApiMethod | ApiToRunnerMethod;

/** What preview.screenshot returns (task 2.16): a PNG, base64, and the viewport it was taken at. */
export const screenshotResultSchema = z
  .object({
    png: z.string().min(1),
    width: z.number().int().positive(),
    height: z.number().int().positive(),
    /**
     * What the page said while it was being looked at (task 3.21). Absent from a runner that
     * predates it; a preflight without it reports the picture and no verdict rather than a pass.
     */
    console: z
      .array(z.object({ level: z.string(), text: z.string() }))
      .max(500)
      .optional(),
    failed: z
      .array(z.object({ url: z.string(), status: z.number().int() }))
      .max(200)
      .optional(),
  })
  .strict();
export type ScreenshotResult = z.infer<typeof screenshotResultSchema>;

/**
 * What preview.start, preview.stop and preview.status all answer with (task 4.8): whether a dev
 * server is running for the project, and the tail of what it has written. `started` says whether
 * this call was the one that started it — pressing Start on a project that is already serving is
 * not an error, it is a no-op with a truthful answer.
 */
export const previewProcessSchema = z.object({
  running: z.boolean(),
  started: z.boolean(),
  pid: z.number().int().positive().nullable(),
  command: z.string().nullable(),
  started_at: z.string().nullable(),
  exit_code: z.number().int().nullable(),
  /** The last few KiB of the dev server's output, so a failure to start says why. */
  log: z.string(),
});
export type PreviewProcess = z.infer<typeof previewProcessSchema>;

/** What project.setup returns: the checkout facts and the two files, parsed but not yet validated. */
export const projectSetupResultSchema = z
  .object({
    path: z.string(),
    defaultBranch: z.string().nullable(),
    head: z.string().nullable(),
    config: z.unknown().nullable(),
    configError: z.string().optional(),
    devcontainer: z.unknown().nullable(),
    devcontainerError: z.string().optional(),
    postCreate: z
      .object({ command: z.string(), exitCode: z.number().int(), output: z.string() })
      .optional(),
  })
  .strict();
export type ProjectSetupResult = z.infer<typeof projectSetupResultSchema>;

/** What project.config returns: the same two files, re-read where they are. */
export const projectConfigResultSchema = projectSetupResultSchema.pick({
  config: true,
  configError: true,
  devcontainer: true,
  devcontainerError: true,
  postCreate: true,
});
export type ProjectConfigResult = z.infer<typeof projectConfigResultSchema>;

/** Results of the fs, git, ports, and exec methods (task 1.5, ADR-0070): what the api validates. */
export const fsEntrySchema = z.object({
  name: z.string(),
  type: z.enum(["file", "dir", "symlink", "other"]),
  size: z.number().int().nonnegative(),
  mtime: z.string(),
});
export const fsListResultSchema = z
  .object({
    entries: z.array(fsEntrySchema),
    /** There is more in the directory than these (ADR-0216). */
    truncated: z.boolean().optional(),
  })
  .strict();
export const fsReadResultSchema = z
  .object({
    content: z.string(),
    encoding: z.enum(["utf8", "base64"]),
    size: z.number().int().nonnegative(),
    truncated: z.boolean(),
    /** Which bytes these are (ADR-0207), for `if_match`. Absent when only part of the file was read. */
    version: z.string().optional(),
  })
  .strict();
export const fsWriteResultSchema = z.object({
  bytes: z.number().int().nonnegative(),
  /** What the file is now; absent for one larger than a read, and from a runner older than ADR-0207. */
  version: z.string().optional(),
});
export const fsStatResultSchema = z
  .object({
    exists: z.boolean(),
    type: z.enum(["file", "dir", "symlink", "other"]).optional(),
    size: z.number().int().nonnegative().optional(),
    mtime: z.string().optional(),
  })
  .strict();
export const fsSearchResultSchema = z
  .object({
    matches: z.array(
      z.object({
        path: z.string(),
        line: z.number().int().positive(),
        column: z.number().int().positive(),
        text: z.string(),
      }),
    ),
    truncated: z.boolean(),
    tookMs: z.number().nonnegative(),
    engine: z.enum(["ripgrep", "builtin"]),
  })
  .strict();
export const gitStatusResultSchema = z
  .object({
    branch: z.string().nullable(),
    tracking: z.string().nullable(),
    ahead: z.number().int().nonnegative(),
    behind: z.number().int().nonnegative(),
    clean: z.boolean(),
    files: z.array(z.object({ path: z.string(), index: z.string(), workingTree: z.string() })),
    /** More has changed than these (ADR-0216). */
    truncated: z.boolean().optional(),
  })
  .strict();
export const gitDiffResultSchema = z
  .object({
    diff: z.string(),
    files: z.array(
      z.object({
        path: z.string(),
        additions: z.number().int().nonnegative(),
        deletions: z.number().int().nonnegative(),
        binary: z.boolean(),
      }),
    ),
    /** Additive (ADR-0079): the same diff as one FileDiff per file, hunks intact. */
    patches: z.array(fileDiffSchema),
    /** Some of `files` were too much to show, and are in neither the diff nor the patches (ADR-0216). */
    truncated: z.boolean().optional(),
  })
  .strict();
export const gitApplyResultSchema = z.object({ files: z.array(z.string()) }).strict();
export const sessionCheckpointResultSchema = z.object({ git_ref: z.string().min(1) }).strict();
export const sessionRestoreResultSchema = z
  .object({ git_ref: z.string().min(1), files: z.array(z.string()) })
  .strict();
export const gitChangeResultSchema = z
  .object({ change: z.string(), diff: z.string(), next: z.number().int().nullable() })
  .strict();
export type GitCommitResult = z.infer<typeof gitCommitResultSchema>;
export const gitCommitResultSchema = z
  .object({
    commit: z.string(),
    branch: z.string(),
    summary: z.object({
      changes: z.number().int().nonnegative(),
      insertions: z.number().int().nonnegative(),
      deletions: z.number().int().nonnegative(),
    }),
  })
  .strict();
export const gitPushResultSchema = z
  .object({ pushed: z.literal(true), remote: z.string(), branch: z.string(), output: z.string() })
  .strict();
export const gitBranchResultSchema = z
  .object({
    current: z.string().nullable(),
    branches: z.array(z.string()),
    created: z.boolean().optional(),
  })
  .strict();
export const worktreeCreateResultSchema = z
  .object({ path: z.string(), branch: z.string() })
  .strict();
export const worktreeRemoveResultSchema = z.object({ removed: z.boolean() }).strict();
export const worktreeStatusResultSchema = z
  .object({
    /** The directory it is checked out in; null when it is checked out nowhere. */
    path: z.string().nullable(),
    /** Whether that is the branch's own directory (`worktree.create`'s), not the project's. */
    own: z.boolean(),
    /** What is checked out there now: an agent may have gone on to another branch, or to none. */
    branch: z.string().nullable(),
    /** What git calls changed there, up to a hundred names, and how many there are. */
    files: z.array(z.string()),
    changed: z.number().int().nonnegative(),
    /** With `diff`, when something is changed or `since` is given: what a commit of it would hold. */
    tree: z.string().optional(),
    diff: z.string().optional(),
  })
  .strict();
export type WorktreeStatusResult = z.infer<typeof worktreeStatusResultSchema>;
export const worktreeCommitResultSchema = z
  .object({ commit: z.string(), branch: z.string() })
  .strict();

/** What landing a branch did, or why it could not (task 3.15). */
export const gitMergeResultSchema = z
  .object({
    merged: z.boolean(),
    /** The commit `into` now points at, when it moved. */
    head: z.string().optional(),
    /** True when git refused because the two sides disagree, rather than because of a mistake. */
    conflict: z.boolean().optional(),
    /** git's own words, for the card and for the agent that has to fix it. */
    reason: z.string().optional(),
  })
  .strict();

export type GitMergeResult = z.infer<typeof gitMergeResultSchema>;
export const portsListResultSchema = z
  .object({
    ports: z.array(
      z.object({ port: z.number().int().min(1).max(65535), pid: z.number().int().optional() }),
    ),
  })
  .strict();
/** The same, asked with `owners`; a runner from before that was there says no more than the above. */
export const ownedPortsResultSchema = z.object({ ports: z.array(listeningPortSchema) });
export const execResultSchema = z
  .object({
    exitCode: z.number().int().nullable(),
    stdout: z.string(),
    stderr: z.string(),
    timedOut: z.boolean(),
    durationMs: z.number().nonnegative(),
  })
  .strict();
export type ExecResult = z.infer<typeof execResultSchema>;

/** session.create's answer (task 1.9, ADR-0075): the engine's own session id, the agent, and its modes. */
export const sessionCreateResultSchema = z
  .object({
    engine_session_id: z.string().optional(),
    agent: z.object({ id: z.string(), name: z.string() }).optional(),
    modes: z
      .object({
        current: z.string(),
        available: z.array(z.object({ id: z.string(), name: z.string() })),
      })
      .optional(),
    /** Whether the engine has what was said in this session before (ADR-0213). */
    resumed: z.boolean().optional(),
    /** Which attachments a turn may have here; a runner that does not say takes none (ADR-0213). */
    takes: z.array(z.enum(SESSION_FILE_KINDS)).optional(),
  })
  .strict();
export type SessionCreateResult = z.infer<typeof sessionCreateResultSchema>;
/** session.send answers as soon as the round started; its events arrive as session.event notifications. */
export const sessionSendResultSchema = z.object({ started: z.boolean() }).strict();
export const sessionPermissionResultSchema = z.object({ answered: z.boolean() }).strict();
export const sessionCancelResultSchema = z.object({ cancelled: z.boolean() }).strict();
/** What of a round is still known, oldest first: what is missing before the first was let go of. */
export const sessionEventsResultSchema = z
  .object({
    events: z.array(z.object({ n: z.number().int().positive(), event: engineEventSchema })),
  })
  .strict();

/** Methods whose result is a stream token for a data socket at /api/runner/stream/{token}. */
export const STREAM_TOKEN_METHODS = ["pty.open", "http.open", "mcp.spawn"] as const;
export const streamTokenResultSchema = z
  .object({ stream_token: z.string().min(1), pty_id: z.string().optional() })
  .strict();
/** http.open's answer. With a window, the runner acknowledges what it takes of the request's body. */
export const httpOpenResultSchema = z.object({
  stream_token: z.string().min(1),
  window: z.number().int().positive().optional(),
});
/** pty.open's answer: the stream token and the shell's id, for input, resize, close, and reattach. */
export const ptyOpenResultSchema = z
  .object({
    stream_token: z.string().min(1),
    pty_id: z.string().min(1),
    /** Whether an existing shell was reattached (its scrollback is replayed on the stream). */
    reattached: z.boolean(),
  })
  .strict();
export type PtyOpenResult = z.infer<typeof ptyOpenResultSchema>;
/** How long the runner waits for the api to open a stream it announced. */
export const STREAM_OPEN_TIMEOUT_MS = 15_000;

export const jsonRpcRequestSchema = z
  .object({
    jsonrpc: z.literal("2.0"),
    id: jsonRpcIdSchema,
    method: z.string(),
    params: z.unknown().optional(),
  })
  .strict();
export const jsonRpcNotificationSchema = z
  .object({ jsonrpc: z.literal("2.0"), method: z.string(), params: z.unknown().optional() })
  .strict();
export const jsonRpcErrorSchema = z
  .object({ code: z.number().int(), message: z.string(), data: z.unknown().optional() })
  .strict();
export const jsonRpcResponseSchema = z
  .object({
    jsonrpc: z.literal("2.0"),
    id: jsonRpcIdSchema.nullable(),
    result: z.unknown().optional(),
    error: jsonRpcErrorSchema.optional(),
  })
  .strict();
export const jsonRpcMessageSchema = z.union([
  jsonRpcRequestSchema,
  jsonRpcNotificationSchema,
  jsonRpcResponseSchema,
]);
export type JsonRpcRequest = z.infer<typeof jsonRpcRequestSchema>;
export type JsonRpcNotification = z.infer<typeof jsonRpcNotificationSchema>;
export type JsonRpcResponse = z.infer<typeof jsonRpcResponseSchema>;
export type JsonRpcMessage = z.infer<typeof jsonRpcMessageSchema>;

/**
 * The files of a project that Perch itself reads (`project.setup`, `project.config`). A runner that
 * sees one of them change says so with `fs.changed`, whoever changed it (ADR-0216).
 */
export const DEVCONTAINER_FILES = [
  ".devcontainer/devcontainer.json",
  ".devcontainer.json",
] as const;
export const PROJECT_CONFIG_FILE = ".perch/project.json";
export const PROJECT_FILES: readonly string[] = [PROJECT_CONFIG_FILE, ...DEVCONTAINER_FILES];

export const JSON_RPC_ERRORS = {
  parse: -32700,
  invalidRequest: -32600,
  methodNotFound: -32601,
  invalidParams: -32602,
  internal: -32603,
  /** Perch: capability token missing or invalid. */
  unauthorized: -32001,
  /** Perch: a local runner refusing a user other than its owner without a grant. */
  forbidden: -32003,
  /** Perch: a write was based on a file that has changed since (ADR-0207). */
  conflict: -32409,
  /** Perch: the answer is more than one message can hold (ADR-0216). */
  tooLarge: -32413,
  /** Perch: the runner has no such session open, so the api is to open it again (ADR-0213). */
  unknownSession: -32404,
  /** Perch: policy engine denied the request (exec, git push, …). */
  policyViolation: -32451,
} as const;

/** Parses a request's params against the method's schema. */
export function parseRunnerParams<M extends RunnerMethod>(
  method: M,
  params: unknown,
): z.infer<(typeof runnerToApiParams & typeof apiToRunnerParams)[M]> {
  const all = { ...runnerToApiParams, ...apiToRunnerParams };
  return all[method].parse(params) as z.infer<
    (typeof runnerToApiParams & typeof apiToRunnerParams)[M]
  >;
}

export function isRunnerMethod(method: string): method is RunnerMethod {
  return Object.hasOwn(runnerToApiParams, method) || Object.hasOwn(apiToRunnerParams, method);
}

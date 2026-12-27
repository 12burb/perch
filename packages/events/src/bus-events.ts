/**
 * The bus event catalog (spec §7.7). Every state change in Perch emits exactly one of these; WS fan-out,
 * inbox, webhooks, and audit subscribe. Payload schemas are Zod so publishers are validated at the boundary
 * and subscribers get typed events.
 */
import { z } from "zod";

const uuid = z.uuid();
const memberType = z.enum(["user", "bot"]);
const actorType = z.enum(["user", "bot", "system", "runner"]);

export const actorSchema = z.object({ type: actorType, id: uuid.optional() }).strict();
export type Actor = z.infer<typeof actorSchema>;

const ws = { workspaceId: uuid };

export const busEventPayloads = {
  "workspace.updated": z.object({ ...ws, changes: z.array(z.string()).optional() }),
  "member.added": z.object({ ...ws, userId: uuid, role: z.string() }),
  "member.removed": z.object({ ...ws, userId: uuid }),
  "member.role_changed": z.object({
    ...ws,
    userId: uuid,
    role: z.string(),
    previousRole: z.string(),
  }),
  /**
   * An invite made, and one withdrawn before anybody used it (ADR-0199). Ids and the role only: the
   * whole workspace hears this topic, and whose address it went to is for the people who may invite.
   */
  "invite.created": z.object({ ...ws, inviteId: uuid, role: z.string() }),
  "invite.cancelled": z.object({ ...ws, inviteId: uuid }),
  /** What somebody is called, or by which name, changed. The instance's: one has a name everywhere. */
  "user.updated": z.object({ userId: uuid, changes: z.array(z.string()) }),
  "project.created": z.object({ ...ws, projectId: uuid }),
  "project.updated": z.object({ ...ws, projectId: uuid, changes: z.array(z.string()).optional() }),
  "project.deleted": z.object({ ...ws, projectId: uuid }),
  // workspaceId is null for the shared hosted runner (PERCH_RUNNER_MODE=shared, ADR-0067).
  "runner.registered": z.object({
    workspaceId: uuid.nullable(),
    runnerId: uuid,
    kind: z.enum(["hosted", "local", "remote"]),
  }),
  // Asked of the supervisor because somebody needs it (ADR-0205). No runnerId before the first start.
  "runner.starting": z.object({
    ...ws,
    runnerId: uuid.optional(),
    state: z.enum(["starting", "pulling"]),
  }),
  /** A machine of somebody's own may connect from here on, with a token only they were shown (ADR-0228). */
  "runner.token_created": z.object({
    ...ws,
    runnerId: uuid,
    ownerId: uuid,
    kind: z.enum(["local", "remote"]),
  }),
  "runner.removed": z.object({ ...ws, runnerId: uuid }),
  "runner.online": z.object({ workspaceId: uuid.nullable(), runnerId: uuid }),
  "runner.offline": z.object({
    workspaceId: uuid.nullable(),
    runnerId: uuid,
    reason: z.string().optional(),
  }),
  "channel.created": z.object({ ...ws, channelId: uuid, type: z.string() }),
  "channel.updated": z.object({ ...ws, channelId: uuid, changes: z.array(z.string()).optional() }),
  "channel.archived": z.object({ ...ws, channelId: uuid }),
  "message.created": z.object({
    ...ws,
    channelId: uuid,
    messageId: uuid,
    threadRootId: uuid.optional(),
    /** A reply that was also sent to the channel (ADR-0215). */
    inChannel: z.boolean().optional(),
    authorType: z.enum(["user", "bot", "system"]),
    authorId: uuid,
  }),
  "message.updated": z.object({
    ...ws,
    channelId: uuid,
    messageId: uuid,
    /** The people it names now and did not before: an edit, or a bot's answer that is finished. */
    named: z.array(uuid).optional(),
    /** And those it did name and does not any more: their count of mentions is one less. */
    unnamed: z.array(uuid).optional(),
  }),
  "message.deleted": z.object({ ...ws, channelId: uuid, messageId: uuid }),
  "reaction.added": z.object({
    ...ws,
    channelId: uuid,
    messageId: uuid,
    emoji: z.string(),
    memberType,
    memberId: uuid,
  }),
  "reaction.removed": z.object({
    ...ws,
    channelId: uuid,
    messageId: uuid,
    emoji: z.string(),
    memberType,
    memberId: uuid,
  }),
  "thread.facts_updated": z.object({ ...ws, threadRootId: uuid, key: z.string() }),
  "read_state.updated": z.object({
    ...ws,
    userId: uuid,
    channelId: uuid,
    lastReadMessageId: uuid.optional(),
  }),
  /**
   * Somebody pressed Stop on a running agent (spec §5.7 "agent presence … with a kill switch";
   * task 3.19, ADR-0136). `stopped` is false when there was nothing left to stop.
   */
  "agent.stopped": z.object({
    ...ws,
    kind: z.enum(["session", "bot"]),
    agentId: uuid,
    stopped: z.boolean(),
  }),
  "presence.changed": z.object({
    ...ws,
    userId: uuid,
    status: z.enum(["online", "away", "offline"]),
  }),
  typing: z.object({
    ...ws,
    channelId: uuid,
    threadRootId: uuid.optional(),
    memberType,
    memberId: uuid,
  }),
  /**
   * A bot made, changed or taken away (ADR-0228): ids, and the names of what changed. A private bot's
   * go to its owner's topic, since that there is one is nobody else's to know.
   */
  "bot.created": z.object({ ...ws, botId: uuid, level: z.string() }),
  "bot.updated": z.object({ ...ws, botId: uuid, changes: z.array(z.string()) }),
  "bot.deleted": z.object({ ...ws, botId: uuid }),
  "bot.installed": z.object({ ...ws, botId: uuid, channelId: uuid }),
  "bot.uninstalled": z.object({ ...ws, botId: uuid, channelId: uuid }),
  /** A bearer that speaks as the bot, minted or revoked (ADR-0221): its id and scopes, never its name. */
  "bot.token_created": z.object({
    ...ws,
    botId: uuid,
    tokenId: uuid,
    scopes: z.array(z.string()),
  }),
  "bot.token_revoked": z.object({ ...ws, botId: uuid, tokenId: uuid }),
  "bot.run_started": z.object({ ...ws, botId: uuid, runId: uuid, trigger: z.string() }),
  "bot.run_finished": z.object({ ...ws, botId: uuid, runId: uuid, costUsd: z.number().optional() }),
  "bot.run_failed": z.object({ ...ws, botId: uuid, runId: uuid, error: z.string() }),
  /**
   * A bot wants to call a tool a person has to say yes to (spec §3.5 "tool marked
   * requires_permission returns pending + inbox item, completes on approval"; task 3.6).
   */
  "bot.permission_requested": z.object({
    ...ws,
    botId: uuid,
    callId: uuid,
    channelId: uuid,
    /** `provider/tool`, which is what the person is being asked about. */
    tool: z.string(),
    /** Whose turn asked for it; null when a schedule or a webhook did, and the owner is asked. */
    requestedBy: uuid.nullable(),
  }),
  "bot.permission_answered": z.object({
    ...ws,
    botId: uuid,
    callId: uuid,
    decision: z.enum(["approved", "denied"]),
  }),
  "bot.chain_hop": z.object({
    ...ws,
    chainId: uuid,
    threadRootId: uuid,
    hop: z.number().int().nonnegative(),
    fromType: memberType,
    fromId: uuid,
    toBotId: uuid,
    mode: z.enum(["consult", "handoff", "fanout"]),
  }),
  "bot.chain_breaker": z.object({
    ...ws,
    chainId: uuid,
    threadRootId: uuid,
    reason: z.string(),
  }),
  "session.created": z.object({
    ...ws,
    sessionId: uuid,
    projectId: uuid,
    userId: uuid,
    engine: z.string(),
  }),
  /** A person's turn started a round (task 1.8, ADR-0074); the text itself is in the replay. */
  "session.turn": z.object({
    ...ws,
    sessionId: uuid,
    seq: z.number().int(),
    userId: uuid,
    preview: z.string().max(200),
  }),
  /** The session's status changed (idle, running, needs_you, stopped, error, ended). */
  "session.status": z.object({ ...ws, sessionId: uuid, status: z.string() }),
  "session.delta": z.object({ ...ws, sessionId: uuid, seq: z.number().int(), delta: z.string() }),
  "session.tool_call": z.object({
    ...ws,
    sessionId: uuid,
    seq: z.number().int(),
    callId: z.string(),
    name: z.string(),
  }),
  "session.tool_result": z.object({
    ...ws,
    sessionId: uuid,
    seq: z.number().int(),
    callId: z.string(),
    changedFiles: z.array(z.string()).optional(),
  }),
  "session.permission_requested": z.object({
    ...ws,
    sessionId: uuid,
    seq: z.number().int(),
    permissionId: z.string(),
    tool: z.string(),
  }),
  "session.permission_answered": z.object({
    ...ws,
    sessionId: uuid,
    permissionId: z.string(),
    answer: z.enum(["allow", "always", "deny"]),
    userId: uuid.optional(),
  }),
  "session.usage": z.object({
    ...ws,
    sessionId: uuid,
    seq: z.number().int(),
    inputTokens: z.number().int().nonnegative(),
    outputTokens: z.number().int().nonnegative(),
    costUsd: z.number().nonnegative(),
  }),
  /** With `stopped`, because somebody ended the round and not because the agent was done (ADR-0213). */
  "session.done": z.object({
    ...ws,
    sessionId: uuid,
    seq: z.number().int(),
    stopped: z.literal(true).optional(),
  }),
  "session.error": z.object({ ...ws, sessionId: uuid, seq: z.number().int(), message: z.string() }),
  "diff.applied": z.object({
    ...ws,
    sessionId: uuid,
    turn: z.number().int().optional(),
    files: z.array(z.string()),
  }),
  "checkpoint.created": z.object({
    ...ws,
    sessionId: uuid,
    turn: z.number().int(),
    gitRef: z.string(),
  }),
  "checkpoint.restored": z.object({
    ...ws,
    sessionId: uuid,
    turn: z.number().int(),
    gitRef: z.string(),
  }),
  "connection.created": z.object({ ...ws, connectionId: uuid, provider: z.string() }),
  /** A new token, or one that works again after it did not. */
  "connection.refreshed": z.object({ ...ws, connectionId: uuid, provider: z.string() }),
  "connection.revoked": z.object({ ...ws, connectionId: uuid, provider: z.string() }),
  /** Refused by its provider, or run out: somebody has to connect it again. Not one that is only down. */
  "connection.failed": z.object({
    ...ws,
    connectionId: uuid,
    provider: z.string(),
    error: z.string(),
  }),
  "connection.grant_added": z.object({
    ...ws,
    connectionId: uuid,
    grantId: uuid,
    subjectType: z.enum(["bot", "automation", "session"]),
    subjectId: uuid,
    /** What came of it, limits it had already included. Null is every tool, none to ask for, everywhere. */
    allowedTools: z.array(z.string()).nullable().optional(),
    requiresPermission: z.array(z.string()).nullable().optional(),
    channels: z.array(z.string()).nullable().optional(),
    obo: z.boolean().optional(),
  }),
  "connection.grant_removed": z.object({ ...ws, connectionId: uuid, grantId: uuid }),
  /** A stdio server a project's runner hosts. Not its command, which can have a key in it. */
  "mcp_server.created": z.object({ ...ws, mcpServerId: uuid, projectId: uuid, name: z.string() }),
  "mcp_server.deleted": z.object({
    ...ws,
    mcpServerId: uuid,
    projectId: uuid.nullable(),
    name: z.string(),
  }),
  /** A deploy asked for from the IDE (spec §5.5; task 2.15); the card in the thread is its record. */
  "deploy.started": z.object({
    ...ws,
    projectId: uuid,
    provider: z.string(),
    deploymentId: z.string(),
    target: z.enum(["preview", "production"]),
    state: z.enum(["queued", "building", "ready", "error", "canceled"]),
    url: z.string().optional(),
    messageId: uuid,
  }),
  "tools.called": z.object({
    ...ws,
    connectionId: uuid.optional(),
    /** A runner-local server instead of a connection (task 3.24): one of the two, never both. */
    mcpServerId: uuid.optional(),
    tool: z.string(),
    callerType: actorType,
    callerId: uuid.optional(),
    argsHash: z.string(),
    /**
     * What came of it. `denied` is Perch's no and `refused` the provider's; `unreachable` had no
     * answer of any use, and `timed_out` none in the time a call has, so the provider was told to
     * stop and may have done it all the same. `error` is in rows from before those three.
     */
    outcome: z.enum(["ok", "refused", "unreachable", "timed_out", "denied", "pending", "error"]),
  }),
  "preview.port_detected": z.object({
    ...ws,
    /** Absent for laptop mode's own runner, which has no row and so no id to give. */
    runnerId: uuid.optional(),
    projectId: uuid.optional(),
    port: z.number().int().min(1).max(65535),
  }),
  "preview.share_created": z.object({
    ...ws,
    shareId: uuid,
    projectId: uuid,
    port: z.number().int(),
  }),
  "preview.share_revoked": z.object({ ...ws, shareId: uuid }),
  "work_item.created": z.object({ ...ws, projectId: uuid, workItemId: uuid }),
  "work_item.updated": z.object({
    ...ws,
    projectId: uuid,
    workItemId: uuid,
    changes: z.array(z.string()).optional(),
  }),
  "work_item.state_changed": z.object({
    ...ws,
    projectId: uuid,
    workItemId: uuid,
    state: z.string(),
    previousState: z.string(),
  }),
  "work_item.assigned": z.object({
    ...ws,
    projectId: uuid,
    workItemId: uuid,
    assigneeType: z.string().optional(),
    assigneeId: uuid.optional(),
  }),
  /**
   * The planning around the items (spec §4 "cycles… modules… saved views"; task 3.26). Additive to
   * §7.7's catalog for the same reason as the rest: §4 names the features and not their events.
   * A board that is watching a project wants to know when its cycles move, not only its cards.
   */
  "cycle.created": z.object({ ...ws, projectId: uuid, cycleId: uuid }),
  "cycle.updated": z.object({ ...ws, projectId: uuid, cycleId: uuid, status: z.string() }),
  "cycle.closed": z.object({
    ...ws,
    projectId: uuid,
    cycleId: uuid,
    /** What was still open when it closed, and therefore rolled over. */
    carriedOver: z.number().int(),
  }),
  "module.created": z.object({ ...ws, projectId: uuid, moduleId: uuid }),
  "module.updated": z.object({ ...ws, projectId: uuid, moduleId: uuid }),
  "view.saved": z.object({
    ...ws,
    projectId: uuid.optional(),
    viewId: uuid,
    layout: z.string(),
    shared: z.boolean(),
  }),
  "view.removed": z.object({ ...ws, viewId: uuid }),
  /**
   * Race mode (spec §5.7; task 3.16). Additive to §7.7's catalog (ADR-0132), for the same reason
   * the queue's are: §5.7 names the feature and not its events.
   */
  "race.started": z.object({
    ...ws,
    projectId: uuid,
    raceId: uuid,
    entrants: z.number().int(),
  }),
  "race.entrant_finished": z.object({
    ...ws,
    projectId: uuid,
    raceId: uuid,
    entrantId: uuid,
    engine: z.string(),
    state: z.string(),
  }),
  "race.decided": z.object({
    ...ws,
    projectId: uuid,
    raceId: uuid,
    winnerId: uuid,
    decidedBy: z.string(),
  }),
  /** Over without a winner: called off by a person, or every entrant failed (ADR-0203). */
  "race.cancelled": z.object({ ...ws, projectId: uuid, raceId: uuid }),
  /**
   * The merge queue (spec §5.7; task 3.15). Additive to §7.7's catalog (ADR-0131): the queue is
   * named in §5.7 and its events are not, and a queue nobody can watch is a queue you have to
   * poll.
   */
  "merge.queued": z.object({
    ...ws,
    projectId: uuid,
    entryId: uuid,
    branch: z.string(),
    position: z.number().int(),
  }),
  "merge.landing": z.object({ ...ws, projectId: uuid, entryId: uuid, branch: z.string() }),
  "merge.landed": z.object({
    ...ws,
    projectId: uuid,
    entryId: uuid,
    branch: z.string(),
    head: z.string(),
  }),
  "merge.failed": z.object({
    ...ws,
    projectId: uuid,
    entryId: uuid,
    branch: z.string(),
    failure: z.string(),
  }),
  /** Taken out before it landed: by somebody, or because its item was cancelled (ADR-0202). */
  "merge.cancelled": z.object({ ...ws, projectId: uuid, entryId: uuid, branch: z.string() }),
  "intake.received": z.object({ ...ws, projectId: uuid, workItemId: uuid, source: z.string() }),
  "intake.accepted": z.object({ ...ws, projectId: uuid, workItemId: uuid }),
  "intake.declined": z.object({ ...ws, projectId: uuid, workItemId: uuid }),
  "inbox.item_created": z.object({ ...ws, userId: uuid, inboxItemId: uuid, kind: z.string() }),
  "inbox.resolved": z.object({ ...ws, userId: uuid, inboxItemId: uuid }),
  /** Put off until later, so it is out of the queue for now (ADR-0215). */
  "inbox.snoozed": z.object({ ...ws, userId: uuid, inboxItemId: uuid }),
  /** Its time has come, and it is in the queue again (ADR-0220). */
  "inbox.returned": z.object({ ...ws, userId: uuid, inboxItemId: uuid }),
  /**
   * A policy document was saved. `changes` are its settings, `secrets.scan=false` for one that is a
   * value, `git.protectedBranches` for a list and `-bots.maxHops` for one that was taken out.
   */
  "policy.updated": z.object({
    ...ws,
    projectId: uuid.optional(),
    changes: z.array(z.string()),
  }),
  "policy.violation": z.object({
    ...ws,
    rule: z.string(),
    subjectType: actorType,
    subjectId: uuid.optional(),
    details: z.record(z.string(), z.unknown()).optional(),
  }),
  /** An admin let one thing past a rule, and said why (spec §5.7 "admin override path"; ADR-0227). */
  "policy.overridden": z.object({
    ...ws,
    rule: z.string(),
    subjectType: actorType,
    subjectId: uuid.optional(),
    details: z.record(z.string(), z.unknown()),
  }),
  "usage.recorded": z.object({
    ...ws,
    usageEventId: uuid,
    actorType,
    actorId: uuid.optional(),
    provider: z.string(),
    modelId: z.string(),
    inputTokens: z.number().int().nonnegative(),
    outputTokens: z.number().int().nonnegative(),
    costUsd: z.number().nonnegative(),
    /** The provider did not say, and the tokens are Perch's estimate (ADR-0206). */
    estimated: z.boolean().optional(),
  }),
  /** What money is spent with and by (ADR-0228): ids and amounts, never a key or a hint of one. */
  "virtual_key.created": z.object({
    ...ws,
    virtualKeyId: uuid,
    subjectType: z.string(),
    subjectId: uuid.optional(),
    limitUsd: z.number().optional(),
  }),
  "virtual_key.revoked": z.object({ ...ws, virtualKeyId: uuid }),
  "model_profile.created": z.object({
    ...ws,
    modelProfileId: uuid,
    provider: z.string(),
    modelId: z.string(),
    defaultFor: z.string().optional(),
  }),
  "model_profile.updated": z.object({ ...ws, modelProfileId: uuid, defaultFor: z.string() }),
  "model_profile.deleted": z.object({ ...ws, modelProfileId: uuid }),
  "budget.set": z.object({
    ...ws,
    budgetId: uuid,
    subjectType: z.string(),
    subjectId: uuid,
    limitUsd: z.number(),
    period: z.string(),
    /** What it was, for one that was there. */
    previousUsd: z.number().optional(),
  }),
  "budget.removed": z.object({
    ...ws,
    budgetId: uuid,
    subjectType: z.string(),
    subjectId: uuid,
    limitUsd: z.number(),
  }),
  "budget.warning": z.object({
    ...ws,
    subjectType: z.string(),
    subjectId: uuid,
    spentUsd: z.number(),
    limitUsd: z.number(),
  }),
  "budget.exceeded": z.object({
    ...ws,
    subjectType: z.string(),
    subjectId: uuid,
    spentUsd: z.number(),
    limitUsd: z.number(),
  }),
  /**
   * An endpoint made or taken away (ADR-0221): one a provider posts to, or one of somebody else's that
   * Perch posts to. Ids and the provider only, since the whole workspace hears this topic and its
   * channel may be one that not everybody sees.
   */
  "webhook.created": z.object({
    ...ws,
    webhookId: uuid,
    direction: z.enum(["inbound", "outbound"]),
    provider: z.string().optional(),
  }),
  "webhook.deleted": z.object({
    ...ws,
    webhookId: uuid,
    direction: z.enum(["inbound", "outbound"]),
    provider: z.string().optional(),
  }),
  /** An outbound endpoint switched on or off by hand. */
  "webhook.updated": z.object({ ...ws, webhookId: uuid, enabled: z.boolean() }),
  "webhook.received": z.object({ ...ws, webhookId: uuid, provider: z.string() }),
  /** `url` is no more than the origin: the rest of an endpoint's address can be its secret. */
  "webhook.delivered": z.object({ ...ws, webhookId: uuid, url: z.string() }),
  /** Not delivered after every retry, with the `url`; or refused on its way in, with the `provider`. */
  "webhook.failed": z.object({
    ...ws,
    webhookId: uuid,
    url: z.string().optional(),
    provider: z.string().optional(),
    error: z.string(),
  }),
  /**
   * The instance's own, which belong to no workspace (ADR-0228): the audit log has them, and no topic
   * does. An api token is its maker's; one that is bound to a workspace is in that one's log.
   */
  "api_token.created": z.object({
    workspaceId: uuid.nullable(),
    apiTokenId: uuid,
    scopes: z.array(z.string()),
    expiresAt: z.string().optional(),
  }),
  "api_token.revoked": z.object({ workspaceId: uuid.nullable(), apiTokenId: uuid }),
  "instance.settings_changed": z.object({
    setting: z.string(),
    value: z.number(),
    previous: z.number(),
  }),
  /** `backup` is its directory's name, with the time it was taken at. */
  "backup.created": z.object({
    backup: z.string(),
    rows: z.number().int(),
    masterKeyIncluded: z.boolean(),
  }),
  "audit.logged": z.object({
    ...ws,
    auditId: uuid,
    action: z.string(),
    actorType,
    actorId: uuid.optional(),
    targetType: z.string(),
    targetId: uuid.optional(),
  }),
} as const;

export type BusEventPayloads = typeof busEventPayloads;
export type BusEventName = keyof BusEventPayloads & string;
export type BusPayload<T extends BusEventName> = z.infer<BusEventPayloads[T]>;

export const BUS_EVENT_NAMES = Object.keys(busEventPayloads) as BusEventName[];

export function isBusEventName(name: string): name is BusEventName {
  return Object.hasOwn(busEventPayloads, name);
}

/** Request facts the audit log keeps beside the actor (never a token, never a body). */
export const eventMetaSchema = z
  .object({ requestId: z.string().optional(), ip: z.string().optional() })
  .strict();
export type EventMeta = z.infer<typeof eventMetaSchema>;

/** The envelope every published event travels in. */
export type BusEvent<T extends BusEventName = BusEventName> = {
  id: string;
  type: T;
  ts: string;
  payload: BusPayload<T>;
  actor?: Actor;
  meta?: EventMeta;
  /** WS topics the event fans out to (ws:<id>, channel:<id>, session:<id>, inbox:<user>), if any. */
  topics: string[];
};

export const busEventEnvelopeSchema = z
  .object({
    id: z.uuid(),
    type: z.string(),
    ts: z.iso.datetime(),
    payload: z.unknown(),
    actor: actorSchema.optional(),
    meta: eventMetaSchema.optional(),
    topics: z.array(z.string()),
  })
  .strict();

/** Validates a payload for a named event; throws a ZodError on a bad payload. */
export function parseBusPayload<T extends BusEventName>(type: T, payload: unknown): BusPayload<T> {
  return busEventPayloads[type].parse(payload) as BusPayload<T>;
}

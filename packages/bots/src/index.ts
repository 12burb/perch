// @perch/bots — Bot runtime: triggers, tools, chains, QuickJS sandbox, Bot API handlers (spec §5.3, §5.4).
export const packageName = "@perch/bots";

export {
  type BreakerKind,
  botHops,
  type ChainState,
  type ChainSummary,
  type ChainVerdict,
  DEFAULT_MAX_HOPS,
  type Hop,
  mayHop,
  spent,
  summarize,
} from "./chains.ts";
export {
  type AppMention,
  appMentionSchema,
  BOT_EVENTS,
  type BotActor,
  type BotEvent,
  type BotEventHandler,
  type BotEventName,
  type BotEventPayloads,
  type BotEvents,
  type BotEventsOptions,
  botActorSchema,
  type ChannelJoined,
  channelJoinedSchema,
  createBotEvents,
  deliversTo,
  type InteractionReceived,
  interactionReceivedSchema,
  type MessageCreated,
  messageCreatedSchema,
  type ReactionAdded,
  reactionAddedSchema,
  type SessionCompleted,
  sessionCompletedSchema,
  type Unsubscribe,
} from "./events.ts";
export {
  type AttachedServer,
  mcpToolName,
  mcpTools,
  wrapResult,
} from "./mcp.ts";
export {
  NEST_AGENTS,
  NEST_DOORS,
  type NestAgent,
  type NestDoor,
  nestAgent,
} from "./nest.ts";
export {
  type BotRunInput,
  type BotRunResult,
  type BudgetState,
  type BudgetVerdict,
  budgetLeft,
  type Placeholder,
  runBot,
  systemPrompt,
  withinBudget,
} from "./runtime.ts";
export {
  type BotHost,
  type BotReply,
  type ChatLine,
  type MemoryHit,
  type SearchHit,
  type ToolSet,
  toolsFor,
  untrusted,
  withoutUntrusted,
} from "./tools.ts";
export {
  firesOn,
  inScope,
  matchesKeyword,
  names,
  namesChannel,
  PATTERN_MAX,
  patternProblem,
  schedules,
  type TriggerEvent,
  type TriggerMatch,
  triggersProblem,
} from "./triggers.ts";

// @perch/gateway — AI SDK provider registry, model catalog, /v1 handlers, cost tables (spec §3.4).
export const packageName = "@perch/gateway";

export {
  type Answer,
  CallFailed,
  type CallInput,
  type CallSettings,
  complete,
  type StreamedAnswer,
  type StreamInput,
  streamCompletion,
} from "./call.ts";
export {
  CatalogError,
  type CatalogModel,
  type CatalogQuery,
  detectOllama,
  type FetchLike,
  listModels,
} from "./catalog.ts";
export {
  EMBEDDING_DIMENSIONS,
  EmbeddingError,
  type EmbedRequest,
  embed,
  embedCounted,
  fit,
} from "./embeddings.ts";
export type { LanguageModel, ModelMessage } from "./models.ts";
export {
  costOf,
  type ModelPrice,
  type ModelRequest,
  modelFor,
  PRICES,
  priceOf,
} from "./models.ts";
export {
  type ChatRequest,
  type CompletionUsage,
  chatRequestSchema,
  chunkBody,
  completionBody,
  completionId,
  type EmbeddingsRequest,
  embeddingsBody,
  embeddingsRequestSchema,
  errorBody,
  type FinishReason,
  finishOf,
  modelBody,
  sse,
  toMessages,
  toSettings,
  unsupported,
} from "./openai.ts";
export {
  baseUrlFor,
  PROVIDERS,
  type ProviderInfo,
  type ProviderKind,
  providerInfo,
  sendableKey,
  UNSENDABLE_KEY,
} from "./providers.ts";
export { type CallUsage, NO_USAGE } from "./usage.ts";

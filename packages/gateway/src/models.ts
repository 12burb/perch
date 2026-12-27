/**
 * A brain as something that can be called (spec §3.4; task 2.6). A model profile says the provider,
 * the model id and which credential to use; this turns that into a language model the AI SDK can
 * run — and it is the only place a decrypted key is held, for the length of one call.
 *
 * Every provider Perch knows about has a first-party adapter; everything else — Ollama, LM Studio,
 * vLLM, llama.cpp, an aggregator, a base URL somebody typed — is OpenAI-compatible, which is what
 * makes a new provider arrive without a release (spec §3.6 lane A).
 */
import { createAnthropic } from "@ai-sdk/anthropic";
import { createGoogle } from "@ai-sdk/google";
import { createGroq } from "@ai-sdk/groq";
import { createMistral } from "@ai-sdk/mistral";
import { createOpenAI } from "@ai-sdk/openai";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import { createXai } from "@ai-sdk/xai";
import type { LanguageModel, ModelMessage } from "ai";

export type { LanguageModel, ModelMessage };

import type { FetchLike } from "./embeddings.ts";
import { baseUrlFor, providerInfo } from "./providers.ts";

export type ModelRequest = {
  provider: string;
  modelId: string;
  /** The credential's own base URL, when it has one. */
  baseUrl?: string | null | undefined;
  /** The decrypted key. Absent for an endpoint that needs none (a local Ollama). */
  apiKey?: string | undefined;
  /** What makes the requests, when the base URL is one the platform's fetch may not follow. */
  fetch?: FetchLike | undefined;
  /**
   * Ask over `chat/completions` where the adapter would sooner use the provider's Responses API,
   * which has no stop sequences and would leave a caller's out (OpenAI, xAI).
   */
  chat?: boolean | undefined;
};

/** The language model for one call. The key lives on the returned object and nowhere else. */
export function modelFor(request: ModelRequest): LanguageModel {
  const baseURL = baseUrlFor(request.provider, request.baseUrl);
  const apiKey = request.apiKey ?? "";
  const call = request.fetch ? { fetch: platformFetch(request.fetch) } : {};
  const compatible = () =>
    createOpenAICompatible({
      name: request.provider,
      baseURL,
      // A stream says what it used only when it is asked to, and nobody can bill what it did not.
      includeUsage: true,
      // Ollama and friends want no key at all; the compatible adapter sends none when it has none.
      ...(apiKey ? { apiKey } : {}),
      ...call,
    })(request.modelId);
  switch (request.provider) {
    case "openai": {
      const openai = createOpenAI({ apiKey, baseURL, ...call });
      return request.chat ? openai.chat(request.modelId) : openai(request.modelId);
    }
    case "anthropic":
      return createAnthropic({ apiKey, baseURL, ...call })(request.modelId);
    case "xai":
      // The adapter's own chat model leaves the stop sequences out too; the compatible one sends them.
      if (request.chat) return compatible();
      return createXai({ apiKey, baseURL, ...call })(request.modelId);
    case "google":
      return createGoogle({ apiKey, baseURL, ...call })(request.modelId);
    case "groq":
      return createGroq({ apiKey, baseURL, ...call })(request.modelId);
    case "mistral":
      return createMistral({ apiKey, baseURL, ...call })(request.modelId);
    default:
      return compatible();
  }
}

/** The adapters ask for the whole of the platform's `fetch`; what they call is this much of it. */
function platformFetch(call: FetchLike): typeof fetch {
  return Object.assign(
    (input: string | URL | Request, init?: RequestInit) =>
      call(input instanceof Request ? input.url : String(input), init),
    { preconnect: fetch.preconnect },
  );
}

/** Dollars per million tokens, in and out; `cached` for the input a provider had in its cache. */
export type ModelPrice = { in: number; out: number; cached?: number };

/**
 * What a call costs, for the ledger a budget is checked against. Prices move, so this is a floor
 * rather than an invoice: a model nobody has priced here costs nothing, and a local model really
 * does (ADR-0096). The table is small on purpose — the families a Perch is most likely to run.
 */
export const PRICES: Readonly<Record<string, ModelPrice>> = {
  "gpt-4o": { in: 2.5, out: 10, cached: 1.25 },
  "gpt-4o-mini": { in: 0.15, out: 0.6, cached: 0.075 },
  "gpt-4.1": { in: 2, out: 8, cached: 0.5 },
  "gpt-4.1-mini": { in: 0.4, out: 1.6, cached: 0.1 },
  "gpt-5": { in: 1.25, out: 10, cached: 0.125 },
  "gpt-5-mini": { in: 0.25, out: 2, cached: 0.025 },
  "o3-mini": { in: 1.1, out: 4.4, cached: 0.55 },
  "claude-opus-4": { in: 15, out: 75, cached: 1.5 },
  "claude-sonnet-4": { in: 3, out: 15, cached: 0.3 },
  "claude-haiku-4": { in: 0.8, out: 4, cached: 0.08 },
  "grok-4": { in: 3, out: 15, cached: 0.75 },
  "grok-3-mini": { in: 0.3, out: 0.5, cached: 0.075 },
  "gemini-2.5-pro": { in: 1.25, out: 10, cached: 0.125 },
  "gemini-2.5-flash": { in: 0.3, out: 2.5, cached: 0.03 },
  "mistral-large": { in: 2, out: 6 },
  // Embedding models answer with vectors, which nobody charges for.
  "text-embedding-3-small": { in: 0.02, out: 0 },
  "text-embedding-3-large": { in: 0.13, out: 0 },
  "text-embedding-ada-002": { in: 0.1, out: 0 },
  "gemini-embedding-001": { in: 0.15, out: 0 },
  "mistral-embed": { in: 0.1, out: 0 },
};

export function priceOf(modelId: string): ModelPrice | null {
  const id = modelId.toLowerCase();
  const exact = PRICES[id];
  if (exact) return exact;
  // `openai/gpt-4o-2024-11-20` and `gpt-4o` are the same price; the longest prefix that matches wins.
  let best: { key: string; price: ModelPrice } | null = null;
  for (const [key, price] of Object.entries(PRICES)) {
    if (!id.includes(key)) continue;
    if (!best || key.length > best.key.length) best = { key, price };
  }
  return best?.price ?? null;
}

/**
 * What those tokens cost, in dollars. Rounded to the cent's millionth, like the column. The provider
 * is part of the question: the same weights are a bill in somebody's cloud and nothing on a machine
 * of one's own.
 */
export function costOf(
  model: { provider: string; modelId: string },
  usage: { input: number; output: number; cached?: number },
): number {
  if (providerInfo(model.provider)?.local) return 0;
  const price = priceOf(model.modelId);
  if (!price) return 0;
  const cached = Math.min(usage.cached ?? 0, usage.input);
  const dollars =
    ((usage.input - cached) * price.in +
      cached * (price.cached ?? price.in) +
      usage.output * price.out) /
    1_000_000;
  return Math.round(dollars * 1e6) / 1e6;
}

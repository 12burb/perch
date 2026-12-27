/**
 * `/v1` — the OpenAI-compatible gateway (spec §3.4, §7.4; task 4.1).
 *
 * These are not `/api` routes and they are not in the OpenAPI document: their contract is
 * somebody else's, and a client holding an OpenAI SDK should not have to learn Perch's error shape
 * to use a Perch. So they are plain Hono handlers with OpenAI's request bodies, OpenAI's answers,
 * and OpenAI's errors — plus the `Perch-…` headers §7.4 asks for, which a client that does not
 * know about them ignores.
 *
 * Authentication is `Authorization: Bearer pk_…` and nothing else. A session cookie is not enough:
 * a browser tab must not be able to spend a workspace's credit because somebody opened a page.
 */

import type { OpenAPIHono } from "@hono/zod-openapi";
import {
  CallFailed,
  type CallUsage,
  type ChatRequest,
  chatRequestSchema,
  chunkBody,
  complete,
  completionBody,
  completionId,
  EmbeddingError,
  embeddingsBody,
  embeddingsRequestSchema,
  errorBody,
  finishOf,
  modelBody,
  type StreamedAnswer,
  sse,
  streamCompletion,
  toMessages,
  toSettings,
  unsupported,
} from "@perch/gateway";
import type { Context } from "hono";
import type { AppEnv, Deps } from "../context.ts";
import { PerchError } from "../errors.ts";
import { mayStayQuiet } from "../idle.ts";
import { getBot } from "../repos/bots.ts";
import type { Subject } from "../services/budgets.ts";
import type { Chosen, ResolvedKey } from "../services/model-gateway.ts";

/** The body sizes a gateway accepts: a prompt, not an upload. */
const MAX_BODY = 1_000_000;

function bearer(c: Context<AppEnv>): string | null {
  const header = c.req.header("authorization") ?? "";
  const [scheme, value] = header.split(" ");
  return scheme?.toLowerCase() === "bearer" && value ? value : null;
}

function refuse(
  c: Context<AppEnv>,
  status: 400 | 401 | 402 | 404 | 429 | 500 | 502,
  message: string,
  type: string,
  code?: string,
  param?: string,
) {
  return c.json(
    errorBody({ message, type, ...(code ? { code } : {}), ...(param ? { param } : {}) }),
    status,
  );
}

function messageOf(error: unknown): string {
  return error instanceof Error && error.message ? error.message : "the provider failed";
}

/** What an answer cost, in the headers §7.4 names, and whether the tokens are an estimate. */
function billed(
  c: Context<AppEnv>,
  provider: string,
  used: CallUsage,
  costUsd: number,
  remaining: number | null,
): void {
  c.header("Perch-Provider", provider);
  c.header("Perch-Cost-Usd", costUsd.toFixed(6));
  c.header("Perch-Input-Tokens", String(used.input));
  c.header("Perch-Output-Tokens", String(used.output));
  if (used.estimated) c.header("Perch-Usage", "estimated");
  if (remaining !== null) {
    c.header("Perch-Budget-Remaining", String(Math.round((remaining - costUsd) * 1e6) / 1e6));
  }
}

/** A streamed answer with its first words in hand, which is when somebody has really answered. */
type Begun = {
  chosen: Chosen;
  answer: StreamedAnswer;
  words: AsyncIterator<string>;
  first: string;
};

export function registerV1(app: OpenAPIHono<AppEnv>, deps: Deps): void {
  /** The key behind this request, or an answer that says so in OpenAI's words. */
  const keyed = async (c: Context<AppEnv>): Promise<ResolvedKey | Response> => {
    const token = bearer(c);
    if (!token) {
      return refuse(
        c,
        401,
        "a Perch virtual key is required: Authorization: Bearer pk_…",
        "invalid_request_error",
        "missing_api_key",
      );
    }
    const key = await deps.modelGateway.resolve(token);
    if (!key) {
      return refuse(
        c,
        401,
        "that key is not one this Perch knows",
        "invalid_request_error",
        "invalid_api_key",
      );
    }
    // A model answers when it has thought, and a streamed answer can fall silent in the middle.
    mayStayQuiet(c);
    return key;
  };

  /**
   * Nothing is called until there is room to pay for it (spec §7.4's `402`): the key's own budget,
   * and the workspace's and the subject's ceilings above it (task 4.2), with a bot's owner's above
   * the bot's. The tightest wins.
   */
  const afford = async (
    c: Context<AppEnv>,
    key: ResolvedKey,
  ): Promise<number | null | Response> => {
    const remaining = await deps.modelGateway.remaining(key.row);
    if (remaining !== null && remaining <= 0) {
      c.header("Perch-Budget-Remaining", "0");
      return refuse(
        c,
        402,
        "this key has spent its budget",
        "insufficient_quota",
        "budget_exceeded",
      );
    }
    const subjects: Subject[] = [{ type: "workspace" }];
    if (key.subjectType === "user" || key.subjectType === "bot") {
      subjects.push({ type: key.subjectType, id: key.subjectId });
    }
    if (key.subjectType === "bot" && key.subjectId) {
      const owner = (await getBot(deps.db.db, key.subjectId))?.ownerId;
      if (owner) subjects.push({ type: "user", id: owner });
    }
    const verdict = await deps.budgets.check(key.workspaceId, subjects, {
      actor: { type: "system" },
      meta: {},
    });
    if (!verdict.ok) {
      c.header("Perch-Budget-Remaining", "0");
      return refuse(c, 402, verdict.reason, "insufficient_quota", "budget_exceeded");
    }
    if (verdict.remainingUsd === null) return remaining;
    return remaining === null ? verdict.remainingUsd : Math.min(remaining, verdict.remainingUsd);
  };

  /**
   * Writes down what a call used, however it ended (ADR-0206), and answers with what that came to.
   * One that used nothing — a provider that refused it — is not a call anybody made.
   */
  const bill = async (
    key: ResolvedKey,
    model: { provider: string; modelId: string },
    used: CallUsage,
  ): Promise<number> => {
    if (used.input + used.output === 0) return 0;
    const costUsd = deps.modelGateway.cost(model, used);
    await deps.modelGateway.record({
      workspaceId: key.workspaceId,
      actorType: key.subjectType,
      actorId: key.subjectId,
      virtualKeyId: key.row.id,
      provider: model.provider,
      modelId: model.modelId,
      inputTokens: used.input,
      outputTokens: used.output,
      cachedTokens: used.cached,
      estimated: used.estimated,
      costUsd,
      by: { actor: { type: "system" }, meta: {} },
    });
    return costUsd;
  };

  /**
   * A model that could not be had: not this key's to name, a brain that says why it runs nowhere (its
   * credential was removed), or Perch's own trouble reaching it.
   */
  const noModel = (c: Context<AppEnv>, error: unknown, name: string) => {
    if (error instanceof PerchError && error.status < 500) {
      return refuse(
        c,
        404,
        error.code === "not_found" ? `${name} is not a model this key may use` : error.message,
        "invalid_request_error",
        "model_not_found",
      );
    }
    if (error instanceof PerchError) {
      return refuse(c, 502, error.message, "api_error", "upstream_failed");
    }
    throw error;
  };

  app.get("/v1/models", async (c: Context<AppEnv>) => {
    const key = await keyed(c);
    if (key instanceof Response) return key;
    const profiles = await deps.modelGateway.models(key);
    return c.json({
      object: "list",
      data: profiles.map((profile) =>
        modelBody({
          id: profile.name,
          ownedBy: profile.provider,
          created: Math.floor(profile.createdAt.getTime() / 1000),
        }),
      ),
    });
  });

  app.post("/v1/chat/completions", async (c: Context<AppEnv>) => {
    const key = await keyed(c);
    if (key instanceof Response) return key;

    const raw = await c.req.text();
    if (raw.length > MAX_BODY) {
      return refuse(c, 400, "that request is too large", "invalid_request_error");
    }
    let body: ChatRequest;
    try {
      body = chatRequestSchema.parse(JSON.parse(raw));
    } catch (error) {
      return refuse(
        c,
        400,
        error instanceof Error ? error.message : "that is not a chat completion request",
        "invalid_request_error",
      );
    }

    const not = unsupported(body);
    if (not) {
      return refuse(
        c,
        400,
        not.message,
        "invalid_request_error",
        "unsupported_parameter",
        not.param,
      );
    }

    const remaining = await afford(c, key);
    if (remaining instanceof Response) return remaining;

    const { system, messages } = toMessages(body);
    const settings = toSettings(body);
    const id = completionId();
    let chain: Chosen[];
    try {
      const options = { chat: settings.stopSequences !== undefined };
      const first = await deps.modelGateway.choose(key, body.model, options);
      chain = await deps.modelGateway.chain(key, first, options);
    } catch (error) {
      return noModel(c, error, body.model);
    }
    const call = (chosen: Chosen) => ({
      model: chosen.model,
      ...(system ? { system } : {}),
      messages,
      settings,
    });
    // Tried in order until one answers; the last failure is the answer when none does.
    let failure: unknown = null;
    const wouldNot = async (chosen: Chosen, error: unknown, used?: CallUsage) => {
      failure = error;
      deps.log.warn(
        { err: error, provider: chosen.provider, model: chosen.modelId },
        "a model in the chain would not answer",
      );
      if (used) await bill(key, chosen, used);
    };

    if (body.stream) {
      // Nothing is sent until somebody has begun to answer: until then the next in the chain can
      // still take over, and a refusal can still be a refusal.
      let begun: Begun | null = null;
      for (const chosen of chain) {
        const answer = streamCompletion(call(chosen));
        const words = answer.textStream[Symbol.asyncIterator]();
        try {
          const said = await words.next();
          begun = { chosen, answer, words, first: said.done ? "" : said.value };
          break;
        } catch (error) {
          await wouldNot(chosen, error, answer.usage());
        }
      }
      if (!begun) return refuse(c, 502, messageOf(failure), "api_error", "upstream_failed");

      // A streamed answer cannot carry its cost in a header — the headers are long gone by the
      // time the last token is. The usage rides in the final chunk instead, the way OpenAI's own
      // `stream_options.include_usage` does, and the ledger gets its row either way.
      c.header("Content-Type", "text/event-stream");
      c.header("Cache-Control", "no-cache");
      c.header("Perch-Provider", begun.chosen.provider);
      if (remaining !== null) c.header("Perch-Budget-Remaining", String(remaining));
      const { chosen, answer, words, first } = begun;
      // A client that hangs up stops being written to, and nothing else changes: the provider bills
      // for the answer whoever is listening, so it is read to its end and its cost is recorded.
      let listening = true;
      return c.body(
        new ReadableStream<Uint8Array>({
          async start(controller) {
            const send = (text: string) => {
              if (listening) controller.enqueue(new TextEncoder().encode(text));
            };
            const say = (chunk: Omit<Parameters<typeof chunkBody>[0], "id" | "model">) =>
              send(sse(chunkBody({ id, model: body.model, ...chunk })));
            let broke: unknown = null;
            say({ role: "assistant", delta: "" });
            if (first) say({ delta: first });
            try {
              for (let next = await words.next(); !next.done; next = await words.next()) {
                say({ delta: next.value });
              }
            } catch (error) {
              broke = error;
              deps.log.warn({ err: error }, "a streamed completion failed");
            }
            const usage = answer.usage();
            // The ledger's trouble is not the caller's: the answer they have is a whole one.
            await bill(key, chosen, usage).catch((error: unknown) =>
              deps.log.error({ err: error }, "a streamed completion could not be recorded"),
            );
            if (broke === null) {
              say({ finish: finishOf(answer.finishReason()), usage });
              send(sse("[DONE]"));
            } else {
              // Neither a finish reason nor `[DONE]`: those two are how a client knows that it has
              // the whole answer, and it does not.
              send(sse(errorBody({ message: messageOf(broke), type: "api_error" })));
            }
            if (listening) controller.close();
          },
          cancel() {
            listening = false;
          },
        }),
      );
    }

    for (const chosen of chain) {
      const answer = await complete(call(chosen)).catch(async (error: unknown) => {
        await wouldNot(chosen, error, error instanceof CallFailed ? error.usage : undefined);
        return null;
      });
      if (!answer) continue;
      const costUsd = await bill(key, chosen, answer.usage);
      billed(c, chosen.provider, answer.usage, costUsd, remaining);
      return c.json(
        completionBody({
          id,
          model: body.model,
          text: answer.text,
          usage: answer.usage,
          finish: finishOf(answer.finishReason),
        }),
      );
    }
    return refuse(c, 502, messageOf(failure), "api_error", "upstream_failed");
  });

  app.post("/v1/embeddings", async (c: Context<AppEnv>) => {
    const key = await keyed(c);
    if (key instanceof Response) return key;
    const raw = await c.req.text();
    if (raw.length > MAX_BODY) {
      return refuse(c, 400, "that request is too large", "invalid_request_error");
    }
    let body: ReturnType<typeof embeddingsRequestSchema.parse>;
    try {
      body = embeddingsRequestSchema.parse(JSON.parse(raw));
    } catch (error) {
      return refuse(
        c,
        400,
        error instanceof Error ? error.message : "that is not an embeddings request",
        "invalid_request_error",
      );
    }
    const remaining = await afford(c, key);
    if (remaining instanceof Response) return remaining;
    const texts = typeof body.input === "string" ? [body.input] : body.input;
    try {
      const profile = await deps.modelGateway.named(key, body.model);
      const { vectors, usage } = await deps.modelGateway
        .embed(key, profile, texts)
        .catch(async (error: unknown) => {
          if (error instanceof EmbeddingError && error.usage) {
            await bill(key, profile, error.usage);
          }
          throw error;
        });
      const costUsd = await bill(key, profile, usage);
      billed(c, profile.provider, usage, costUsd, remaining);
      return c.json(
        embeddingsBody({
          model: body.model,
          vectors,
          usage,
          ...(body.encoding_format ? { format: body.encoding_format } : {}),
        }),
      );
    } catch (error) {
      if (error instanceof PerchError) return noModel(c, error, body.model);
      deps.log.warn({ err: error }, "an embeddings call failed");
      return refuse(c, 502, messageOf(error), "api_error", "upstream_failed");
    }
  });
}

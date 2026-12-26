/**
 * Calling a model (spec §3.4; task 4.1). The AI SDK lives in this package, so the api asks the
 * gateway for an answer rather than importing a provider SDK of its own — the same reason
 * `modelFor` is here: one place holds a decrypted key, and one place knows what a call costs.
 */
import { APICallError, generateText, stepCountIs, streamText, type ToolSet } from "ai";
import type { LanguageModel, ModelMessage } from "./models.ts";
import { type CallUsage, promptChars, settle, tokensIn, UsageMeter } from "./usage.ts";

export type CallSettings = {
  temperature?: number;
  topP?: number;
  maxOutputTokens?: number;
  stopSequences?: string[];
};

export type CallInput = {
  model: LanguageModel;
  system?: string | undefined;
  messages: ModelMessage[];
  settings?: CallSettings;
  signal?: AbortSignal | undefined;
};

export type Answer = {
  text: string;
  usage: CallUsage;
  /** The AI SDK's word for why it ended: `stop`, `length`, `content-filter`, and so on. */
  finishReason: string;
};

/** A call that failed after the provider had answered it: what it used, whatever came of it. */
export class CallFailed extends Error {
  constructor(
    readonly usage: CallUsage,
    cause: Error,
  ) {
    super(cause.message, { cause });
    this.name = "CallFailed";
  }
}

/** Some providers end an answer by saying that it failed, with whatever there was of it. */
function endedBadly(finish: string, raw: string | undefined): boolean {
  return finish === "error" || raw === "error";
}

const ENDED_BADLY = "the provider ended the answer with an error";

/** One answer, whole. */
export async function complete(input: CallInput): Promise<Answer> {
  const prompt = tokensIn(promptChars(input));
  try {
    const result = await generateText({
      model: input.model,
      ...(input.system ? { system: input.system } : {}),
      messages: input.messages,
      ...(input.settings ?? {}),
      ...(input.signal ? { abortSignal: input.signal } : {}),
    });
    const wrote = result.text.length + (result.reasoningText?.length ?? 0);
    const usage = settle(result.usage, { input: prompt, output: tokensIn(wrote) });
    if (endedBadly(result.finishReason, result.rawFinishReason)) {
      throw new CallFailed(usage, new Error(ENDED_BADLY));
    }
    return { text: result.text, usage, finishReason: result.finishReason };
  } catch (error) {
    // An answer that arrived and could not be read was still made: the prompt went in, and how much
    // came out nobody can say.
    if (APICallError.isInstance(error) && error.statusCode !== undefined) {
      const answered = error.statusCode >= 200 && error.statusCode < 300;
      if (answered) throw new CallFailed(settle(null, { input: prompt, output: 0 }), error);
    }
    throw error;
  }
}

export type StreamInput = CallInput & {
  tools?: ToolSet;
  /** How many times the model may be asked, when what it says is that it wants a tool. */
  maxSteps?: number;
};

export type StreamedAnswer = {
  /**
   * The answer as it is written. It throws when the provider fails, when the stream ends without
   * having said that it is finished, and when the caller's own signal stops it: half an answer never
   * looks like a whole one.
   */
  textStream: AsyncIterable<string>;
  /** What has been used so far, whether it ended well, badly, or not yet. */
  usage: () => CallUsage;
  /** Why it ended, once it has. */
  finishReason: () => string;
  /** How many times the model was asked. */
  steps: () => number;
};

/** The same answer, a token at a time. */
export function streamCompletion(input: StreamInput): StreamedAnswer {
  const meter = new UsageMeter(promptChars(input));
  // A stream nobody will read to its end is closed, rather than left open at the provider.
  const over = new AbortController();
  const result = streamText({
    model: input.model,
    ...(input.system ? { system: input.system } : {}),
    messages: input.messages,
    ...(input.tools && Object.keys(input.tools).length > 0 ? { tools: input.tools } : {}),
    ...(input.maxSteps ? { stopWhen: stepCountIs(input.maxSteps) } : {}),
    ...(input.settings ?? {}),
    abortSignal: input.signal ? AbortSignal.any([input.signal, over.signal]) : over.signal,
    onLanguageModelCallEnd: ({ usage, finishReason }) => meter.end(usage, finishReason === "error"),
    // Whoever reads the stream is told. The SDK's own handler prints the error, prompt and all.
    onError: () => {},
  });
  let finish = "stop";

  async function* read(): AsyncGenerator<string> {
    try {
      for await (const part of result.fullStream) {
        meter.see(part);
        if (part.type === "text-delta") yield part.text;
        else if (part.type === "error") throw asError(part.error);
        else if (part.type === "abort") break;
        else if (part.type === "finish-step") {
          finish = part.finishReason;
          // A provider that ends an answer says why. One whose stream just stopped has not.
          const cut = finish === "other" && part.rawFinishReason === undefined;
          if (cut) throw new Error("the provider stopped before the answer was finished");
          if (endedBadly(finish, part.rawFinishReason)) throw new Error(ENDED_BADLY);
        }
      }
      if (input.signal?.aborted) throw asError(input.signal.reason);
    } finally {
      over.abort();
    }
  }

  return {
    textStream: read(),
    usage: () => meter.total(),
    finishReason: () => finish,
    steps: () => meter.steps,
  };
}

/** Providers put anything in an error event: an Error, an object with a message, a bare string. */
function asError(error: unknown): Error {
  if (error instanceof Error) return error;
  const said = typeof error === "string" ? error : (error as { message?: unknown } | null)?.message;
  return new Error(typeof said === "string" && said ? said : "the provider failed");
}

/**
 * What a call used (ADR-0206). The provider's own count wherever it gave one. Where it did not — an
 * endpoint that never says, an answer cut off before the count, which comes last — an estimate that
 * is marked as one: a zero in the ledger is a budget that never stops anybody.
 */
import type { LanguageModelUsage, ModelMessage, TextStreamPart, ToolSet } from "ai";

export type CallUsage = {
  input: number;
  output: number;
  /** How much of `input` came out of the provider's cache, where it says. */
  cached: number;
  /** Set when any of this is Perch's estimate rather than the provider's count. */
  estimated: boolean;
};

export const NO_USAGE: CallUsage = { input: 0, output: 0, cached: 0, estimated: false };

/** Four characters to a token: right enough for English, and never zero for a text that is there. */
const CHARS_PER_TOKEN = 4;

export function tokensIn(chars: number): number {
  return Math.ceil(chars / CHARS_PER_TOKEN);
}

function charsOf(value: unknown): number {
  if (value === undefined || value === null) return 0;
  return typeof value === "string" ? value.length : (JSON.stringify(value)?.length ?? 0);
}

function charsOfMessage({ content }: ModelMessage): number {
  if (typeof content === "string") return content.length;
  let chars = 0;
  for (const part of content) {
    if ("text" in part) chars += part.text.length;
    else if (part.type === "tool-call") chars += charsOf(part.input);
    else if (part.type === "tool-result") chars += charsOf(part.output);
  }
  return chars;
}

/** How long a prompt is, for the calls whose provider will not say. */
export function promptChars(input: {
  system?: string | undefined;
  messages: readonly ModelMessage[];
  tools?: ToolSet | undefined;
}): number {
  let chars = charsOf(input.system);
  for (const message of input.messages) chars += charsOfMessage(message);
  for (const [name, one] of Object.entries(input.tools ?? {})) {
    chars += name.length + (typeof one.description === "string" ? one.description.length : 0);
  }
  return chars;
}

/** One model call's count: what was reported, and `guess` for whatever was not. */
export function settle(
  reported: LanguageModelUsage | null,
  guess: { input: number; output: number },
): CallUsage {
  // No prompt is empty and no answer that says something is free, so a zero is nobody counting.
  const input = reported?.inputTokens || guess.input;
  const output = reported?.outputTokens || guess.output;
  return {
    input,
    output,
    cached: reported?.inputTokenDetails?.cacheReadTokens ?? 0,
    estimated: (input > 0 && !reported?.inputTokens) || (output > 0 && !reported?.outputTokens),
  };
}

type Step = {
  /** The provider's count, once its answer has ended. */
  reported: LanguageModelUsage | null;
  /** Characters the model has written: its answer, its reasoning, and what it gave its tools. */
  wrote: number;
  /** Characters its tools gave back, which the next step reads. */
  heard: number;
};

/**
 * Adds up a streamed call while it runs, a step at a time, so that there is an answer to "what did
 * that use" wherever it stops. A step the provider refused, or that was cut off before the model
 * had written anything, used nothing that anybody can show.
 */
export class UsageMeter {
  private readonly seen: Step[] = [];
  private started = 0;
  private ended = 0;

  constructor(private readonly prompt: number) {}

  /** How many model calls have begun to answer. */
  get steps(): number {
    return this.started;
  }

  /** The count that came with the end of a model call, which may be no count at all. */
  end(usage: LanguageModelUsage, failed: boolean): void {
    if (failed && !usage.inputTokens && !usage.outputTokens) return;
    this.step(this.ended).reported = usage;
    this.ended += 1;
  }

  /** A part of the answer, on its way past. */
  see(part: TextStreamPart<ToolSet>): void {
    if (part.type === "start-step") {
      this.started += 1;
      return;
    }
    const step = this.step(Math.max(this.started - 1, 0));
    if (part.type === "text-delta" || part.type === "reasoning-delta") {
      step.wrote += part.text.length;
    } else if (part.type === "tool-call") {
      step.wrote += part.toolName.length + charsOf(part.input);
    } else if (part.type === "tool-result" && !part.preliminary) {
      step.heard += charsOf(part.output);
    }
  }

  total(): CallUsage {
    const total = { ...NO_USAGE };
    let context = tokensIn(this.prompt);
    for (const step of this.seen) {
      const wrote = tokensIn(step.wrote);
      if (!step.reported && wrote === 0) continue;
      const used = settle(step.reported, { input: context, output: wrote });
      total.input += used.input;
      total.output += used.output;
      total.cached += used.cached;
      total.estimated ||= used.estimated;
      // The next step is sent everything so far, with what the tools said on top.
      context = used.input + used.output + tokensIn(step.heard);
    }
    return total;
  }

  private step(at: number): Step {
    while (this.seen.length <= at) this.seen.push({ reported: null, wrote: 0, heard: 0 });
    return this.seen[at] as Step;
  }
}

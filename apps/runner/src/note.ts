import type { EngineEvent } from "@perch/events";

/**
 * A line in the transcript that is the adapter's and not the agent's: tools it could not hand over,
 * a warning that ended nothing. The spec's events have no kind for one, so it is a tool card whose
 * single line is the text; written as `text` it would be part of the agent's answer, which a commit
 * message and an inline edit are read out of.
 */
export function note(text: string, name = "note"): EngineEvent[] {
  const id = `${name}-${crypto.randomUUID()}`;
  return [
    { type: "tool_call", id, name, args: text },
    { type: "tool_result", id, output: text },
  ];
}

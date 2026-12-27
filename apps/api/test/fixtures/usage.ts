/**
 * What a stand-in provider says about its usage in a stream: nothing, unless the request asked for it
 * with `stream_options.include_usage`, which is OpenAI's contract and every compatible server's. One
 * that says it anyway would hide a Perch that had forgotten to ask, and recorded zeros in earnest.
 */
export type AskedForUsage = { stream_options?: { include_usage?: boolean } };

export function usageIfAsked(body: unknown, input: number, output: number) {
  if (!(body as AskedForUsage | null)?.stream_options?.include_usage) return {};
  return {
    usage: { prompt_tokens: input, completion_tokens: output, total_tokens: input + output },
  };
}

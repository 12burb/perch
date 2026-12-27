/**
 * A stand-in for a model provider: an OpenAI-compatible `/v1/chat/completions` that streams what
 * the test says. The real agent programs run against it, so what they send and what they emit is
 * theirs and only the model's words are made up. Nothing leaves the machine.
 */

export type ModelRequest = {
  path: string;
  authorization: string | null;
  model: string;
  messages: { role: string; content?: unknown }[];
  /** The tools the agent offered the model, by name. */
  tools: string[];
};

/** One answer: words, tool calls, or a refusal with a status. */
export type ModelReply = {
  text?: string;
  tools?: { name: string; args: Record<string, unknown> }[];
  status?: number;
  error?: string;
};

export type ModelServer = {
  /** The base URL, with `/v1`. */
  url: string;
  requests: ModelRequest[];
  close(): void;
};

/** What every answer is said to have cost, so a test can count the steps of a turn. */
export const STEP_USAGE = { input: 1000, output: 10 };

export function startModelServer(
  answer: (request: ModelRequest, index: number) => ModelReply,
): ModelServer {
  const requests: ModelRequest[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 0,
    async fetch(request) {
      const url = new URL(request.url);
      if (!url.pathname.endsWith("/chat/completions")) return Response.json({ data: [] });
      const body = (await request.json()) as {
        model: string;
        messages: ModelRequest["messages"];
        tools?: { function: { name: string } }[];
      };
      const seen: ModelRequest = {
        path: url.pathname,
        authorization: request.headers.get("authorization"),
        model: body.model,
        messages: body.messages,
        tools: (body.tools ?? []).map((tool) => tool.function.name),
      };
      const index = requests.push(seen) - 1;
      const reply = answer(seen, index);
      if (reply.status) {
        return Response.json({ error: { message: reply.error } }, { status: reply.status });
      }
      const chunk = (delta: Record<string, unknown>, finish: string | null = null) => ({
        id: `chat-${index}`,
        object: "chat.completion.chunk",
        created: 1,
        model: body.model,
        choices: [{ index: 0, delta, finish_reason: finish }],
      });
      const chunks: Record<string, unknown>[] = [];
      for (const content of reply.text?.match(/[\s\S]{1,8}/g) ?? []) {
        chunks.push(chunk({ role: "assistant", content }));
      }
      for (const [at, tool] of (reply.tools ?? []).entries()) {
        chunks.push(
          chunk({
            role: "assistant",
            tool_calls: [
              {
                index: at,
                id: `call_${index}_${at}`,
                type: "function",
                function: { name: tool.name, arguments: JSON.stringify(tool.args) },
              },
            ],
          }),
        );
      }
      chunks.push(chunk({}, reply.tools?.length ? "tool_calls" : "stop"));
      chunks.push({
        ...chunk({}),
        choices: [],
        usage: {
          prompt_tokens: STEP_USAGE.input,
          completion_tokens: STEP_USAGE.output,
          total_tokens: STEP_USAGE.input + STEP_USAGE.output,
        },
      });
      const stream = chunks.map((one) => `data: ${JSON.stringify(one)}\n\n`).join("");
      return new Response(`${stream}data: [DONE]\n\n`, {
        headers: { "content-type": "text/event-stream" },
      });
    },
  });
  return {
    url: `http://127.0.0.1:${server.port}/v1`,
    requests,
    close: () => server.stop(true),
  };
}

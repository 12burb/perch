/**
 * The demo's stand-in model: the OpenAI-compatible shape Perch's gateway speaks, with scripted
 * answers. No key, no provider and no cost, and every answer says what it is.
 */
const NOTE = "\n\n_(Scripted demo reply. With your own AI key, a real model answers here.)_";

const SCRIPTS: [RegExp, string][] = [
  [
    /\b(status|update|progress|standup)\b/i,
    "Here's where things stand: the search bug is in review, the export button is in progress, and two items wait in the backlog. The board has the details.",
  ],
  [
    /\b(bug|error|broken|fix|crash)\b/i,
    "I'd start by writing down how to make it happen, then add it to the board as a bug and open a coding session on it from there.",
  ],
  [
    /\b(ship|release|deploy|launch)\b/i,
    "Before shipping I'd check three things: the tests pass, someone has reviewed the change, and there's a way back if it goes wrong.",
  ],
  [
    /\b(summar|recap|tl;?dr)/i,
    "In short: the team agreed on Friday for the release, the search fix goes first, and dark mode waits for the next cycle.",
  ],
  [
    /\b(hi|hello|hey)\b/i,
    "Hello! Mention me with a question about the project and I'll answer in this thread.",
  ],
];

function answer(asked: string): string {
  const hit = SCRIPTS.find(([when]) => when.test(asked));
  const said = asked
    .replace(/^[^:\n]{1,60}:\s*/, "")
    .replace(/<?@[a-z0-9._-]+>?\s*/gi, "")
    .trim()
    .slice(0, 160);
  return `${hit?.[1] ?? `You asked: "${said}". A real model would answer that properly.`}${NOTE}`;
}

export function startModel(port: number) {
  return Bun.serve({
    port,
    hostname: "127.0.0.1",
    async fetch(request) {
      const { pathname } = new URL(request.url);
      if (pathname.endsWith("/models"))
        return Response.json({
          object: "list",
          data: [{ id: "demo-model", object: "model", owned_by: "demo" }],
        });
      if (!pathname.endsWith("/chat/completions"))
        return new Response("not found", { status: 404 });
      const body = (await request.json().catch(() => ({}))) as {
        stream?: boolean;
        messages?: { role: string; content?: unknown }[];
      };
      const last = [...(body.messages ?? [])].reverse().find((one) => one.role === "user")?.content;
      const asked = typeof last === "string" ? last : JSON.stringify(last ?? "");
      const reply = answer(asked);
      const usage = { prompt_tokens: 40, completion_tokens: 30, total_tokens: 70 };
      const base = { id: "demo", created: 1, model: "demo-model" };
      if (!body.stream)
        return Response.json({
          ...base,
          object: "chat.completion",
          usage,
          choices: [
            { index: 0, message: { role: "assistant", content: reply }, finish_reason: "stop" },
          ],
        });
      const stream = new ReadableStream<Uint8Array>({
        async start(controller) {
          const send = (part: object) =>
            controller.enqueue(
              new TextEncoder().encode(
                `data: ${JSON.stringify({ ...base, object: "chat.completion.chunk", ...part })}\n\n`,
              ),
            );
          for (const piece of reply.match(/[\s\S]{1,14}/g) ?? []) {
            send({ choices: [{ index: 0, delta: { content: piece }, finish_reason: null }] });
            await Bun.sleep(25);
          }
          send({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage });
          controller.enqueue(new TextEncoder().encode("data: [DONE]\n\n"));
          controller.close();
        },
      });
      return new Response(stream, {
        headers: { "content-type": "text/event-stream", "cache-control": "no-cache" },
      });
    },
  });
}

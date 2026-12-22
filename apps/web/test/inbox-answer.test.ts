import { expect, test } from "bun:test";
import { createPerchClient } from "@perch/api-client";
import { answerItem, each } from "../src/inbox/answer.ts";

function client(status = 200) {
  const asked: { path: string; body: unknown }[] = [];
  const api = createPerchClient({
    baseUrl: "http://perch.test",
    fetch: async (request: Request) => {
      asked.push({ path: new URL(request.url).pathname, body: await request.json() });
      return Response.json(
        status === 200 ? {} : { error: { code: "not_found", message: "permission not found" } },
        { status },
      );
    },
  });
  return { api, asked };
}

const WS = "11111111-1111-4111-8111-111111111111";
const REF = "22222222-2222-4222-8222-222222222222";

test("a session's permission is answered at the session", async () => {
  const { api, asked } = client();
  await answerItem(
    api,
    { workspace_id: WS, ref_type: "session_permission", ref_id: `${REF}:ask-1` },
    "deny",
  );
  expect(asked).toEqual([
    { path: `/api/sessions/${REF}/permissions/ask-1`, body: { answer: "deny" } },
  ]);
});

test("a bot's tool call is decided as a call, not as a session's permission", async () => {
  const { api, asked } = client();
  const item = { workspace_id: WS, ref_type: "bot_tool_call", ref_id: REF };
  await answerItem(api, item, "allow");
  await answerItem(api, item, "deny");
  const path = `/api/workspaces/${WS}/bot-tool-calls/${REF}/decide`;
  expect(asked).toEqual([
    { path, body: { decision: "approved" } },
    { path, body: { decision: "denied" } },
  ]);
});

test("a refused answer is an error, and does not stop the ones after it", async () => {
  const { api, asked } = client(404);
  const items = ["one", "two"].map((id) => ({
    workspace_id: WS,
    ref_type: "session_permission",
    ref_id: `${REF}:${id}`,
  }));
  await expect(each(items, (item) => answerItem(api, item, "allow"))).rejects.toThrow(
    "permission not found",
  );
  expect(asked).toHaveLength(2);
});

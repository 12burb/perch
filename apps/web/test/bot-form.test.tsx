import { afterAll, afterEach, describe, expect, spyOn, test } from "bun:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { BotForm, bodyOf, draftOf, EMPTY } from "../src/components/bots-section.tsx";
import { api } from "../src/lib/api.ts";
import { type BotRow, modelProfilesQuery } from "../src/lib/queries.ts";
import { fire, mount, settled } from "./mini-dom.ts";

/** What a bot is made and changed with: what was typed is what is sent, or nothing is. */

const post = spyOn(api, "POST");
const patch = spyOn(api, "PATCH");
afterAll(() => {
  post.mockRestore();
  patch.mockRestore();
});
afterEach(() => {
  post.mockReset();
  patch.mockReset();
});

const DESK: BotRow = {
  id: "b1",
  handle: "desk",
  name: "Desk",
  level: "ui",
  owner_id: "u1",
  visibility: "workspace",
  orchestrator: false,
  status: "active",
  source_error: null,
  channels: [],
  created_at: "2026-12-01T00:00:00.000Z",
  budget: { dailyUsd: 2.5, perHourRuns: 10 },
  spec: {
    persona: "You keep the newsroom posted.",
    brain: { profile: "Fast", temperature: 0.2 },
    tools: ["chat_read", "fan_out"],
    triggers: [
      { on: "mention" },
      { on: "keyword", match: "news", regex: true },
      { on: "keyword", match: "scoop" },
      { on: "schedule", cron: "0 9 * * 1-5", channel: "general" },
    ],
    mcp: [{ connection: "supabase" }],
    timezone: "Europe/London",
  },
};

async function sent(dailyUsd: string, bot?: BotRow) {
  const queries = new QueryClient({ defaultOptions: { queries: { staleTime: 60_000 } } });
  queries.setQueryData(modelProfilesQuery("w").queryKey, []);
  const answer = { data: {}, response: new Response(null, { status: 200 }) } as never;
  post.mockResolvedValue(answer);
  patch.mockResolvedValue(answer);
  const draft = { ...(bot ? draftOf(bot) : { ...EMPTY, handle: "d", name: "D" }), dailyUsd };
  const page = await mount(
    <QueryClientProvider client={queries}>
      <BotForm
        workspaceId="w"
        canAdmin
        draft={draft}
        onDraft={() => {}}
        onDone={() => {}}
        {...(bot ? { bot } : {})}
      />
    </QueryClientProvider>,
  );
  await fire(page.all("form")[0], "onSubmit");
  await settled(queries);
  const alerts = page.all("p").filter((one) => one.getAttribute("role") === "alert");
  await page.unmount();
  const call = (bot ? patch : post).mock.calls[0]?.[1] as
    | { body?: { budget?: unknown } }
    | undefined;
  return { budget: call?.body?.budget, asked: call !== undefined, alerts: alerts.length };
}

describe("a bot's daily budget", () => {
  test("is the amount typed, in either notation, and none only for an empty box", async () => {
    expect(await sent("2,5")).toEqual({ budget: { dailyUsd: 2.5 }, asked: true, alerts: 0 });
    post.mockClear();
    expect(await sent("")).toEqual({ budget: {}, asked: true, alerts: 0 });
  });

  test("one that cannot be read makes no bot and changes none, and says so", async () => {
    for (const typed of ["abc", "$5", "5 dollars", "0", "-3"]) {
      expect(await sent(typed)).toEqual({ budget: undefined, asked: false, alerts: 1 });
      expect(await sent(typed, DESK)).toEqual({ budget: undefined, asked: false, alerts: 1 });
    }
  });
});

describe("changing a bot", () => {
  test("a budget nobody touched stays what it is, also one the box would not take", async () => {
    for (const dailyUsd of [0, 0.0000001, 2.125]) {
      const bot = { ...DESK, budget: { dailyUsd } };
      expect(await sent(draftOf(bot).dailyUsd, bot)).toEqual({
        budget: { dailyUsd },
        asked: true,
        alerts: 0,
      });
      patch.mockClear();
    }
  });

  test("a form that was opened and saved changes nothing", () => {
    expect(bodyOf(draftOf(DESK), DESK)).toEqual({
      name: DESK.name,
      budget: DESK.budget,
      spec: { ...DESK.spec, tools: ["chat_read", "fan_out"], triggers: DESK.spec.triggers ?? [] },
    });
  });

  test("what the form does not show stays as it was", () => {
    const draft = {
      ...draftOf(DESK),
      name: "News desk",
      persona: "You answer in one line.",
      profile: "",
      tools: ["web_search" as const],
      mention: false,
      dm: true,
      keyword: "",
      dailyUsd: "",
      visibility: "private" as const,
    };
    expect(bodyOf(draft, DESK)).toEqual({
      name: "News desk",
      visibility: "private",
      budget: { perHourRuns: 10 },
      spec: {
        ...DESK.spec,
        persona: "You answer in one line.",
        brain: { temperature: 0.2 },
        tools: ["web_search", "fan_out"],
        triggers: [
          { on: "dm" },
          { on: "keyword", match: "scoop" },
          { on: "schedule", cron: "0 9 * * 1-5", channel: "general" },
        ],
      },
    });
  });
});

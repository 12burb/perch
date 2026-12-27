import { afterAll, afterEach, describe, expect, spyOn, test } from "bun:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { AuditSection } from "../src/components/audit-section.tsx";
import { PolicySection } from "../src/components/policy-section.tsx";
import { Tokens } from "../src/components/tokens-section.tsx";
import { UsageSection } from "../src/components/usage-section.tsx";
import { api } from "../src/lib/api.ts";
import {
  auditQuery,
  botsQuery,
  budgetsQuery,
  instanceSettingsQuery,
  membersQuery,
  policyQuery,
  usageQuery,
} from "../src/lib/queries.ts";
import { button, fire, type Mounted, mount, settled } from "./mini-dom.ts";

/** What a form holds, as the handlers read it; the document these mount in has no real forms. */
class Held {
  constructor(readonly form: { held: Record<string, string> }) {}
  get(name: string): string | null {
    return this.form.held[name] ?? null;
  }
}
const RealFormData = globalThis.FormData;
const submit = async (page: Mounted, form: number, held: Record<string, string>) => {
  globalThis.FormData = Held as unknown as typeof FormData;
  await fire(page.all("form")[form], "onSubmit", { currentTarget: { held, reset() {} } });
};

const spies = [spyOn(api, "GET"), spyOn(api, "PUT"), spyOn(api, "PATCH")] as const;
const [get, put, patch] = spies;
const answers = (status: number, data?: unknown) =>
  ({
    ...(status < 400 ? { data } : { error: "Bad Gateway" }),
    response: new Response(null, { status }),
  }) as never;
afterAll(() => {
  for (const spy of spies) spy.mockRestore();
});
afterEach(() => {
  globalThis.FormData = RealFormData;
  for (const spy of spies) spy.mockReset();
});

const DI = "019b52a1-0000-7000-8000-000000000001";
const ED = "019b52a1-0000-7000-8000-000000000002";
const DAWN = "019b52a1-0000-7000-8000-0000000000b0";
const GONE = "019b52a1-0000-7000-8000-0000000000ff";

function client() {
  const queries = new QueryClient({
    defaultOptions: { queries: { staleTime: 60_000, retry: false } },
  });
  queries.setQueryData(membersQuery("w").queryKey, [
    { user_id: DI, name: "Di", handle: "di", email: "di@example.test", role: "owner" },
    { user_id: ED, name: "Ed", handle: "ed", email: "ed@example.test", role: "member" },
  ] as never);
  queries.setQueryData(botsQuery("w").queryKey, [
    { id: DAWN, name: "Dawn", handle: "dawn" },
  ] as never);
  return queries;
}
const show = (queries: QueryClient, section: ReactNode) =>
  mount(<QueryClientProvider client={queries}>{section}</QueryClientProvider>);

describe("the policy", () => {
  test("one that did not load cannot be written over, and can be asked for again", async () => {
    get.mockResolvedValue(answers(502));
    const queries = client();
    const page = await show(queries, <PolicySection workspaceId="w" canAdmin />);
    await settled(queries);
    expect(page.all("div").find((one) => one.getAttribute("role") === "alert")).toBeDefined();
    expect(page.all("textarea")[0]?.hasAttribute("disabled")).toBe(true);
    expect(button(page, "Save policy")?.hasAttribute("disabled")).toBe(true);
    await fire(page.all("form")[0], "onSubmit");
    expect(put).not.toHaveBeenCalled();

    get.mockResolvedValue(answers(200, { yaml: "protect: [main]\n", rules: {}, notes: [] }));
    await fire(button(page, "Try again"), "onClick");
    await settled(queries);
    expect(page.all("textarea")[0]?.value).toBe("protect: [main]\n");
    expect(button(page, "Save policy")?.hasAttribute("disabled")).toBe(false);
    put.mockResolvedValue(answers(200, {}));
    await fire(page.all("form")[0], "onSubmit");
    expect(put.mock.calls[0]?.[1]).toMatchObject({ body: { yaml: "protect: [main]\n" } });
    await settled(queries);
    await page.unmount();
  });

  test("a policy that is there stays editable when a later look at it fails", async () => {
    const queries = client();
    queries.setQueryData(policyQuery("w").queryKey, {
      yaml: "a: 1",
      rules: {},
      notes: [],
    } as never);
    get.mockResolvedValue(answers(502));
    const page = await show(queries, <PolicySection workspaceId="w" canAdmin />);
    await queries.refetchQueries({ queryKey: policyQuery("w").queryKey });
    await settled(queries);
    expect(button(page, "Save policy")?.hasAttribute("disabled")).toBe(false);
    await page.unmount();
  });
});

describe("who did it, and whose it is", () => {
  test("the audit log names people and bots, and says a whole id for who left", async () => {
    const queries = client();
    const row = (id: string, more: Record<string, unknown>) => ({
      id,
      ts: "2026-12-24T12:00:00.000Z",
      actor_type: "user",
      actor_id: DI,
      action: "member.removed",
      target_type: "user",
      target_id: ED,
      ...more,
    });
    queries.setQueryData(auditQuery("w", { limit: 100 }).queryKey, {
      rows: [
        row("1", {}),
        row("2", { actor_type: "bot", actor_id: DAWN, target_type: "bot", target_id: DAWN }),
        row("3", { actor_id: GONE, target_type: "workspace", target_id: null }),
      ],
      actions: [],
    } as never);
    get.mockResolvedValue(answers(403));
    const page = await show(queries, <AuditSection workspaceId="w" />);
    await settled(queries);
    const cells = page.all("td").map((one) => one.textContent);
    expect(cells[1]).toBe("Person Di (@di)");
    expect(cells[3]).toBe("user Ed (@ed)");
    expect(cells[5]).toBe("Bot Dawn (@dawn)");
    expect(cells[9]).toBe(`Person ${GONE}`);
    await page.unmount();
  });

  test("spending and budgets go by name, and a budget is given to somebody picked by name", async () => {
    const queries = client();
    const slice = { calls: 1, estimated_calls: 0, input_tokens: 1, output_tokens: 1, cost_usd: 1 };
    for (const group of ["model", "actor"] as const) {
      queries.setQueryData(usageQuery("w", group).queryKey, {
        group_by: group,
        total_usd: 3,
        slices: [DI, DAWN, GONE, "system"].map((key) => ({ ...slice, key })),
        truncated: false,
      });
    }
    const budget = (id: string, subject_type: string, subject_id: string, period: string) => ({
      id,
      subject_type,
      subject_id,
      period,
      limit_usd: 5,
      spent_usd: 1,
      remaining_usd: 4,
    });
    queries.setQueryData(budgetsQuery("w").queryKey, {
      budgets: [budget("1", "user", DI, "day"), budget("2", "user", ED, "month")],
    } as never);
    const page = await show(queries, <UsageSection workspaceId="w" canAdmin />);
    const picker = page.all("select").find((one) => one.getAttribute("data-testid"));
    await fire(picker, "onChange", { currentTarget: { value: "actor" } });
    const first = page.all("tr").map((one) => one.childNodes[0]?.textContent);
    expect(first.slice(1)).toEqual(["Di (@di)", "Dawn (@dawn)", GONE, "Perch"]);
    const rows = page.all("li").map((one) => one.textContent);
    expect(rows[0]).toContain("Di (@di)");
    expect(rows[1]).toContain("Ed (@ed)");
    expect(page.all("button").map((one) => one.getAttribute("aria-label"))).toEqual([
      "Remove the Di (@di) budget (Day)",
      "Remove the Ed (@ed) budget (Month)",
      null,
    ]);

    put.mockResolvedValue(answers(200, {}));
    const whose = () => page.all("select").find((one) => one.getAttribute("name") === "who");
    const names = () => whose()?.options.map((one) => one.textContent);
    const subject = page
      .all("select")
      .find((one) => one.options.length === 3 && !one.getAttribute("name"));
    await fire(subject, "onChange", { currentTarget: { value: "bot" } });
    expect(names()).toEqual(["Dawn (@dawn)"]);
    await fire(subject, "onChange", { currentTarget: { value: "user" } });
    expect(names()).toEqual(["Di (@di)", "Ed (@ed)"]);

    // An amount nobody can read sets nothing; one typed with a comma is that amount.
    await submit(page, 0, { who: ED, limit: "abc", period: "month" });
    expect(put).not.toHaveBeenCalled();
    expect(page.text()).toContain("Write an amount");
    await submit(page, 0, { who: ED, limit: "2,5", period: "month" });
    expect(put.mock.calls[0]?.[1]).toMatchObject({
      body: { subject_type: "user", subject_id: ED, limit_usd: 2.5, period: "month" },
    });
    await settled(queries);
    await page.unmount();
  });
});

test("clearing how long the log is kept is not keeping it for ever", async () => {
  const queries = client();
  queries.setQueryData(auditQuery("w", { limit: 100 }).queryKey, {
    rows: [],
    actions: [],
  } as never);
  queries.setQueryData(instanceSettingsQuery().queryKey, { audit_retention_days: 30 } as never);
  patch.mockResolvedValue(answers(200, { audit_retention_days: 30 }));
  get.mockResolvedValue(answers(200, { audit_retention_days: 30 }));
  const page = await show(queries, <AuditSection workspaceId="w" />);
  for (const days of ["", " ", "abc"]) await submit(page, 0, { days });
  expect(patch).not.toHaveBeenCalled();
  expect(page.text()).toContain("Write a number of days");
  await submit(page, 0, { days: "0" });
  expect(patch.mock.calls[0]?.[1]).toEqual({ body: { audit_retention_days: 0 } } as never);
  await settled(queries);
  await page.unmount();
});

test("a token that may do nothing is not made, and the form says what is missing", async () => {
  const post = spyOn(api, "POST");
  const queries = client();
  queries.setQueryData(["tokens"], []);
  const page = await show(queries, <Tokens />);
  await submit(page, 0, { name: "ci" });
  expect(post).not.toHaveBeenCalled();
  expect(page.text()).toContain("Tick at least one thing");
  post.mockRestore();
  await page.unmount();
});

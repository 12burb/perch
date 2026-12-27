import { describe, expect, test } from "bun:test";
import { mcpToolName, mcpTools } from "../src/mcp.ts";

/** What a model knows an attached server's tools by (spec §5.3; task 3.6). */
describe("the names of attached tools", () => {
  test("one that fits is the server's and the tool's", () => {
    expect(mcpToolName("github-octocat", "list_issues")).toBe("mcp__github-octocat__list_issues");
    expect(mcpToolName("a.b", "c/d")).toBe("mcp__a_b__c_d");
  });

  test("two that are too long and begin alike are still two tools", () => {
    const server = "github-the-long-account-name-of-somebody";
    const names = ["create_pull_request", "create_pull_request_review"];
    const set = mcpTools([
      {
        provider: server,
        tools: names.map((name) => ({ name })),
        needsPerson: () => false,
        call: async () => null,
        ask: async () => "",
      },
    ]);
    expect(Object.keys(set)).toHaveLength(2);
    for (const key of Object.keys(set)) expect(key).toMatch(/^[a-zA-Z0-9_-]{1,64}$/);
    // The same one from one turn to the next.
    expect(mcpToolName(server, "create_pull_request_review")).toBe(Object.keys(set)[1] ?? "");
  });
});

import { describe, expect, test } from "bun:test";
import { asSchema } from "ai";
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

describe("what an attached tool takes", () => {
  const server = (inputSchema: unknown) =>
    mcpTools([
      {
        provider: "github",
        tools: [{ name: "create_issue", inputSchema }],
        needsPerson: () => false,
        call: async () => null,
        ask: async () => "",
      },
    ]).mcp__github__create_issue?.inputSchema;

  test("is what its server published", async () => {
    const published = {
      type: "object",
      properties: { owner: { type: "string" }, repo: { type: "string" } },
      required: ["owner", "repo"],
    };
    expect(await asSchema(server(published)).jsonSchema).toEqual(published as never);
    // Some providers refuse an object that does not say which properties it has.
    expect(await asSchema(server({ type: "object" })).jsonSchema).toEqual({
      type: "object",
      properties: {},
    });
  });

  test("is told without what providers refuse at the top, and its server still holds the call to it", async () => {
    const properties = { id: { type: "string" }, name: { type: "string" } };
    const either = [{ required: ["id"] }, { required: ["name"] }];
    for (const word of ["anyOf", "oneOf", "allOf"]) {
      const told = await asSchema(server({ type: "object", properties, [word]: either }))
        .jsonSchema;
      expect(told, word).toEqual({ type: "object", properties } as never);
    }
  });

  test("is any object when that is not something a model can be told", async () => {
    for (const nothing of [undefined, null, "object", { type: "string" }]) {
      expect((await asSchema(server(nothing)).jsonSchema).type).toBe("object");
    }
  });

  test("and is an object whatever the model sends", async () => {
    const { validate } = asSchema(server({ type: "object", properties: {} }));
    expect(await validate?.({ owner: "o" })).toMatchObject({ success: true });
    expect(await validate?.(["o"])).toMatchObject({ success: false });
  });
});

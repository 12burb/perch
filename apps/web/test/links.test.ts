import { describe, expect, test } from "bun:test";
import { QueryClient } from "@tanstack/react-query";
import { projectNamed, projectOfSession } from "../src/code/links.ts";
import { sessionQuery } from "../src/lib/queries.ts";

const PROJECTS = [
  { id: "01a29af7-df62-70b3-9750-90de3199e563", key: "demo" },
  { id: "01a29af7-df62-70b3-9750-90de3199e564", key: "site" },
];

describe("links into Code mode", () => {
  test("a project is found by its key and by its id", () => {
    // An unfurled `session:<id>` and a work item's "Open session" name the project by its id.
    expect(projectNamed(PROJECTS, "site")?.key).toBe("site");
    expect(projectNamed(PROJECTS, "01a29af7-df62-70b3-9750-90de3199e563")?.key).toBe("demo");
    expect(projectNamed(PROJECTS, "gone")).toBeUndefined();
    expect(projectNamed(undefined, "demo")).toBeUndefined();
    expect(projectNamed(PROJECTS, undefined)).toBeUndefined();
  });

  test("a session with no project named leads to the project it is in", async () => {
    // What an inbox row for a permission links to: `/<workspace>/code?session=<id>`.
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    client.setQueryData(sessionQuery("s1").queryKey, { id: "s1", project_id: "p1" } as never);
    expect(await projectOfSession(client, { session: "s1" })).toEqual({
      project: "p1",
      session: "s1",
    });
    expect(await projectOfSession(client, {})).toBeNull();
    expect(await projectOfSession(client, { session: 4 })).toBeNull();
  });

  test("a session that cannot be opened leaves the person on the projects", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    // No api answers in a unit test, which is a failure like a 404 is.
    expect(await projectOfSession(client, { session: "gone" })).toBeNull();
  });
});

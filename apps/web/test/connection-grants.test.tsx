import "@perch/ui/i18n/settings";
import { expect, test } from "bun:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Grants } from "../src/components/connections-section.tsx";
import { botsQuery, type ConnectionRow, connectionGrantsQuery } from "../src/lib/queries.ts";
import { mount } from "./mini-dom.ts";

/** Who may use a connection: what somebody gave out is listed, what came with a session is counted. */
test("the sessions that have a connection are a number, however many there are", async () => {
  const show = async (subjects: [string, string][]) => {
    const client = new QueryClient({ defaultOptions: { queries: { staleTime: 60_000 } } });
    client.setQueryData(botsQuery("w").queryKey, [{ id: "b1", name: "Deputy" }] as never);
    client.setQueryData(
      connectionGrantsQuery("w", "c").queryKey,
      subjects.map(([subject_type, subject_id]) => ({
        id: `g-${subject_id}`,
        subject_type,
        subject_id,
        obo: true,
      })) as never,
    );
    const page = await mount(
      <QueryClientProvider client={client}>
        <Grants workspaceId="w" row={{ id: "c", owner_type: "user" } as ConnectionRow} />
      </QueryClientProvider>,
    );
    const seen = {
      rows: page.all("li").map((one) => one.textContent ?? ""),
      said: page.all("p").map((one) => one.textContent ?? ""),
    };
    await page.unmount();
    return seen;
  };
  const sessions = Array.from({ length: 300 }, (_, n): [string, string] => ["session", `s${n}`]);

  const many = await show([...sessions, ["bot", "b1"]]);
  expect(many.rows).toHaveLength(1);
  expect(many.rows[0]).toContain("Deputy");
  expect(many.said).toContain(
    "Open coding sessions that have it: 300. Each loses it when it ends.",
  );
  // Sessions alone are not nobody.
  expect((await show(sessions)).said).not.toContain("Nothing may use it yet.");
  expect((await show([])).said).toContain("Nothing may use it yet.");
});

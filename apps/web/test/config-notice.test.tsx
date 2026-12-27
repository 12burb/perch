import { afterAll, expect, spyOn, test } from "bun:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { ConfigNotice } from "../src/code/config-notice.tsx";
import { api } from "../src/lib/api.ts";
import { projectsQuery } from "../src/lib/queries.ts";
import { fire, mount } from "./mini-dom.ts";

/** What a project page says of a .perch/project.json that does not hold as it is written (ADR-0216). */

const post = spyOn(api, "POST");
afterAll(() => post.mockRestore());

const settle = () => act(async () => Bun.sleep(5));

test("why the file does not hold is on the page, with a way to have it read again", async () => {
  const client = new QueryClient();
  client.setQueryData(projectsQuery("w").queryKey, []);
  const shown = (config_error: string | null) => (
    <QueryClientProvider client={client}>
      <ConfigNotice workspaceId="w" project={{ id: "p", config_error }} />
    </QueryClientProvider>
  );
  const quiet = await mount(shown(null));
  expect(quiet.text()).toBe("");
  await quiet.unmount();

  const page = await mount(shown(".perch/project.json: lets more run without asking: Bash *"));
  expect(page.text()).toContain("Bash *");
  const button = () => page.all("button")[0];
  expect(button()?.textContent).toBe("Read it again");

  post.mockResolvedValue({
    error: { error: { code: "conflict", message: "the project's runner is offline" } },
    response: new Response(null, { status: 409 }),
  } as never);
  await fire(button(), "onClick");
  await settle();
  expect(post.mock.calls[0]).toMatchObject([
    "/api/workspaces/{ws}/projects/{project}/config/reload",
    { params: { path: { ws: "w", project: "p" } } },
  ]);
  expect(page.text()).toContain("the project's runner is offline");

  post.mockResolvedValue({ data: {}, response: new Response(null, { status: 200 }) } as never);
  await fire(button(), "onClick");
  await settle();
  expect(page.text()).not.toContain("offline");
  expect(client.getQueryState(projectsQuery("w").queryKey)?.isInvalidated).toBe(true);
  await page.unmount();
});

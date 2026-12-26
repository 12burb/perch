import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { QueryClient, QueryClientProvider, useQuery } from "@tanstack/react-query";
import { act, type ReactNode } from "react";
import { NewProjectSection, ProjectList } from "../src/code/projects.tsx";
import { RunnerNotice } from "../src/code/runner-notice.tsx";
import { RunnerStatus, TokenNotice } from "../src/components/runner-status.tsx";
import { api } from "../src/lib/api.ts";
import {
  connectionsQuery,
  meQuery,
  projectsQuery,
  runnersQuery,
  templatesQuery,
} from "../src/lib/queries.ts";
import { resetSocket } from "../src/lib/ws.ts";
import { fire, type MiniElement, mount } from "./mini-dom.ts";

/** Where a project is, and what is said while that is not there (ADR-0205). */

class QuietSocket extends EventTarget {
  static readonly OPEN = 1;
  readyState = 0;
  send(): void {}
  close(): void {}
}

/** What the form holds, as the handler reads it; the document these mount in has no real forms. */
class Held {
  get(name: string): string | null {
    return name === "name" ? "Aviary" : null;
  }
}

const real = { socket: globalThis.WebSocket, form: globalThis.FormData };
const post = spyOn(api, "POST");
const get = spyOn(api, "GET");
beforeEach(() => {
  Reflect.set(globalThis, "WebSocket", QuietSocket);
});
afterEach(() => {
  Reflect.set(globalThis, "WebSocket", real.socket);
  globalThis.FormData = real.form;
  post.mockReset();
  get.mockReset();
});

const runner = (id: string, fields: Record<string, unknown>) => ({
  id,
  kind: "local",
  name: id,
  status: "offline",
  connected: false,
  owner_user_id: null,
  ...fields,
});

function clientWith(runners: unknown[]) {
  const client = new QueryClient({
    defaultOptions: { queries: { staleTime: 60_000, retry: false } },
  });
  const put = (query: { queryKey: readonly unknown[] }, data: unknown) =>
    client.setQueryData(query.queryKey, data);
  put(meQuery, { id: "ann" });
  put(runnersQuery("w"), runners);
  put(connectionsQuery("w"), []);
  put(templatesQuery(), []);
  return client;
}

async function shown(client: QueryClient, node: ReactNode) {
  const page = await mount(<QueryClientProvider client={client}>{node}</QueryClientProvider>);
  return {
    ...page,
    async unmount() {
      // While there is a document for it to let go of.
      resetSocket();
      await page.unmount();
    },
  };
}

test("a new project goes to the workspace's runner unless one of the person's own machines is chosen", async () => {
  const client = clientWith([
    runner("hosted", { kind: "hosted", status: "online", connected: true }),
    runner("Laptop", { owner_user_id: "ann", connected: true }),
    runner("Attic", { owner_user_id: "ann" }),
    runner("Ben's", { owner_user_id: "ben", connected: true }),
  ]);
  const page = await shown(client, <NewProjectSection workspaceId="w" canRotateKey={false} />);
  const choice = page.all("select").find((one) => one.getAttribute("name") === "runner_id");
  expect(choice?.childNodes.map((one) => one.textContent)).toEqual([
    "The workspace's runner",
    "Laptop",
    "Attic (offline)",
  ]);
  globalThis.FormData = Held as unknown as typeof FormData;
  post.mockResolvedValue({
    data: { id: "p" },
    response: new Response(null, { status: 201 }),
  } as never);
  const send = () => fire(page.all("form")[0], "onSubmit", { currentTarget: { reset: () => {} } });
  await send();
  await fire(choice, "onChange", { currentTarget: { value: "Laptop" } });
  await send();
  await Bun.sleep(5);
  const bodies = post.mock.calls.map((call) => (call[1] as { body: unknown }).body);
  expect(bodies).toEqual([
    { name: "Aviary", source: "empty" },
    { name: "Aviary", source: "empty", runner_id: "Laptop" },
  ]);
  await page.unmount();
});

test("an upload waits for its project, says what for, and is not lost with one answer on the way", async () => {
  const page = await shown(
    clientWith([]),
    <NewProjectSection workspaceId="w" canRotateKey={false} />,
  );
  const labelled = page.all("label").find((one) => one.textContent === "Upload files");
  await fire(labelled?.childNodes[0] as MiniElement | undefined, "onChange");
  // The last thing the form asks for.
  const picker = page.all("input").at(-1);
  await fire(picker, "onChange", { currentTarget: { files: [new File(["x"], "notes.txt")] } });
  const answer = (status: number, body: Record<string, unknown>) =>
    ({
      ...(status < 400 ? { data: { id: "p", ...body } } : { error: body }),
      response: new Response(null, { status }),
    }) as never;
  const waiting = "downloading the runner image";
  get.mockResolvedValueOnce(answer(200, { status: "pending", status_message: waiting }));
  // The network goes for a moment, and a proxy answers for an api that is restarting.
  get.mockRejectedValueOnce(new TypeError("Failed to fetch"));
  get.mockResolvedValueOnce(answer(502, {}));
  get.mockResolvedValue(answer(200, { status: "ready", status_message: null }));
  post.mockResolvedValue(answer(201, {}));
  globalThis.FormData = Held as unknown as typeof FormData;
  await fire(page.all("form")[0], "onSubmit", { currentTarget: { reset: () => {} } });
  globalThis.FormData = real.form;
  await act(async () => Bun.sleep(100));
  expect(page.text()).toContain(waiting);
  const sent = () => post.mock.calls.map((call) => String(call[0]).split("/").at(-1));
  const deadline = Date.now() + 5_000;
  while (sent().length < 2 && Date.now() < deadline) await act(async () => Bun.sleep(50));
  expect(sent()).toEqual(["projects", "files"]);
  await page.unmount();
}, 20_000);

test("the list says which projects are on somebody's own machine", async () => {
  const client = clientWith([
    runner("hosted", { kind: "hosted", connected: true }),
    runner("Laptop", { owner_user_id: "ann" }),
  ]);
  const project = (id: string, runner_id: string | null) => ({
    id,
    key: id,
    name: id,
    status: "error",
    status_message: null,
    default_branch: "main",
    default_engine: "acp",
    head: null,
    runner_id,
  });
  client.setQueryData(projectsQuery("w").queryKey, [
    project("one", "hosted"),
    project("two", "Laptop"),
    project("three", null),
  ] as never);
  const page = await shown(
    client,
    <ProjectList workspaceId="w" workspaceSlug="w" canDelete={false} />,
  );
  const where = page
    .all("span")
    .filter((one) => one.getAttribute("data-testid") === "project-machine");
  expect(where.map((one) => one.textContent)).toEqual(["on Laptop"]);
  await page.unmount();
});

test("a project page says what it is waiting for, and asks again for what was refused meanwhile", async () => {
  const key = runnersQuery("w").queryKey;
  const client = clientWith([]);
  const notice = async (fields: Record<string, unknown>) => {
    client.setQueryData(key, [runner("r", fields)] as never);
    const page = await shown(client, <RunnerNotice workspaceId="w" runnerId="r" />);
    const [line] = page.all("p");
    const said = line ? [line.getAttribute("role"), line.textContent] : null;
    await page.unmount();
    return said;
  };
  const hosted = { kind: "hosted" };
  expect(await notice({ ...hosted, status: "online", connected: true })).toBeNull();
  // Stopped for having had nothing to do is nothing to tell anybody.
  expect(await notice(hosted)).toBeNull();
  expect(await notice({ ...hosted, status: "starting" })).toEqual([
    "status",
    "Starting the workspace's runner…",
  ]);
  expect((await notice({ ...hosted, status: "pulling" }))?.[1]).toContain("Downloading");
  expect((await notice({ ...hosted, status: "failed" }))?.[0]).toBe("alert");
  expect((await notice({ name: "Laptop" }))?.[1]).toContain("on Laptop, which is offline");

  // The file tree gave up while the runner was on its way: it is read again once that is there.
  client.setQueryData(key, [runner("r", { ...hosted, status: "starting" })] as never);
  let asked = 0;
  const Tree = () => {
    useQuery({ queryKey: ["tree"], queryFn: () => Promise.reject(new Error(`no ${++asked}`)) });
    return null;
  };
  const page = await shown(
    client,
    <>
      <Tree />
      <RunnerNotice workspaceId="w" runnerId="r" />
    </>,
  );
  await act(async () => Bun.sleep(20));
  expect(asked).toBe(1);
  const there = runner("r", { ...hosted, status: "online", connected: true });
  await act(async () => {
    client.setQueryData(key, [there] as never);
    await Bun.sleep(20);
  });
  expect(asked).toBe(2);
  await page.unmount();
});

test("the Environments page tells a stopped runner from one on its way, and names the day a token ends", async () => {
  const client = clientWith([]);
  const said = async (fields: Record<string, unknown>) => {
    const row = runner("r", { token_expires_at: null, ...fields }) as never;
    const page = await shown(
      client,
      <>
        <RunnerStatus runner={row} />
        <TokenNotice runner={row} />
      </>,
    );
    const text = page.text();
    await page.unmount();
    return text;
  };
  const day = 24 * 60 * 60_000;
  const ends = (ms: number) => ({ token_expires_at: new Date(Date.now() + ms).toISOString() });
  expect(await said({ kind: "hosted" })).toBe("Stopped until needed");
  expect(await said({ kind: "hosted", status: "pulling" })).toBe("Downloading its image");
  expect(await said({ kind: "hosted", status: "failed" })).toBe("Could not start");
  expect(await said({ status: "online", connected: true, ...ends(day) })).toBe("Online");
  const date = new Date(Date.now() + day).toLocaleDateString();
  expect(await said(ends(day))).toBe(
    `OfflineIts token ends on ${date}, unless it connects before then.`,
  );
  expect(await said(ends(-day))).toContain("Its token has ended");
});

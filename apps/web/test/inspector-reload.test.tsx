import { expect, test } from "bun:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, useRef } from "react";
import { ScreenshotButton, useInspector } from "../src/code/inspector.tsx";
import { fire, miniWindow, mount } from "./mini-dom.ts";

const ORIGIN = "http://3000.perch.test";

test("a page that reloads while the inspector is on is told so again", async () => {
  let hear: (event: unknown) => void = () => {};
  const listen = miniWindow.addEventListener;
  miniWindow.addEventListener = ((_type: string, run: typeof hear) => {
    hear = run;
  }) as typeof listen;
  const told: { type: string; nonce: string }[] = [];
  const page = { postMessage: (message: (typeof told)[number]) => told.push(message) };
  function Pane() {
    const frame = useRef({ contentWindow: page, src: `${ORIGIN}/` } as never);
    const inspector = useInspector(frame, 0);
    return (
      <button type="button" onClick={inspector.toggle}>
        {inspector.on ? "on" : "off"}
      </button>
    );
  }
  const loads = (nonce: string) =>
    act(async () =>
      hear({
        source: page,
        origin: ORIGIN,
        data: { source: "perch-inspector", nonce, type: "ready" },
      }),
    );
  const enabled = (nonce: string) =>
    told.filter((one) => one.type === "enable" && one.nonce === nonce).length;

  const pane = await mount(<Pane />);
  await loads("first");
  expect(enabled("first")).toBe(0);
  await fire(pane.all("button")[0], "onClick");
  expect(enabled("first")).toBe(1);

  // The dev server reloads the page inside the frame: a new client, which starts switched off.
  await loads("second");
  expect(pane.text()).toBe("on");
  expect(enabled("second")).toBe(1);

  // And one it had kept, which comes back with the nonce it had.
  await loads("second");
  expect(enabled("second")).toBe(2);

  // The shortcut pressed inside the page: the pane is what knows whether it is on.
  const shortcut = () =>
    act(async () =>
      hear({
        source: page,
        origin: ORIGIN,
        data: { source: "perch-inspector", nonce: "second", type: "toggle" },
      }),
    );
  await shortcut();
  expect(pane.text()).toBe("off");
  expect(told.at(-1)).toMatchObject({ type: "disable", nonce: "second" });
  await shortcut();
  expect(pane.text()).toBe("on");

  await fire(pane.all("button")[0], "onClick");
  expect(told.at(-1)).toMatchObject({ type: "disable", nonce: "second" });
  await pane.unmount();
  miniWindow.addEventListener = listen;
});

test("a frame that has gone to another site is not listened to, and not told anything", async () => {
  let hear: (event: unknown) => void = () => {};
  const listen = miniWindow.addEventListener;
  miniWindow.addEventListener = ((_type: string, run: typeof hear) => {
    hear = run;
  }) as typeof listen;
  const told: { origin: string }[] = [];
  const page = { postMessage: (_message: unknown, origin: string) => told.push({ origin }) };
  function Pane() {
    const frame = useRef({ contentWindow: page, src: `${ORIGIN}/p/ws/3000/` } as never);
    const inspector = useInspector(frame, 0);
    return (
      <button type="button" onClick={inspector.toggle}>
        {inspector.ready ? "ready" : "waiting"}
      </button>
    );
  }
  const pane = await mount(<Pane />);
  // The same window, whose page followed a link out of the preview.
  const says = (origin: string) =>
    act(async () =>
      hear({
        source: page,
        origin,
        data: { source: "perch-inspector", nonce: "one", type: "ready" },
      }),
    );
  await says("https://elsewhere.example");
  expect(pane.text()).toBe("waiting");
  await says(ORIGIN);
  expect(pane.text()).toBe("ready");
  await fire(pane.all("button")[0], "onClick");
  expect(new Set(told.map((one) => one.origin))).toEqual(new Set([ORIGIN]));
  await pane.unmount();
  miniWindow.addEventListener = listen;
});

test("a picture is only offered to channels its author can write in", async () => {
  const channel = (name: string, member: boolean, archived: boolean) => ({
    id: name,
    name,
    member,
    archived,
  });
  const page = await mount(
    <QueryClientProvider client={new QueryClient()}>
      <ScreenshotButton
        workspaceId="w"
        projectId="p"
        port={5173}
        path="/"
        channels={[
          channel("ship", true, false),
          channel("old-news", true, true),
          channel("not-mine", false, false),
        ]}
        onChip={() => {}}
      />
    </QueryClientProvider>,
  );
  expect(page.text()).toContain("#ship");
  expect(page.text()).not.toContain("old-news");
  expect(page.text()).not.toContain("not-mine");
  await page.unmount();
});

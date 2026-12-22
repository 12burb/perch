import { expect, test } from "bun:test";
import { act, useRef } from "react";
import { useInspector } from "../src/code/inspector.tsx";
import { fire, miniWindow, mount } from "./mini-dom.ts";

test("a page that reloads while the inspector is on is told so again", async () => {
  let hear: (event: unknown) => void = () => {};
  const listen = miniWindow.addEventListener;
  miniWindow.addEventListener = ((_type: string, run: typeof hear) => {
    hear = run;
  }) as typeof listen;
  const told: { type: string; nonce: string }[] = [];
  const page = { postMessage: (message: (typeof told)[number]) => told.push(message) };
  function Pane() {
    const frame = useRef({ contentWindow: page, src: "http://3000.perch.test/" } as never);
    const inspector = useInspector(frame, 0);
    return (
      <button type="button" onClick={inspector.toggle}>
        {inspector.on ? "on" : "off"}
      </button>
    );
  }
  const loads = (nonce: string) =>
    act(async () =>
      hear({ source: page, data: { source: "perch-inspector", nonce, type: "ready" } }),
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

  await fire(pane.all("button")[0], "onClick");
  expect(told.at(-1)).toMatchObject({ type: "disable", nonce: "second" });
  await pane.unmount();
  miniWindow.addEventListener = listen;
});

import { expect, test } from "bun:test";
import { EditMessage, editable } from "../src/chat/edit-message.tsx";
import type { MessageRow } from "../src/lib/queries.ts";
import { mount } from "./mini-dom.ts";

function said(id: string, text: string): MessageRow {
  return { id, blocks: [{ type: "text", text }] } as unknown as MessageRow;
}

const form = (message: MessageRow) => (
  <EditMessage message={message} onSave={() => {}} onCancel={() => {}} />
);

test("a message of several lines is edited as it was written", async () => {
  const page = await mount(form(said("m1", "first line\nsecond line")));
  const box = [...page.all("textarea"), ...page.all("input")][0];
  expect(box?.value).toBe("first line\nsecond line");
  await page.unmount();
});

test("pressing Edit on another message opens that one, not what was typed for the last", async () => {
  const page = await mount(form(said("m1", "one")));
  const box = () => [...page.all("textarea"), ...page.all("input")][0];
  await page.render(form(said("m2", "two")));
  expect(box()?.value).toBe("two");
  if (box()) (box() as { value: string }).value = "typed for the second";
  await page.render(form(said("m3", "three")));
  expect(box()?.value).toBe("three");
  await page.unmount();
});

test("a message that holds a file is not offered an edit that would drop it", () => {
  const of = (...blocks: object[]) => ({ blocks }) as unknown as MessageRow;
  expect(editable(of({ type: "text", text: "hello" }))).toBe(true);
  expect(editable(of({ type: "file", fileId: "f" }))).toBe(false);
  expect(editable(of({ type: "text", text: "see" }, { type: "file", fileId: "f" }))).toBe(false);
});

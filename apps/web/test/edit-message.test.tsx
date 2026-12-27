import { expect, test } from "bun:test";
import { EditMessage, editable } from "../src/chat/edit-message.tsx";
import type { MessageRow } from "../src/lib/queries.ts";
import { fire, mount } from "./mini-dom.ts";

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

test("an edit keeps the files that went out with the words, and is not offered where it would drop something", async () => {
  const of = (...blocks: object[]) => ({ id: "m", blocks }) as unknown as MessageRow;
  const words = { type: "text", text: "teh plan" };
  const file = { type: "file", fileId: "f" };
  expect(editable(of(words))).toBe(true);
  expect(editable(of(file))).toBe(false);
  expect(editable(of(words, { type: "code", code: "x" }))).toBe(false);
  expect(editable(of(words, file))).toBe(true);

  const saved: object[] = [];
  const save = async (message: MessageRow, text: string) => {
    const real = globalThis.FormData;
    // The small document has no forms to read: this is what the browser reads out of this one.
    Reflect.set(
      globalThis,
      "FormData",
      class {
        get = () => text;
      },
    );
    const page = await mount(
      <EditMessage message={message} onSave={(body) => saved.push(body)} onCancel={() => {}} />,
    );
    expect(page.all("textarea")[0]?.value).toBe("teh plan");
    await fire(page.all("form")[0], "onSubmit");
    await page.unmount();
    globalThis.FormData = real;
  };
  await save(of(words), "the plan");
  await save(of(words, file), "the plan");
  await save(of(words, file), " ");
  expect(saved).toEqual([
    { text: "the plan" },
    { blocks: [{ type: "text", text: "the plan" }, file] },
    { blocks: [file] },
  ]);
});

import AxeBuilder from "@axe-core/playwright";
import { expect, type Page, test } from "@playwright/test";
import {
  actionsOf,
  createWorkspace,
  isMobile,
  PASSWORD,
  secondBrowser,
  signUp,
  uniqueEmail,
} from "./helpers.ts";

/**
 * Task 2.2 (spec §5.2): what is said in a channel. Everything the task names, in the order a
 * conversation actually goes: a message, a mention picked from the list, a reply in a thread, the
 * hover toolbar's pin and save, an edit with its history, a delete, and the unread count going back
 * to nothing when the other person reads it.
 *
 * Two browsers, because a message is only a message when somebody else sees it.
 */

test("say it, mention, thread, pin, save, edit, delete — and the unread clears", async ({
  page,
  browser,
}, info) => {
  test.setTimeout(180_000);
  const mobile = isMobile(info.project.name);
  await signUp(page, "Wren", uniqueEmail("wren"));
  const slug = await createWorkspace(page, "Talk Nest");

  // A channel to talk in.
  const form = page.getByRole("form", { name: "Start a channel" });
  await form.getByLabel("Name", { exact: true }).fill("general");
  await form.getByRole("button", { name: "Create channel" }).click();
  const channel = page.getByRole("region", { name: "#general" });
  await expect(channel).toBeVisible({ timeout: 30_000 });
  const channelUrl = page.url();

  // A second person in the workspace, and in the channel.
  const inviteeEmail = uniqueEmail("robin");
  const { accept_url } = await page.evaluate(async (email: string) => {
    const body = (await (await fetch("/api/workspaces")).json()) as {
      workspaces: Array<{ id: string }>;
    };
    const workspaceId = body.workspaces[0]?.id ?? "";
    const invited = await fetch(`/api/workspaces/${workspaceId}/invites`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email, role: "member" }),
    });
    return (await invited.json()) as { accept_url: string };
  }, inviteeEmail);

  const robin = await secondBrowser(browser);
  await robin.goto(new URL(accept_url).pathname);
  await robin.getByRole("link", { name: "Create an account to accept" }).click();
  await robin.getByLabel("Name").fill("Robin");
  await robin.getByLabel("Email").fill(inviteeEmail);
  await robin.getByLabel("Password").fill(PASSWORD);
  await robin.getByRole("button", { name: "Create account" }).click();
  await robin.getByRole("button", { name: "Accept invite" }).click();
  const robinRow = robin.getByTestId("channel-row").filter({ hasText: "general" });
  await robinRow.getByRole("button", { name: "Join" }).click();
  await robinRow.getByRole("link", { name: "Open general" }).click();
  await expect(robin.getByRole("region", { name: "#general" })).toBeVisible();

  // ── A message, and the other person sees it ─────────────────────────────────────────────────
  const composer = page.getByRole("textbox", { name: "Say something in #general" });
  await composer.fill("morning all");
  await composer.press("Enter");
  const flow = page.getByRole("log", { name: "Messages in #general" });
  await expect(flow.getByTestId("message").filter({ hasText: "morning all" })).toBeVisible({
    timeout: 30_000,
  });
  await expect(
    robin.getByRole("log", { name: "Messages in #general" }).getByTestId("message"),
  ).toContainText(["morning all"], { timeout: 30_000 });

  // ── A mention, picked from the list the composer offers ─────────────────────────────────────
  await composer.click();
  await page.keyboard.type("over to you @rob");
  const mentions = page.getByRole("listbox", { name: "Mentions" });
  await expect(mentions).toBeVisible();
  await expect(mentions.getByRole("option")).toContainText(["Robin"]);
  await page.keyboard.press("Enter");
  // The handle comes from the email a test account signed up with, so it is `robin-<stamp>`.
  await expect(composer).toHaveValue(/over to you <@robin-[0-9-]+> $/);
  await composer.press("Enter");
  // It arrives as a mention, not as the token that was typed.
  const mentioned = flow.getByTestId("message").filter({ hasText: "over to you" });
  await expect(mentioned.getByTestId("mention")).toContainText("@robin", { timeout: 30_000 });

  // ── A thread, with its reply count ──────────────────────────────────────────────────────────
  const first = flow.getByTestId("message").filter({ hasText: "morning all" });
  await (await actionsOf(first)).getByRole("button", { name: "Reply" }).click();
  const thread = page.getByTestId("thread");
  await expect(thread).toBeVisible();
  const threadBox = page.getByRole("textbox", { name: "Reply in this thread" });
  await threadBox.fill("morning");
  await threadBox.press("Enter");
  await expect(thread.getByTestId("message")).toContainText(["morning all", "morning"], {
    timeout: 30_000,
  });
  await expect(first.getByTestId("reply-count")).toHaveText("1 replies", { timeout: 30_000 });
  await page.getByRole("button", { name: "Close thread" }).click();

  // ── The hover toolbar: pin, and save for later ──────────────────────────────────────────────
  await (await actionsOf(first)).getByRole("button", { name: "Pin", exact: true }).click();
  await expect(first.getByText("Pinned")).toBeVisible({ timeout: 30_000 });
  await (await actionsOf(first)).getByRole("button", { name: "Save for later" }).click();
  await expect(first.getByText("Saved")).toBeVisible({ timeout: 30_000 });
  // A pin is the channel's, so the other person sees it too; a save is one person's own.
  const robinFirst = robin
    .getByRole("log", { name: "Messages in #general" })
    .getByTestId("message")
    .filter({ hasText: "morning all" });
  await expect(robinFirst.getByText("Pinned")).toBeVisible({ timeout: 30_000 });
  await expect(robinFirst.getByText("Saved")).toBeHidden();

  if (!mobile) {
    const scan = await new AxeBuilder({ page }).include("main").analyze();
    expect(scan.violations).toEqual([]);
  }

  // ── An edit, and what it said before ────────────────────────────────────────────────────────
  await (await actionsOf(first)).getByRole("button", { name: "Edit" }).click();
  const editForm = page.getByRole("form", { name: "Edit message" });
  await editForm.getByLabel("Edit message").fill("morning all, and welcome");
  await editForm.getByRole("button", { name: "Save" }).click();
  await expect(
    flow.getByTestId("message").filter({ hasText: "morning all, and welcome" }),
  ).toBeVisible({ timeout: 30_000 });
  await flow
    .getByTestId("message")
    .filter({ hasText: "and welcome" })
    .getByRole("button", { name: "(edited)" })
    .click();
  const history = page.getByRole("list", { name: "Edit history" });
  await expect(history.getByTestId("edit")).toContainText(["morning all"]);
  await page.getByRole("button", { name: "Close history" }).click();

  // ── A delete leaves a hole, not a lie ───────────────────────────────────────────────────────
  const mine = flow.getByTestId("message").filter({ hasText: "over to you" });
  await (await actionsOf(mine)).getByRole("button", { name: "Delete" }).click();
  // It asks first, and No is an answer.
  const asked = page.getByRole("dialog", { name: "Delete this message?" });
  await asked.getByRole("button", { name: "Keep it" }).click();
  await expect(asked).toBeHidden();
  await expect(mine).toBeVisible();
  await (await actionsOf(mine)).getByRole("button", { name: "Delete" }).click();
  await asked.getByRole("button", { name: "Delete" }).click();
  await expect(flow.getByText("This message was deleted.")).toBeVisible({ timeout: 30_000 });

  // ── Read state: Robin's unread goes back to nothing once they have read it ──────────────────
  await robin.goto(`/${slug}/home`);
  const robinChannelRow = robin.getByTestId("channel-row").filter({ hasText: "general" });
  await expect(robinChannelRow).toBeVisible();
  await robinChannelRow.getByRole("link", { name: "Open general" }).click();
  await expect(robin.getByRole("region", { name: "#general" })).toBeVisible();
  // Back on Home, the sidebar carries no unread badge for a channel that has been read.
  await robin.goto(`/${slug}/home`);
  if (mobile) await robin.getByRole("button", { name: "Toggle sidebar" }).click();
  const link = robin.getByRole("link", { name: "#general" });
  await expect(link).toBeVisible({ timeout: 30_000 });
  await expect(link).not.toContainText(/[0-9]/, { timeout: 30_000 });

  await page.goto(channelUrl);
  await robin.context().close();
});

/** A channel of one's own with something said in it, by the api: the page is what is tested here. */
async function channelWith(
  page: Page,
  name: string,
  said: { text: string; replyTo?: number }[],
): Promise<{ url: string; ids: string[] }> {
  return page.evaluate(
    async ({ name, said }) => {
      const json = async (path: string, body?: unknown) =>
        (
          await fetch(path, {
            ...(body
              ? {
                  method: "POST",
                  headers: { "content-type": "application/json" },
                  body: JSON.stringify(body),
                }
              : {}),
          })
        ).json();
      const { workspaces } = (await json("/api/workspaces")) as {
        workspaces: { id: string; slug: string }[];
      };
      const [workspace] = workspaces;
      const base = `/api/workspaces/${workspace?.id}/channels`;
      const channel = (await json(base, { type: "public", name })) as { id: string };
      const ids: string[] = [];
      for (const { text, replyTo } of said) {
        const root = replyTo === undefined ? {} : { thread_root_id: ids[replyTo] };
        const row = (await json(`${base}/${channel.id}/messages`, { text, ...root })) as {
          id: string;
        };
        ids.push(row.id);
      }
      return { url: `/${workspace?.slug}/home/${channel.id}`, ids };
    },
    { name, said },
  );
}

test("a long channel is read back to its first message, and nothing jumps on the way", async ({
  page,
}, info) => {
  test.setTimeout(180_000);
  await signUp(page, "Quill", uniqueEmail("quill"));
  await createWorkspace(page, "Long Nest");
  // Messages of every height: what is above has to be measured before it can be stood on.
  const { url } = await channelWith(
    page,
    "history",
    Array.from({ length: 250 }, (_, i) => ({
      text: `line ${i + 1};${" and more of it".repeat((i * 7) % 40)}`,
    })),
  );
  await page.goto(url);
  const flow = page.getByRole("log", { name: "Messages in #history" });
  await expect(flow.getByText("line 250;")).toBeInViewport({ timeout: 30_000 });

  // Up a screen at a time, the way a wheel or a thumb goes. A page of history that lands above must
  // not move what is being read: whatever is on screen stays put while nobody scrolls.
  const first = flow.getByText("line 1;", { exact: false }).first();
  let biggest = 0;
  for (let i = 0; i < 400 && !(await first.isVisible()); i += 1) {
    await flow.evaluate((el) => el.scrollBy(0, -500));
    const before = await flow.evaluate(async (el) => {
      const row = () =>
        [...el.querySelectorAll("[data-message-id]")].find(
          (one) => one.getBoundingClientRect().top >= el.getBoundingClientRect().top,
        );
      await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
      const seen = row();
      const at = seen?.getBoundingClientRect().top ?? 0;
      await new Promise((done) => setTimeout(done, 60));
      const now = seen?.isConnected ? seen.getBoundingClientRect().top : at;
      return Math.abs(now - at);
    });
    biggest = Math.max(biggest, before);
  }
  await expect(first).toBeVisible();
  expect(biggest).toBeLessThan(24);

  // And back to the end in one go.
  await page.getByRole("button", { name: "Jump to the latest" }).click();
  await expect(flow.getByText("line 250;")).toBeInViewport({ timeout: 30_000 });
  if (isMobile(info.project.name)) {
    // Where the hidden toolbar is on a laptop: a tap there does nothing by itself on a phone.
    const last = flow.getByTestId("message").filter({ hasText: "line 250;" });
    const box = await last.boundingBox();
    if (!box) throw new Error("the last message has no box");
    let changed = 0;
    page.on("request", (request) => {
      if (["DELETE", "PATCH"].includes(request.method())) changed += 1;
    });
    await page.touchscreen.tap(box.x + box.width - 20, box.y + 20);
    await expect(last.getByRole("button", { name: "Delete" })).toBeVisible();
    expect(changed).toBe(0);
  }
});

test("a link opens its message, and another channel starts from nothing", async ({ page }) => {
  test.setTimeout(180_000);
  await signUp(page, "Finch", uniqueEmail("finch"));
  await createWorkspace(page, "Link Nest");
  const said = Array.from({ length: 160 }, (_, i) => ({ text: `entry ${i + 1};` }));
  const general = await channelWith(page, "general", [
    { text: "**Release** is out: https://example.com/notes" },
    { text: "a reply, deep in a thread", replyTo: 0 },
    ...said,
  ]);
  const ops = await channelWith(page, "ops", [{ text: "all quiet" }]);

  // A reply opens in its thread, with the keyboard on it.
  await page.goto(`${general.url}?message=${general.ids[1]}`);
  const thread = page.getByTestId("thread");
  const reply = thread.getByTestId("message").filter({ hasText: "deep in a thread" });
  await expect(reply).toBeInViewport({ timeout: 30_000 });
  await expect(reply).toBeFocused();
  // Markdown is drawn, and an address is a link that leaves this page alone.
  const root = thread.getByTestId("message").filter({ hasText: "is out" });
  await expect(root.locator("strong")).toHaveText("Release", { timeout: 30_000 });
  await expect(root.getByRole("link", { name: "https://example.com/notes" })).toHaveAttribute(
    "target",
    "_blank",
  );

  // An old message opens where it was said, with what came after it still to be read.
  await page.goto(`${general.url}?message=${general.ids[30]}`);
  const flow = page.getByRole("log", { name: "Messages in #general" });
  await expect(flow.getByText("entry 29;")).toBeInViewport({ timeout: 30_000 });
  await page.getByRole("button", { name: "Jump to the latest" }).click();
  await expect(flow.getByText("entry 160;")).toBeInViewport({ timeout: 30_000 });
  await expect(page).toHaveURL(new RegExp(`${general.url}$`));

  // One among the newest is there before the link has been followed, and the end is not taken for it.
  await page.goto(`${general.url}?message=${general.ids[100]}`);
  await expect(flow.getByText("entry 99;")).toBeInViewport({ timeout: 30_000 });
  await expect(flow.getByText("entry 160;")).not.toBeInViewport();
  await page.getByRole("button", { name: "Jump to the latest" }).click();
  await expect(flow.getByText("entry 160;")).toBeInViewport({ timeout: 30_000 });

  // Another channel, by a link inside the app: neither the thread nor the half-typed topic comes.
  const last = flow.getByTestId("message").filter({ hasText: "entry 160;" });
  await (await actionsOf(last)).getByRole("button", { name: "Reply" }).click();
  await expect(thread).toBeVisible();
  await page.getByLabel("Topic").fill("for general only");
  await page.evaluate((to) => {
    history.pushState({}, "", to);
    dispatchEvent(new PopStateEvent("popstate"));
  }, ops.url);
  await expect(page.getByRole("region", { name: "#ops" })).toBeVisible({ timeout: 30_000 });
  await expect(thread).toBeHidden();
  await expect(page.getByLabel("Topic")).toHaveValue("");
});

test("a link stays on its message when older ones arrive above it on the way there", async ({
  page,
}) => {
  test.setTimeout(120_000);
  await signUp(page, "Dunnock", uniqueEmail("dunnock"));
  await createWorkspace(page, "Slow Nest");
  const said = Array.from({ length: 160 }, (_, i) => ({ text: `entry ${i + 1};` }));
  const { url, ids } = await channelWith(page, "general", said);

  // A slow line: the page is read again, further back, and that arrives as the scrolling has begun and
  // before the next frame of it is drawn.
  await page.addInitScript(() => {
    const { fetch: ask, requestAnimationFrame: draw } = window;
    const again = Promise.withResolvers<void>();
    const begun = Promise.withResolvers<void>();
    const waiting: FrameRequestCallback[] = [];
    let still = false;
    window.requestAnimationFrame = (run) =>
      draw((at) => (still ? void waiting.push(run) : run(at)));
    const slow = async (input: RequestInfo | URL, init?: RequestInit) => {
      const answer = await ask(input, init);
      const { searchParams } = new URL(input instanceof Request ? input.url : input, origin);
      if (searchParams.has("ids")) await again.promise;
      if (searchParams.get("limit") === "200") {
        again.resolve();
        await begun.promise;
      }
      return answer;
    };
    window.fetch = Object.assign(slow, ask);
    const onFocus = (event: FocusEvent) => {
      if (!(event.target as Element).matches("[data-message-id]")) return;
      removeEventListener("focusin", onFocus);
      still = true;
      begun.resolve();
      setTimeout(() => {
        still = false;
        for (const run of waiting.splice(0)) draw(run);
        setTimeout(() => {
          document.documentElement.dataset.settled = "1";
        }, 300);
      }, 700);
    };
    addEventListener("focusin", onFocus);
  });
  await page.goto(`${url}?message=${ids[98]}`);
  const flow = page.getByRole("log", { name: "Messages in #general" });
  await expect(page.locator("html")).toHaveAttribute("data-settled", "1", { timeout: 30_000 });
  await expect(flow.getByText("entry 99;")).toBeInViewport({ timeout: 10_000 });
  // Until the reader goes on by themselves, by the wheel here.
  await flow.hover();
  await page.mouse.wheel(0, -900);
  await expect(flow.getByText("entry 99;")).not.toBeInViewport();
  // All of it is here, down to the end, and the way there leaves the link as well.
  await page.getByRole("button", { name: "Jump to the latest" }).click();
  await expect(flow.getByText("entry 160;")).toBeInViewport({ timeout: 10_000 });
  await expect(page).toHaveURL(new RegExp(`${url}$`));
});

test("what is said without a connection is shown, and arrives once and in order", async ({
  page,
}) => {
  await signUp(page, "Swift", uniqueEmail("swift"));
  await createWorkspace(page, "Train Nest");
  const { url } = await channelWith(page, "train", [{ text: "leaving the station" }]);
  await page.goto(url);
  const flow = page.getByRole("log", { name: "Messages in #train" });
  await expect(flow.getByTestId("message")).toHaveCount(1, { timeout: 30_000 });
  const composer = page.getByRole("textbox", { name: "Say something in #train" });

  await page.context().setOffline(true);
  for (const text of ["into the tunnel", "still in it", "nearly out"]) {
    await composer.fill(text);
    await composer.press("Enter");
  }
  await expect(composer).toHaveValue("");
  await expect(flow.getByTestId("unsent")).toHaveCount(3);
  await expect(flow.getByTestId("unsent").first()).toContainText("Not sent yet");

  await page.context().setOffline(false);
  await expect(flow.getByTestId("unsent")).toHaveCount(0, { timeout: 30_000 });
  await expect(flow.getByTestId("message")).toContainText(
    ["leaving the station", "into the tunnel", "still in it", "nearly out"],
    { timeout: 30_000 },
  );
  // And it is so for everybody, not only here.
  await page.reload();
  await expect(flow.getByTestId("message")).toHaveCount(4, { timeout: 30_000 });
});

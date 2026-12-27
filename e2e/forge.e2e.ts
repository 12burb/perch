import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import AxeBuilder from "@axe-core/playwright";
import { expect, test } from "@playwright/test";
import { createWorkspace, isMobile, signUp, uniqueEmail } from "./helpers.ts";

/**
 * Task 2.8 (spec §5.3 "Forge UI (form + live test chat + templates)"): making a bot without
 * writing anything. The acceptance is the spec's own: create Grok Newsroom, and @grok answers in a
 * channel.
 */

function providerUrl(): string {
  const path = process.env.E2E_MANIFEST ?? join(tmpdir(), "perch-e2e-manifest.json");
  const world = JSON.parse(readFileSync(path, "utf8")) as { provider: { url: string } };
  return world.provider.url;
}

test("a template becomes a bot, is tried in the Forge, and answers in a channel", async ({
  page,
}, info) => {
  test.setTimeout(120_000);
  const mobile = isMobile(info.project.name);
  await signUp(page, "Robin", uniqueEmail("robin"));
  const slug = await createWorkspace(page, "Forge Nest");

  // A channel for it to work in, and a brain for it to run on.
  const form = page.getByRole("form", { name: "Start a channel" });
  await form.getByLabel("Name", { exact: true }).fill("general");
  await form.getByRole("button", { name: "Create channel" }).click();
  await expect(page.getByRole("region", { name: "#general" })).toBeVisible({ timeout: 30_000 });
  await page.evaluate(async (endpoint) => {
    const post = async (path: string, body: unknown) =>
      (
        await fetch(path, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        })
      ).json() as Promise<Record<string, unknown>>;
    const mine = (await (await fetch("/api/workspaces")).json()) as {
      workspaces: { id: string }[];
    };
    const ws = mine.workspaces[0]?.id ?? "";
    const credential = await post(`/api/workspaces/${ws}/credentials`, {
      provider: "custom",
      kind: "endpoint",
      scope: "workspace",
      label: "Stand-in",
      base_url: `${endpoint}/v1`,
    });
    await post(`/api/workspaces/${ws}/model-profiles`, {
      name: "Stand-in brain",
      provider: "custom",
      model_id: "gpt-4o-mini",
      credential_id: credential.id,
      default_for: "chat",
    });
  }, providerUrl());

  // The Forge: pick the template, and the form is filled in.
  await page.goto(`/${slug}/settings`);
  const forge = page.getByRole("region", { name: "Bots" });
  await expect(forge).toBeVisible({ timeout: 30_000 });
  await forge.getByTestId("bot-template").filter({ hasText: "Grok Newsroom" }).click();
  const newBot = page.getByRole("form", { name: "New bot" });
  await expect(newBot.getByLabel("Name", { exact: true })).toHaveValue("Grok Newsroom");
  await expect(newBot.getByLabel("Handle")).toHaveValue("grok");
  await expect(newBot.getByLabel("What it is")).toContainText("newsroom");

  // It runs on the workspace's brain and everybody may talk to it.
  await newBot.getByLabel("Brain").selectOption("Stand-in brain");
  await newBot.getByLabel("Everyone can talk to it").check();
  await newBot.getByRole("button", { name: "Create bot" }).click();

  const card = page.getByTestId("bot").filter({ hasText: "Grok Newsroom" });
  await expect(card).toBeVisible({ timeout: 30_000 });

  if (!mobile) {
    const scan = await new AxeBuilder({ page }).include("main").analyze();
    expect(scan.violations).toEqual([]);
  }

  // Put it in the channel, then try it without saying anything there.
  await card.getByLabel("#general").click();
  await expect(card.getByLabel("#general")).toBeChecked({ timeout: 30_000 });
  await card.getByLabel("Try it").fill("are you there?");
  await card.getByRole("button", { name: "Ask", exact: true }).click();
  await expect(card.getByTestId("bot-test-reply")).toContainText("Reading you", {
    timeout: 60_000,
  });

  // And in the channel, where everybody can see it: @grok answers in #general.
  await page.goto(`/${slug}/home`);
  const row = page.getByTestId("channel-row").filter({ hasText: "general" });
  await expect(row).toBeVisible({ timeout: 30_000 });
  await row.getByRole("link", { name: "Open general" }).click();
  await expect(page.getByRole("region", { name: "#general" })).toBeVisible({ timeout: 30_000 });
  const composer = page.getByRole("textbox", { name: "Say something in #general" });
  await composer.fill("@grok what is the news?");
  await composer.press("Enter");
  const flow = page.getByRole("log", { name: "Messages in #general" });
  const asked = flow.getByTestId("message").filter({ hasText: "what is the news?" });
  await expect(asked.getByTestId("reply-count")).toBeVisible({ timeout: 60_000 });
  await asked.getByTestId("reply-count").click();
  const thread = page.getByRole("region", { name: "Thread" });
  const answer = thread.getByTestId("message").filter({ hasText: "Reading you" });
  await expect(answer).toBeVisible({ timeout: 60_000 });
  await expect(answer.getByText("Grok Newsroom")).toBeVisible();
});

test("a bot is found in Bots mode, and changed and deleted on its card", async ({ page }, info) => {
  await signUp(page, "Ada Bots", uniqueEmail("bots"));
  const slug = await createWorkspace(page, "Bots Nest");
  await page.evaluate(async () => {
    const mine = (await (await fetch("/api/workspaces")).json()) as {
      workspaces: { id: string }[];
    };
    for (const handle of ["alpha", "desk"]) {
      await fetch(`/api/workspaces/${mine.workspaces[0]?.id}/bots`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          handle,
          name: handle === "desk" ? "News Desc" : "Alpha",
          budget: { dailyUsd: 5 },
          spec: { persona: "You ansewr.", tools: ["chat_read"], triggers: [{ on: "mention" }] },
        }),
      });
    }
  });

  await page.goto(`/${slug}/bots`);
  await expect(page.getByRole("list", { name: "Bots" }).getByRole("listitem")).toHaveCount(2);
  await expect(page.getByText("No bots yet")).toHaveCount(0);
  if (!isMobile(info.project.name)) {
    // The sidebar has the same bots, and says where the rest of the mode is.
    const sidebar = page.getByRole("complementary", { name: "Bots" });
    await expect(sidebar.getByRole("link", { name: "@desk" })).toBeVisible();
    await expect(sidebar.getByRole("link", { name: "In the Hub" })).toHaveCount(2);
    await sidebar.getByRole("link", { name: "In the settings" }).click();
    await expect(page.getByRole("heading", { name: "Connections" })).toBeInViewport({
      timeout: 30_000,
    });
    await page.goto(`/${slug}/bots`);
  }
  await page.getByRole("link", { name: "Settings of News Desc" }).click();
  const card = page.getByTestId("bot").filter({ hasText: "@desk" });
  await expect(card).toBeInViewport({ timeout: 30_000 });
  await expect(card).toContainText("at most $5.00 a day");

  // A budget nobody can read changes nothing, and says so; one with a comma is that amount.
  await card.getByRole("button", { name: "Edit News Desc" }).click();
  const form = card.getByRole("form", { name: "Edit News Desc" });
  await expect(form.getByLabel("Name", { exact: true })).toBeFocused();
  await form.getByLabel("Name", { exact: true }).fill("News Desk");
  await form.getByLabel("What it is").fill("You answer.");
  await form.getByLabel("Daily budget").fill("five");
  await form.getByRole("button", { name: "Save" }).click();
  await expect(form.getByRole("alert")).toContainText("Write an amount above zero");
  await form.getByLabel("Daily budget").fill("2,5");
  await form.getByRole("button", { name: "Save" }).click();
  await expect(card).toContainText("News Desk");
  await expect(card).toContainText("at most $2.50 a day");
  await expect(form).toHaveCount(0);
  await card.getByRole("button", { name: "Edit News Desk" }).click();
  const again = card.getByRole("form", { name: "Edit News Desk" });
  await expect(again.getByLabel("What it is")).toHaveValue("You answer.");
  await card.getByRole("button", { name: "Cancel" }).click();
  await expect(card.getByRole("button", { name: "Edit News Desk" })).toBeFocused();

  // Deleting asks first.
  await card.getByRole("button", { name: "Delete News Desk" }).click();
  const dialog = page.getByRole("dialog", { name: "Delete News Desk?" });
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await expect(card).toBeVisible();
  await card.getByRole("button", { name: "Delete News Desk" }).click();
  await dialog.getByRole("button", { name: "Delete the bot" }).click();
  await expect(card).toHaveCount(0);
  await expect(page.getByTestId("bot").filter({ hasText: "@alpha" })).toBeVisible();
  await page.goto(`/${slug}/bots`);
  await expect(page.getByRole("list", { name: "Bots" }).getByRole("listitem")).toHaveCount(1);
});

import { type ChildProcess, spawn } from "node:child_process";
import {
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { devices, expect, type Locator, type Page, test } from "@playwright/test";
import { actionsOf, PASSWORD, signIn, signOut } from "./helpers.ts";

/**
 * One person's whole session on a Perch of their own, with a stop and a start in the middle.
 *
 * Every other spec shares the server `scripts/e2e-server.ts` keeps up for the run, so none of them
 * can say what is left after `perch dev` is stopped and started again. This one starts its own, the
 * way a laptop user does — `perch dev` on a data directory, demo workspace and all — and drives it
 * through the UI: the wizard, a channel and what is said in it, a bot with a brain, an agent that
 * asks before it writes. Then Ctrl-C, the same command again, and everything has to still be there.
 *
 * Nothing leaves this machine: the brain is a model server this file runs, and the agent is the
 * stand-in the other specs use. The pictures land in `test-results/live-session`, which CI uploads.
 */

const root = resolve(__dirname, "..");
const port = process.env.E2E_LIVE_PORT ?? "3995";
const baseURL = `http://127.0.0.1:${port}`;
const shots = join(root, "test-results", "live-session");

const ROBIN = { name: "Robin", email: "robin@example.com", password: PASSWORD };
const PLAN = "Friday\n- publish the changelog\n- record the demo\n";

test.use({ baseURL });

/** A model server on this machine: the OpenAI-compatible shape, repeating what it was asked. */
async function startModel(): Promise<{ url: string; server: Server }> {
  const server = createServer(async (request, response) => {
    if (request.url?.endsWith("/models")) {
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({ object: "list", data: [{ id: "stand-in", object: "model" }] }));
      return;
    }
    if (!request.url?.endsWith("/chat/completions")) {
      response.statusCode = 404;
      response.end();
      return;
    }
    let raw = "";
    for await (const chunk of request) raw += String(chunk);
    const body = JSON.parse(raw) as {
      messages?: { role: string; content?: unknown }[];
      stream_options?: { include_usage?: boolean };
    };
    const last = [...(body.messages ?? [])].reverse().find((one) => one.role === "user");
    // The runtime hands over "Robin: @wren what is left?"; the answer repeats only the question.
    const asked = String(last?.content ?? "")
      .replace(/^[^:]*:\s*/, "")
      .replace(/<?@[a-z0-9._-]+>?\s*/gi, "");
    const head = { id: "1", object: "chat.completion.chunk", created: 1, model: "stand-in" };
    response.setHeader("content-type", "text/event-stream");
    const send = (part: Record<string, unknown>) =>
      response.write(`data: ${JSON.stringify({ ...head, ...part })}\n\n`);
    for (const piece of `I heard: ${asked}`.match(/[\s\S]{1,12}/g) ?? []) {
      send({ choices: [{ index: 0, delta: { content: piece }, finish_reason: null }] });
    }
    send({
      choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
      // As the real ones: a stream says what it used only when it was asked to.
      ...(body.stream_options?.include_usage
        ? { usage: { prompt_tokens: 40, completion_tokens: 12, total_tokens: 52 } }
        : {}),
    });
    response.end("data: [DONE]\n\n");
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, server };
}

/** `perch dev` as somebody types it, and the Ctrl-C that ends it. */
class LivePerch {
  private child: ChildProcess | null = null;
  readonly dataDir: string;
  readonly logPath: string;

  constructor(home: string) {
    this.dataDir = join(home, "perch");
    this.logPath = join(home, "perch.log");
  }

  async start(): Promise<void> {
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      // Sessions run on the stand-in agent, as in scripts/e2e-server.ts.
      PERCH_ACP_AGENTS: JSON.stringify({
        fake: {
          name: "Fake Agent",
          command: "bun",
          args: [join(root, "apps/runner/test/fixtures/acp-agent.ts")],
        },
      }),
      PERCH_ACP_AGENT: "fake",
    };
    // The brain is the one the test adds; whatever keys this machine has stay out of it.
    for (const name of Object.keys(env)) {
      if (/_API_KEY$|^OLLAMA_HOST$|^OPENAI_BASE_URL$/.test(name)) delete env[name];
    }
    const log = openSync(this.logPath, "a");
    const child = spawn(
      "bun",
      ["apps/cli/src/index.ts", "dev", "--port", port, "--data-dir", this.dataDir],
      { cwd: root, env, stdio: ["ignore", log, log] },
    );
    closeSync(log);
    this.child = child;
    await expect
      .poll(
        async () => {
          if (child.exitCode !== null) return `exited ${child.exitCode}`;
          return await fetch(`${baseURL}/api/health`).then(
            (res) => (res.ok ? "up" : `health ${res.status}`),
            () => "starting",
          );
        },
        { timeout: 60_000, message: "perch dev answers /api/health" },
      )
      .toBe("up");
  }

  /** Ctrl-C, and the exit code it ends with; with a browser still connected it may not hang. */
  async stop(): Promise<number | null> {
    const child = this.child;
    if (!child || child.exitCode !== null) return child?.exitCode ?? null;
    child.kill("SIGINT");
    await expect
      .poll(() => child.exitCode ?? child.signalCode, {
        timeout: 30_000,
        message: "perch dev ends after Ctrl-C",
      })
      .not.toBeNull();
    return child.exitCode;
  }

  /** Whatever happened to the test, nothing it started outlives it. */
  kill(): void {
    if (this.child && this.child.exitCode === null) this.child.kill("SIGKILL");
  }

  tail(): string {
    return existsSync(this.logPath) ? readFileSync(this.logPath, "utf8").slice(-20_000) : "";
  }
}

/**
 * A picture of what is on screen, at the size of the screen. `of` is what the picture is meant to
 * show: it has to be inside the window and not scrolled or squeezed out of its pane, since a test
 * finds an element that nobody could see. Soft, so one run says it of every picture.
 */
async function shot(page: Page, name: string, ...of: Locator[]): Promise<void> {
  // The pointer leaves the message it was on, so no hover toolbar covers what the picture is of.
  await page.mouse.move(0, 0);
  await page.screenshot({
    path: join(shots, `${name}.png`),
    scale: "css",
    animations: "disabled",
  });
  for (const [index, one] of of.entries()) {
    await expect.soft(one, `${name}: what it shows (${index + 1})`).toBeInViewport({ ratio: 0.9 });
  }
}

const flowOf = (page: Page) => page.getByRole("log", { name: "Messages in #launch" });
const said = (within: Locator, text: string) =>
  within.getByTestId("message").filter({ hasText: text });

async function say(page: Page, text: string): Promise<Locator> {
  const composer = page.getByRole("textbox", { name: "Say something in #launch" });
  await composer.fill(text);
  await composer.press("Enter");
  const message = said(flowOf(page), text);
  await expect(message).toBeVisible({ timeout: 30_000 });
  return message;
}

/** Opens the thread under a question and waits for what the bot said in it. */
async function answered(page: Page, question: string): Promise<Locator> {
  const asked = said(flowOf(page), question);
  await asked.getByTestId("reply-count").click({ timeout: 60_000 });
  const thread = page.getByRole("region", { name: "Thread" });
  const answer = said(thread, `I heard: ${question}`);
  await expect(answer).toBeVisible({ timeout: 60_000 });
  await expect(answer.getByText("BOT")).toBeVisible();
  await expect(answer.getByText("Wren", { exact: true })).toBeVisible();
  return answer;
}

const closeThread = (page: Page) => page.getByRole("button", { name: "Close thread" }).click();

/** Everything said in the channel before the restart, as somebody opening it finds it. */
async function expectTheChannel(page: Page): Promise<void> {
  await expect(page.getByRole("region", { name: "#launch" })).toBeVisible({ timeout: 30_000 });
  const flow = flowOf(page);

  // The edit is what the message says now, and what it said before is a click away.
  const edited = said(flow, "Launch day is Friday");
  await expect(edited).toBeVisible({ timeout: 30_000 });
  await expect(flow).not.toContainText("Launch day is Thursday");
  await edited.getByRole("button", { name: "(edited)" }).click();
  const history = page.getByRole("list", { name: "Edit history" });
  await expect(history.getByTestId("edit")).toContainText(["Launch day is Thursday"]);
  await page.getByRole("button", { name: "Close history" }).click();

  await expect(edited.getByTestId("reaction")).toHaveCount(1);
  await expect(edited.getByTestId("reaction")).toHaveAttribute("aria-pressed", "true");

  await edited.getByTestId("reply-count").click();
  const thread = page.getByRole("region", { name: "Thread" });
  await expect(said(thread, "Then I will book the demo for Thursday.")).toBeVisible({
    timeout: 30_000,
  });
  await closeThread(page);

  const file = flow.getByTestId("file").filter({ hasText: "launch-plan.txt" });
  await expect(file).toBeVisible();
  const href = (await file.getAttribute("href")) ?? "";
  const downloaded = await page.request.get(new URL(href, baseURL).href);
  expect(downloaded.status()).toBe(200);
  expect(await downloaded.text()).toBe(PLAN);
}

let home = "";
let perch: LivePerch | null = null;
let model: Awaited<ReturnType<typeof startModel>> | null = null;

test.beforeEach(async () => {
  home = mkdtempSync(join(tmpdir(), "perch-live-"));
  mkdirSync(shots, { recursive: true });
  model = await startModel();
  perch = new LivePerch(home);
});

test.afterEach(async ({ page: _page }, info) => {
  if (perch && info.status !== info.expectedStatus) {
    await info.attach("perch-dev.log", { body: perch.tail(), contentType: "text/plain" });
  }
  perch?.kill();
  model?.server.close();
  model?.server.closeAllConnections();
  rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

test("a first day on Perch, a restart, and all of it still there", async ({ page, browser }) => {
  test.setTimeout(420_000);
  const live = perch;
  const brain = model;
  if (!live || !brain) throw new Error("beforeEach started nothing");

  // Nothing in the app may throw at any point, in either tab or on the phone, restart included;
  // and no request may be answered with a server error while the server is meant to be up.
  const broken: string[] = [];
  let up = true;
  const watch = (one: Page, where: string) => {
    one.on("pageerror", (error) => broken.push(`${where}: ${error.stack ?? error.message}`));
    one.on("response", (res) => {
      if (up && res.status() >= 500) broken.push(`${where}: ${res.status()} ${res.url()}`);
    });
  };
  watch(page, "first tab");

  let slug = "";
  let channelUrl = "";

  await test.step("the setup wizard, then sign out and in again", async () => {
    await live.start();
    await page.goto("/");
    await expect(page).toHaveURL(/\/setup$/);
    await expect(page.getByRole("heading", { name: "Set up Perch" })).toBeVisible();
    await page.getByLabel("Name", { exact: true }).fill(ROBIN.name);
    await page.getByLabel("Email").fill(ROBIN.email);
    await page.getByLabel("Password").fill(ROBIN.password);
    await page.getByLabel("Workspace name").fill("Birdhouse");
    await expect(page.getByLabel(/Public URL/)).toHaveValue(baseURL);
    await shot(
      page,
      "01-setup-wizard",
      page.getByRole("heading", { name: "Set up Perch" }),
      page.getByLabel("Workspace name"),
    );
    await page.getByRole("button", { name: "Finish setup" }).click();
    await expect(page).toHaveURL(/\/birdhouse\/home$/);
    await expect(page.getByTestId("signed-in-as")).toHaveText("Signed in as Robin");
    slug = "birdhouse";

    await signOut(page, false);
    await signIn(page, ROBIN);
    await expect(page.getByTestId("signed-in-as")).toHaveText("Signed in as Robin");
  });

  await test.step("a project", async () => {
    await page.goto(`/${slug}/code`);
    await page.getByLabel("Project name").fill("Birdfeeder");
    await page.getByRole("button", { name: "Create project" }).click();
    const row = page.getByTestId("project-row").filter({ hasText: "Birdfeeder" });
    await expect(row.getByTestId("project-status")).toHaveText("Ready", { timeout: 60_000 });
  });

  await test.step("a channel: messages, a thread, a reaction, an edit, a file", async () => {
    await page.goto(`/${slug}/home`);
    const form = page.getByRole("form", { name: "Start a channel" });
    await form.getByLabel("Name", { exact: true }).fill("launch");
    await form.getByLabel("Topic").fill("getting Birdfeeder out of the door");
    await form.getByRole("button", { name: "Create channel" }).click();
    await expect(page.getByRole("region", { name: "#launch" })).toBeVisible({ timeout: 30_000 });
    channelUrl = page.url();

    await say(page, "Morning! This is where the launch happens.");
    const day = await say(page, "Launch day is Thursday");

    await (await actionsOf(day)).getByRole("button", { name: "Reply" }).click();
    const reply = page.getByRole("textbox", { name: "Reply in this thread" });
    await reply.fill("Then I will book the demo for Thursday.");
    await reply.press("Enter");
    const thread = page.getByRole("region", { name: "Thread" });
    await expect(said(thread, "Then I will book the demo for Thursday.")).toBeVisible({
      timeout: 30_000,
    });
    await expect(day.getByTestId("reply-count")).toBeVisible({ timeout: 30_000 });
    await closeThread(page);

    await (await actionsOf(day)).getByRole("button", { name: "React", exact: true }).click();
    await page
      .getByRole("toolbar", { name: "React with" })
      .getByRole("button", { name: "React with \u{1F680}" })
      .click();
    await expect(day.getByTestId("reaction")).toHaveAttribute("aria-pressed", "true", {
      timeout: 30_000,
    });

    await (await actionsOf(day)).getByRole("button", { name: "Edit", exact: true }).click();
    const edit = page.getByRole("form", { name: "Edit message" });
    await edit.getByLabel("Edit message").fill("Launch day is Friday");
    await edit.getByRole("button", { name: "Save" }).click();
    const edited = said(flowOf(page), "Launch day is Friday");
    await expect(edited.getByRole("button", { name: "(edited)" })).toBeVisible({ timeout: 30_000 });

    await page.getByTestId("attach").setInputFiles({
      name: "launch-plan.txt",
      mimeType: "text/plain",
      buffer: Buffer.from(PLAN),
    });
    await expect(page.getByTestId("attached")).toContainText(/launch-plan\.txt.* B/);
    await page.getByRole("button", { name: "Send" }).click();
    await expectTheChannel(page);
    await shot(
      page,
      "02-channel",
      said(flowOf(page), "Launch day is Friday"),
      flowOf(page).getByTestId("file"),
    );
  });

  await test.step("a bot with a brain on this machine answers in the channel", async () => {
    await page.goto(`/${slug}/settings`);
    const brains = page.getByRole("region", { name: "Brains" });
    const credential = brains.getByRole("form", { name: "Add credential" });
    await credential.getByLabel("Provider").selectOption("custom");
    await credential.getByLabel("Label").fill("Model on this machine");
    await credential.getByLabel("Base URL").fill(`${brain.url}/v1`);
    await credential.getByLabel("Who can use it").selectOption("workspace");
    await credential.getByRole("button", { name: "Save credential" }).click();
    const saved = brains.getByRole("listitem").filter({ hasText: "Model on this machine" });
    await expect(saved).toBeVisible({ timeout: 30_000 });
    await saved.getByRole("button", { name: "Test Model on this machine" }).click();
    await expect(saved.getByRole("status")).toHaveText("1 models", { timeout: 30_000 });

    const add = brains.getByRole("form", { name: "Add brain" });
    await add.getByLabel("Name", { exact: true }).fill("Local");
    await add.getByLabel("Credential").selectOption({ label: "Model on this machine" });
    await add.getByLabel("Model", { exact: true }).fill("stand-in");
    await add.getByLabel("Default for").selectOption({ label: "Chat" });
    await add.getByRole("button", { name: "Add brain" }).click();
    await expect(brains.getByText("Default for Chat")).toBeVisible({ timeout: 30_000 });

    const bot = page.getByRole("form", { name: "New bot" });
    await bot.getByLabel("Name", { exact: true }).fill("Wren");
    await bot.getByLabel("Handle").fill("wren");
    await bot.getByLabel("What it is").fill("You keep the launch on track.");
    await bot.getByLabel("Brain").selectOption("Local");
    await bot.getByLabel("Everyone can talk to it").check();
    await bot.getByRole("button", { name: "Create bot" }).click();
    const card = page.getByTestId("bot").filter({ hasText: "@wren" });
    await expect(card).toBeVisible({ timeout: 30_000 });
    await card.getByLabel("#launch").click();
    await expect(card.getByLabel("#launch")).toBeChecked({ timeout: 30_000 });
    await card.scrollIntoViewIfNeeded();
    await shot(page, "03-bot-in-settings", card.getByText("@wren"), card.getByLabel("#launch"));

    await page.goto(channelUrl);
    await say(page, "@wren what is left before launch?");
    const answer = await answered(page, "what is left before launch?");
    await shot(page, "04-bot-answers", answer);
    await closeThread(page);
  });

  const pane = page.getByTestId("session-pane");
  await test.step("an agent asks, is allowed, and its change is there to read", async () => {
    await page.goto(`/${slug}/code`);
    await page.getByRole("link", { name: "Open Birdfeeder" }).click();
    await expect(page.getByRole("heading", { level: 1, name: "Birdfeeder" })).toBeVisible();
    await page.getByRole("button", { name: "New session" }).click();
    const form = page.getByRole("form", { name: "Start a session" });
    await form.getByLabel("Engine").selectOption("acp");
    await form.getByRole("button", { name: "Start" }).click();
    const status = pane.getByTestId("session-status");
    await expect(status).toHaveText("Idle", { timeout: 30_000 });
    await pane.getByRole("button", { name: "Rename" }).click();
    await pane.getByLabel("Session title").fill("Launch notes");
    await pane.getByRole("button", { name: "Save" }).click();
    await expect(pane.getByTestId("session-title")).toHaveText("Launch notes");

    const composer = pane
      .getByRole("form", { name: "Message the agent" })
      .getByRole("textbox", { name: "Ask the agent…" });
    await composer.fill("edit the notes for launch day");
    await composer.press("Enter");
    const permission = page.getByRole("region", { name: "Permission for Edit notes.txt" });
    await expect(permission).toBeVisible({ timeout: 60_000 });
    await expect(status).toHaveText("Needs you");
    const allow = permission.getByRole("button", { name: "Allow once" });
    await shot(page, "05-agent-asks", allow);
    await allow.click();
    await expect(permission).toContainText("Allowed once");
    await expect(status).toHaveText("Idle", { timeout: 60_000 });
    await expect(
      pane.getByRole("log", { name: "Transcript" }).getByTestId("transcript-text").last(),
    ).toContainText("applied the edit");

    await pane.getByRole("tab", { name: "Changes" }).click();
    const changes = pane.getByRole("region", { name: "Changes" });
    await expect(changes.getByRole("heading", { level: 3 })).toHaveText(["notes.txt"], {
      timeout: 60_000,
    });
    await expect(changes).toContainText("written by the agent");
    await shot(page, "06-agent-diff", changes.getByText("written by the agent").first());
  });

  await test.step("Ctrl-C, and the same command again", async () => {
    // The first tab stays open on the channel through all of it, the way a tab does.
    await page.goto(channelUrl);
    await expect(said(flowOf(page), "Launch day is Friday")).toBeVisible({ timeout: 30_000 });
    up = false;
    expect(await live.stop()).toBe(0);
    // Stopped means stopped: nothing answers, and the data directory is nobody's.
    await expect(fetch(`${baseURL}/api/health`)).rejects.toThrow();
    expect(existsSync(join(live.dataDir, "perch.lock"))).toBe(false);
    await live.start();
    up = true;
  });

  const second = await page.context().newPage();
  watch(second, "second tab");

  await test.step("after the restart: still signed in, and the channel is as it was", async () => {
    await second.goto("/");
    await expect(second).toHaveURL(/\/birdhouse\/home$/);
    await expect(second.getByTestId("signed-in-as")).toHaveText("Signed in as Robin");
    await second.getByRole("link", { name: "Open launch" }).click();
    await expectTheChannel(second);
    await expect(second.getByLabel("Topic")).toHaveValue("getting Birdfeeder out of the door");
    const answer = await answered(second, "what is left before launch?");
    await shot(second, "07-channel-after-restart", answer);
    await closeThread(second);
  });

  await test.step("after the restart: the bot, the session and its change", async () => {
    await second.goto(`/${slug}/settings`);
    const card = second.getByTestId("bot").filter({ hasText: "@wren" });
    await expect(card.getByLabel("#launch")).toBeChecked({ timeout: 30_000 });

    await second.goto(`/${slug}/code`);
    await second.getByRole("link", { name: "Open Birdfeeder" }).click();
    await second.getByRole("button", { name: "Launch notes" }).click();
    const again = second.getByTestId("session-pane");
    await expect(again.getByTestId("session-title")).toHaveText("Launch notes", {
      timeout: 30_000,
    });
    await expect(again.getByTestId("session-status")).toHaveText("Idle");
    const log = again.getByRole("log", { name: "Transcript" });
    await expect(log.getByTestId("transcript-turn").first()).toContainText(
      "edit the notes for launch day",
    );
    await expect(log.getByTestId("transcript-text").last()).toContainText("applied the edit");
    // Answered before the restart is answered after it: nothing offers Allow a second time.
    await expect(
      second
        .getByRole("region", { name: "Permission for Edit notes.txt" })
        .getByRole("button", { name: "Allow once" }),
    ).toHaveCount(0);
    await again.getByRole("tab", { name: "Changes" }).click();
    const changes = again.getByRole("region", { name: "Changes" });
    await expect(changes.getByRole("heading", { level: 3 })).toHaveText(["notes.txt"], {
      timeout: 60_000,
    });
    await expect(changes).toContainText("written by the agent");
    await shot(
      second,
      "08-session-after-restart",
      changes.getByText("written by the agent").first(),
    );
  });

  await test.step("after the restart: a new message, and the bot answers it", async () => {
    // From the tab that was open the whole time and was never reloaded.
    await say(page, "@wren are we still on for Friday?");
    const answer = await answered(page, "are we still on for Friday?");
    await shot(page, "09-bot-after-restart", answer);
  });

  await test.step("the channel on a phone, signed in there", async () => {
    const context = await browser.newContext({
      ...devices["Pixel 7"],
      viewport: { width: 390, height: 844 },
      baseURL,
    });
    const phone = await context.newPage();
    watch(phone, "phone");
    await signIn(phone, ROBIN);
    // A phone lands on Inbox when something is waiting there; the channel is on Home.
    await phone.goto(`/${slug}/home`);
    await phone.getByRole("link", { name: "Open launch" }).click();
    await expectTheChannel(phone);
    const newest = said(flowOf(phone), "are we still on for Friday?");
    await expect(newest).toBeVisible();
    // Nothing sticks out sideways.
    expect(await phone.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
      390,
    );
    await shot(
      phone,
      "10-phone-channel",
      newest,
      phone.getByRole("textbox", { name: "Say something in #launch" }),
    );
    const answer = await answered(phone, "are we still on for Friday?");
    await shot(phone, "11-phone-thread", answer);
    await context.close();
  });

  expect(broken).toEqual([]);
  up = false;
  expect(await live.stop()).toBe(0);
});

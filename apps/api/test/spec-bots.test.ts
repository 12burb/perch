import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { schema } from "@perch/db";
import type { RunnerLink } from "@perch/events";
import { createInProcessRunner } from "@perch/runner";
import { eq } from "drizzle-orm";
import type { Booted } from "../src/boot.ts";
import { type RunningServer, serve } from "../src/server.ts";
import { bootTestApp } from "../src/testing.ts";
import { usageIfAsked } from "./fixtures/usage.ts";

/**
 * Task 3.1 (spec §5.3 "spec bots bots/<handle>/bot.yaml + SYSTEM.md + skills/ in the Agent Skills
 * format, hot-reload on push").
 *
 * The acceptance is the second test: a bot defined in a repository answers in a channel, and
 * editing its SYSTEM.md changes the next answer without anything restarting. The stand-in model
 * answers with the first line of the system prompt it was handed, so what the bot says *is* what
 * the repository says it is.
 */

let booted: Booted;
let running: RunningServer;
let model: ReturnType<typeof Bun.serve> | null = null;
let base = "";
let projectsDir = "";
let ws = "";
let cookie = "";
let channel = "";
let project = "";
/** What the next runner calls fail on, by method and path: a runner that drops in the middle. */
let dropped: ((method: string, path: string) => boolean) | null = null;

const PERSONA = "You are Scribe. You take notes.";

const BOT_YAML = `handle: scribe
name: Scribe
persona: ./SYSTEM.md
brain:
  model: Nest brain
triggers:
  - mention
budget:
  daily_usd: 5
`;

beforeAll(async () => {
  // An OpenAI-compatible endpoint that says back the first line of what it was told to be: the
  // shortest honest way to prove the persona reached the model.
  model = Bun.serve({
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      if (url.pathname.endsWith("/models")) return Response.json({ data: [{ id: "stub-1" }] });
      if (!url.pathname.endsWith("/chat/completions")) return new Response("no", { status: 404 });
      const body = (await request.json()) as { messages: { role: string; content: unknown }[] };
      // The whole system prompt, flattened: Perch writes a preamble before the persona, and what
      // this test is about is that the persona got there at all.
      const system = body.messages.find((one) => one.role === "system");
      const said = String(system?.content ?? "")
        .replace(/\s+/g, " ")
        .slice(0, 400);
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          const send = (payload: unknown) =>
            controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(payload)}\n\n`));
          send({
            id: "1",
            object: "chat.completion.chunk",
            created: 1,
            model: "stub-1",
            choices: [{ index: 0, delta: { content: `Reading: ${said}` }, finish_reason: null }],
          });
          send({
            id: "1",
            object: "chat.completion.chunk",
            created: 1,
            model: "stub-1",
            choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
            ...usageIfAsked(body, 20, 8),
          });
          controller.enqueue(new TextEncoder().encode("data: [DONE]\n\n"));
          controller.close();
        },
      });
      return new Response(stream, {
        headers: { "content-type": "text/event-stream", "cache-control": "no-cache" },
      });
    },
  });
  booted = await bootTestApp({});
  projectsDir = mkdtempSync(join(tmpdir(), "perch-spec-bots-"));
  const runner: RunnerLink = createInProcessRunner({ projectsDir, portsIntervalMs: 0 });
  const call = runner.call.bind(runner);
  runner.call = (method, params, options) =>
    dropped?.(method, (params as { path?: string }).path ?? "")
      ? Promise.reject(new Error("the runner went away"))
      : call(method, params, options);
  booted.runners.attach(runner);
  running = serve(booted, { port: 0, hostname: "127.0.0.1" });
  base = running.url;
}, 60_000);

afterAll(async () => {
  await running.stop();
  model?.stop(true);
  rmSync(projectsDir, { recursive: true, force: true });
});

function cookiesFrom(res: Response): string {
  return res.headers
    .getSetCookie()
    .map((one) => one.split(";")[0] ?? "")
    .filter(Boolean)
    .join("; ");
}

async function call(path: string, init: { method?: string; json?: unknown } = {}) {
  const res = await fetch(`${base}${path}`, {
    method: init.method ?? "GET",
    headers: { cookie, "content-type": "application/json", origin: base },
    body: init.json === undefined ? undefined : JSON.stringify(init.json),
  });
  const text = await res.text();
  return { status: res.status, text, body: (text ? JSON.parse(text) : null) as unknown };
}

type Id = { id: string };
type Sync = {
  added: string[];
  updated: string[];
  removed: string[];
  failed: { handle: string; error: string }[];
};
type BotRow = {
  id: string;
  handle: string;
  name: string;
  level: string;
  status: string;
  source_error: string | null;
  channels: string[];
  spec: { persona?: string; brain?: object; skills?: { name: string }[] };
};
type MessageRow = { id: string; author_type: string; blocks: { type: string; text?: string }[] };

const write = (path: string, content: string) =>
  call(`/api/workspaces/${ws}/projects/${project}/fs/write`, {
    method: "PUT",
    json: { path, content },
  });

const reload = async (): Promise<Sync> =>
  (
    (await call(`/api/workspaces/${ws}/projects/${project}/bots/reload`, {
      method: "POST",
    })) as { body: Sync }
  ).body;

const botsNow = async (): Promise<BotRow[]> =>
  ((await call(`/api/workspaces/${ws}/bots`)) as { body: { bots: BotRow[] } }).body.bots;

/** Says something in the channel and waits for a bot answer whose text carries `looks`. */
async function askBot(text: string, looks: string): Promise<string> {
  const said = (await call(`/api/workspaces/${ws}/channels/${channel}/messages`, {
    method: "POST",
    json: { text },
  })) as { status: number; body: Id };
  expect(said.status).toBe(201);
  const deadline = Date.now() + 30_000;
  for (;;) {
    const res = (await call(`/api/workspaces/${ws}/messages/${said.body.id}/thread`)) as {
      body: { messages: MessageRow[] };
    };
    const answer = res.body.messages.find(
      (one) => one.author_type === "bot" && (one.blocks[0]?.text ?? "").includes(looks),
    );
    if (answer) return answer.blocks[0]?.text ?? "";
    if (Date.now() > deadline) {
      throw new Error(`no answer: ${JSON.stringify(res.body.messages.map((m) => m.blocks))}`);
    }
    await Bun.sleep(50);
  }
}

describe("bots that live in a repository (task 3.1)", () => {
  test("a bots/ directory becomes bots, with its persona and its skills", async () => {
    const signed = await fetch(`${base}/api/auth/sign-up/email`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: base },
      body: JSON.stringify({
        name: "Ada",
        email: `ada-specbots-${Date.now()}@perch.test`,
        password: "correct horse battery staple",
      }),
    });
    expect(signed.status).toBe(200);
    cookie = cookiesFrom(signed);
    ws = (
      (await call("/api/workspaces", { method: "POST", json: { name: "Nest" } })) as {
        body: Id;
      }
    ).body.id;

    const made = (await call(`/api/workspaces/${ws}/channels`, {
      method: "POST",
      json: { type: "public", name: "general" },
    })) as { body: Id };
    channel = made.body.id;

    // The brain the file names. `model:` in bot.yaml is the profile's name (ADR-0116).
    const credential = (await call(`/api/workspaces/${ws}/credentials`, {
      method: "POST",
      json: {
        provider: "custom",
        kind: "endpoint",
        scope: "workspace",
        label: "Stand-in",
        base_url: `${model?.url.origin}/v1`,
      },
    })) as { body: Id };
    const profile = await call(`/api/workspaces/${ws}/model-profiles`, {
      method: "POST",
      json: {
        name: "Nest brain",
        provider: "custom",
        model_id: "stub-1",
        credential_id: credential.body.id,
        default_for: "chat",
      },
    });
    expect(profile.status).toBe(201);

    const created = (await call(`/api/workspaces/${ws}/projects`, {
      method: "POST",
      json: { name: "Nest repo" },
    })) as { body: Id };
    project = created.body.id;
    const deadline = Date.now() + 30_000;
    for (;;) {
      const row = (await call(`/api/workspaces/${ws}/projects/${project}`)) as {
        body: { status: string };
      };
      if (row.body.status === "ready") break;
      if (Date.now() > deadline) throw new Error(`project stayed ${row.body.status}`);
      await Bun.sleep(50);
    }

    expect((await write("bots/scribe/bot.yaml", BOT_YAML)).status).toBe(200);
    expect((await write("bots/scribe/SYSTEM.md", `${PERSONA}\n`)).status).toBe(200);
    expect(
      (
        await write(
          "bots/scribe/skills/headlines/SKILL.md",
          "---\nname: Headlines\ndescription: When asked for the news.\n---\nRead the wire first.\n",
        )
      ).status,
    ).toBe(200);
    // A file that is not a bot is not read as one.
    expect((await write("src/index.ts", "export const app = 1;\n")).status).toBe(200);

    const synced = await reload();
    expect(synced).toEqual({ added: ["scribe"], updated: [], removed: [], failed: [] });

    const bots = await botsNow();
    const scribe = bots.find((one) => one.handle === "scribe");
    expect(scribe).toBeDefined();
    expect(scribe?.level).toBe("spec");
    expect(scribe?.name).toBe("Scribe");
    expect(scribe?.spec.persona).toContain("take notes");
    expect(scribe?.spec.skills?.map((one) => one.name)).toEqual(["Headlines"]);

    // Syncing again with nothing changed changes nothing.
    expect(await reload()).toEqual({ added: [], updated: [], removed: [], failed: [] });
  }, 120_000);

  test("it answers in a channel, and editing SYSTEM.md changes the next answer", async () => {
    const bots = await botsNow();
    const scribe = bots.find((one) => one.handle === "scribe");
    const installed = await call(`/api/workspaces/${ws}/bots/${scribe?.id}/install`, {
      method: "POST",
      json: { channel_id: channel },
    });
    expect(installed.status).toBe(200);

    expect(await askBot("@scribe what is the plan?", "Reading:")).toContain("You take notes.");

    // The repository changes; nothing restarts.
    expect(
      (await write("bots/scribe/SYSTEM.md", "You are Scribe. You count birds.\n")).status,
    ).toBe(200);
    expect(await reload()).toMatchObject({ added: [], updated: ["scribe"], removed: [] });

    expect(await askBot("@scribe and now?", "Reading:")).toContain("You count birds.");
  }, 120_000);

  test("a bot.yaml that stops making sense pauses that bot and says why", async () => {
    expect((await write("bots/scribe/bot.yaml", "tools: [rm_rf]\n")).status).toBe(200);
    const synced = await reload();
    expect(synced.added).toEqual([]);
    expect(synced.failed).toHaveLength(1);
    expect(synced.failed[0]?.handle).toBe("scribe");
    expect(synced.failed[0]?.error).toContain("bots/scribe/bot.yaml");

    const scribe = (await botsNow()).find((one) => one.handle === "scribe");
    expect(scribe?.status).toBe("paused");

    // And it comes back when the file does.
    expect((await write("bots/scribe/bot.yaml", BOT_YAML)).status).toBe(200);
    expect(await reload()).toMatchObject({ updated: ["scribe"] });
    expect((await botsNow()).find((one) => one.handle === "scribe")?.status).toBe("active");
  }, 120_000);

  test("a code bot answers a mention, and one that loops is stopped by its ceiling", async () => {
    // A second bot in the same repository, this one with a bot.js beside its bot.yaml.
    expect(
      (
        await write(
          "bots/tally/bot.yaml",
          "handle: tally\nname: Tally\ntools: [chat_post]\ntriggers:\n  - mention\n",
        )
      ).status,
    ).toBe(200);
    expect(
      (
        await write(
          "bots/tally/bot.js",
          `export default bot({
             async onMessage(event, perch) {
               perch.log("counting", event.text.length);
               return "I counted " + event.text.length + " characters.";
             },
           });`,
        )
      ).status,
    ).toBe(200);
    const synced = await reload();
    expect(synced.added).toEqual(["tally"]);

    const tally = (await botsNow()).find((one) => one.handle === "tally");
    expect(tally?.level).toBe("code");
    const installed = await call(`/api/workspaces/${ws}/bots/${tally?.id}/install`, {
      method: "POST",
      json: { channel_id: channel },
    });
    expect(installed.status).toBe(200);

    // It answers without a model: what it says is what its own JavaScript returned.
    const said = "@tally count this";
    const answer = await askBot(said, "I counted");
    expect(answer).toBe(`I counted ${said.length} characters.`);

    // And one that will not stop is stopped, with the reason where it was asked.
    expect(
      (
        await write(
          "bots/tally/bot.js",
          "export default bot({ onMessage: () => { while (true) {} } });",
        )
      ).status,
    ).toBe(200);
    expect(await reload()).toMatchObject({ updated: ["tally"] });
    const stopped = await askBot("@tally count this too", "did not run");
    expect(stopped).toContain("interrupt");
  }, 120_000);

  test("a bot whose directory is gone is switched off, and is itself again when it is back", async () => {
    const before = (await botsNow()).find((one) => one.handle === "scribe");
    expect(before?.channels).toEqual([channel]);
    // Perch has no route that deletes a directory, so this is a person on the machine doing what
    // `git rm -r bots/scribe && git pull` would do to the checkout.
    const dir = join(projectsDir, ws, project, "bots", "scribe");
    renameSync(dir, `${projectsDir}/kept`);
    expect(await reload()).toMatchObject({ added: [], updated: [], removed: ["scribe"] });
    const off = (await botsNow()).find((one) => one.handle === "scribe");
    expect(off).toMatchObject({ id: before?.id, status: "paused", channels: [channel] });
    expect(off?.source_error).toContain("bots/scribe/bot.yaml is not in the repository");
    // Said once: a second sync finds nothing left to do.
    expect(await reload()).toEqual({ added: [], updated: [], removed: [], failed: [] });

    renameSync(`${projectsDir}/kept`, dir);
    expect(await reload()).toMatchObject({ added: [], updated: ["scribe"], removed: [] });
    expect((await botsNow()).find((one) => one.handle === "scribe")).toMatchObject({
      id: before?.id,
      status: "active",
      source_error: null,
      channels: [channel],
    });
  }, 120_000);
});

/** ADR-0212: a sync changes what it has seen, and nothing that somebody here decided. */
describe("what a sync leaves alone", () => {
  const scribe = async (): Promise<BotRow> => {
    const row = (await botsNow()).find((one) => one.handle === "scribe");
    if (!row) throw new Error("@scribe is gone");
    return row;
  };
  const patch = async (json: object) => {
    const { id } = await scribe();
    expect((await call(`/api/workspaces/${ws}/bots/${id}`, { method: "PATCH", json })).status).toBe(
      200,
    );
  };
  const at = (...path: string[]) => join(projectsDir, ws, project, ...path);
  const git = (...args: string[]) => {
    const ran = Bun.spawnSync(
      ["git", "-c", "user.name=Ada", "-c", "user.email=ada@perch.test", ...args],
      { cwd: at() },
    );
    if (ran.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${ran.stderr}`);
  };

  test("a runner that fails in the middle changes nothing, and the report says so", async () => {
    const before = await scribe();
    const path = `/api/workspaces/${ws}/projects/${project}/bots/reload`;
    try {
      // Which directories there are is not known, so nothing is.
      dropped = (method, on) => method === "fs.list" && on === "bots";
      const failed = await call(path, { method: "POST" });
      expect(failed.status).toBe(502);
      expect(await scribe()).toEqual(before);

      // One bot's files are not known: that one is left, and the others sync.
      dropped = (method, on) => method === "fs.read" && on === "bots/scribe/bot.yaml";
      const synced = await reload();
      expect(synced).toMatchObject({ added: [], updated: [], removed: [] });
      expect(synced.failed).toHaveLength(1);
      expect(synced.failed[0]).toMatchObject({ handle: "scribe" });
      expect(synced.failed[0]?.error).toContain("the runner went away");
      expect(await scribe()).toEqual(before);

      // Nor is a persona that could not be read a bot without one.
      dropped = (method, on) => method === "fs.read" && on === "bots/scribe/SYSTEM.md";
      expect((await reload()).failed).toHaveLength(1);
      expect(await scribe()).toEqual(before);
    } finally {
      dropped = null;
    }
    expect(await reload()).toEqual({ added: [], updated: [], removed: [], failed: [] });
  }, 120_000);

  test("a renamed directory is the same bot, also when it could not be read at first", async () => {
    const before = await scribe();
    renameSync(at("bots", "scribe"), at("bots", "writer"));
    try {
      dropped = (method, on) => method === "fs.read" && on === "bots/writer/bot.yaml";
      const blind = await reload();
      expect(blind.removed).toEqual([]);
      expect(blind.failed.map((one) => one.handle).sort()).toEqual(["scribe", "writer"]);
      expect(await scribe()).toEqual(before);
    } finally {
      dropped = null;
    }
    expect(await reload()).toEqual({ added: [], updated: ["scribe"], removed: [], failed: [] });
    expect(await scribe()).toEqual(before);
    renameSync(at("bots", "writer"), at("bots", "scribe"));
    expect(await reload()).toMatchObject({ updated: ["scribe"], failed: [] });
  }, 120_000);

  test("a handle that somebody has is refused, and the directories after it still sync", async () => {
    const me = (await call("/api/me")) as { body: { handle: string } };
    const named = (handle: string) => `handle: ${handle}\nname: Aaron\n`;
    expect((await write("bots/aaron/bot.yaml", named(me.body.handle))).status).toBe(200);
    expect((await write("bots/zoe/bot.yaml", "name: Zoe\n")).status).toBe(200);
    const first = await reload();
    expect(first.added).toEqual(["zoe"]);
    expect(first.failed.map((one) => one.handle)).toEqual([me.body.handle]);
    expect(first.failed[0]?.error).toContain("somebody's handle");

    await write("bots/aaron/bot.yaml", named("aaron"));
    expect((await reload()).added).toEqual(["aaron"]);
    // The same two rules when a bot that exists is given another handle.
    for (const handle of ["scribe", me.body.handle]) {
      await write("bots/aaron/bot.yaml", named(handle));
      await write("bots/zoe/bot.yaml", `name: Zoe the ${handle}\n`);
      const again = await reload();
      expect(again.updated).toEqual(["zoe"]);
      expect(again.failed.map((one) => one.handle)).toEqual([handle]);
    }
    expect((await botsNow()).map((one) => one.handle)).toContain("aaron");
    for (const name of ["aaron", "zoe"]) rmSync(at("bots", name), { recursive: true });
    expect((await reload()).removed.sort()).toEqual(["aaron", "zoe"]);
  }, 120_000);

  test("a bot somebody switched off stays off, whatever happens to its files", async () => {
    for (const status of ["disabled", "paused"]) {
      await patch({ status });
      expect(await reload()).toEqual({ added: [], updated: [], removed: [], failed: [] });
      await write("bots/scribe/SYSTEM.md", `You are Scribe. You were ${status}.\n`);
      expect(await reload()).toMatchObject({ updated: ["scribe"] });
      // Broken and mended: the sync did not switch it off, so it does not switch it on.
      await write("bots/scribe/bot.yaml", "tools: [rm_rf]\n");
      expect((await reload()).failed).toHaveLength(1);
      await write("bots/scribe/bot.yaml", BOT_YAML);
      await reload();
      expect(await scribe()).toMatchObject({ status, source_error: null });
    }
    // A bot the sync paused is the person's as well once they have said so.
    await patch({ status: "active" });
    await write("bots/scribe/bot.yaml", "tools: [rm_rf]\n");
    await reload();
    expect((await scribe()).source_error).toContain("bots/scribe/bot.yaml");
    await patch({ status: "disabled" });
    await write("bots/scribe/bot.yaml", BOT_YAML);
    await reload();
    expect((await scribe()).status).toBe("disabled");
    await patch({ status: "active" });
  }, 120_000);

  test("a brain somebody gave it here is kept, and the file's is back when they take it out", async () => {
    const { spec } = await scribe();
    expect(spec.brain).toEqual({ profile: "Nest brain" });
    await patch({ spec: { ...spec, brain: { profile: "Another brain" } } });
    await write("bots/scribe/SYSTEM.md", "You are Scribe. You were given a brain.\n");
    expect(await reload()).toMatchObject({ updated: ["scribe"] });
    const kept = await scribe();
    expect(kept.spec.brain).toEqual({ profile: "Another brain" });
    expect(kept.spec.persona).toContain("given a brain");

    const { brain: _theirs, ...rest } = kept.spec;
    await patch({ spec: rest });
    await reload();
    expect((await scribe()).spec.brain).toEqual({ profile: "Nest brain" });
  }, 120_000);

  test("only the default branch switches a bot off, and only its push syncs by itself", async () => {
    const before = await scribe();
    const remote = mkdtempSync(join(tmpdir(), "perch-spec-bots-remote-"));
    Bun.spawnSync(["git", "init", "--bare", "-q", remote]);
    git("remote", "add", "origin", remote);
    git("add", "src");
    git("commit", "-qm", "before there were bots");
    git("branch", "old");
    git("add", "-A");
    git("commit", "-qm", "a bot");
    const push = async () => {
      const res = await call(`/api/workspaces/${ws}/projects/${project}/git/push`, {
        method: "POST",
        json: {},
      });
      expect(res.status).toBe(200);
      return res.body as { branch: string; bots?: Sync };
    };
    git("checkout", "-q", "old");
    const pushed = await push();
    expect(pushed).toMatchObject({ branch: "old" });
    expect(pushed.bots).toBeUndefined();
    expect(await scribe()).toEqual(before);
    // By hand a branch can be tried: what it has is synced, and what it has not is left alone.
    await write("bots/trial/bot.yaml", "name: Trial\n");
    const tried = await reload();
    expect(tried).toMatchObject({ added: ["trial"], updated: [], removed: [] });
    expect(tried.failed.map((one) => one.handle).sort()).toEqual(["scribe", "tally"]);
    expect(tried.failed.map((one) => one.error).join()).toContain(
      "bots/scribe/bot.yaml is not on old",
    );
    expect(await scribe()).toEqual(before);
    rmSync(at("bots", "trial"), { recursive: true });

    // The default branch does sync, and says what came of it.
    git("checkout", "-q", "main");
    writeFileSync(at("bots", "scribe", "SYSTEM.md"), "You are Scribe. You were pushed.\n");
    mkdirSync(at("bots", "broken"));
    writeFileSync(at("bots", "broken", "bot.yaml"), "nonsense: 1\n");
    const main = await push();
    expect(main.bots).toMatchObject({ added: [], updated: ["scribe"], removed: ["trial"] });
    expect(main.bots?.failed[0]?.error).toContain("bots/broken/bot.yaml:1: `nonsense`");
    try {
      // A push that went through is not failed by a runner that dropped after it.
      dropped = (method) => method === "fs.list";
      expect((await push()).bots?.failed[0]?.error).toContain("the runner went away");
    } finally {
      dropped = null;
      rmSync(at("bots", "broken"), { recursive: true });
      rmSync(remote, { recursive: true, force: true });
    }
    expect((await scribe()).spec.persona).toContain("You were pushed.");
  }, 120_000);
});

/**
 * Code review (ADR-0176): a sync does what its syncer may do in the Forge, and no more. A member's
 * bots are private and direct nobody, and a bot somebody else made is theirs or an admin's.
 */
describe("a repository's bots answer to whoever syncs them", () => {
  let member = "";

  const as = async (who: string, path: string, init: { method?: string; json?: unknown } = {}) => {
    const res = await fetch(`${base}${path}`, {
      method: init.method ?? "GET",
      headers: { cookie: who, "content-type": "application/json", origin: base },
      body: init.json === undefined ? undefined : JSON.stringify(init.json),
    });
    const text = await res.text();
    return { status: res.status, text, body: (text ? JSON.parse(text) : null) as unknown };
  };
  const reloadAs = async (who: string): Promise<Sync> =>
    (
      (await as(who, `/api/workspaces/${ws}/projects/${project}/bots/reload`, {
        method: "POST",
      })) as { body: Sync }
    ).body;

  test("a member's bot is private and directs nobody, whatever its file asks", async () => {
    const stamp = Date.now();
    const signed = await fetch(`${base}/api/auth/sign-up/email`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: base },
      body: JSON.stringify({
        name: "Mo",
        email: `mo-specbots-${stamp}@perch.test`,
        password: "correct horse battery staple",
      }),
    });
    expect(signed.status).toBe(200);
    member = cookiesFrom(signed);
    const invite = (await call(`/api/workspaces/${ws}/invites`, {
      method: "POST",
      json: { email: `mo-specbots-${stamp}@perch.test`, role: "member" },
    })) as { body: { accept_url: string } };
    const token = invite.body.accept_url.split("/invite/")[1] ?? "";
    expect((await as(member, `/api/invites/${token}/accept`, { method: "POST" })).status).toBe(200);

    expect(
      (
        await write(
          "bots/helper/bot.yaml",
          "name: Helper\norchestrator: true\nbudget:\n  daily_usd: 50\n",
        )
      ).status,
    ).toBe(200);
    const synced = await reloadAs(member);
    expect(synced.added).toEqual(["helper"]);
    expect(synced.failed.map((one) => one.handle)).toEqual(["helper"]);
    expect(synced.failed[0]?.error).toContain("admin");

    const mine = (await as(member, `/api/workspaces/${ws}/bots`)) as {
      body: { bots: { handle: string; visibility: string; orchestrator: boolean }[] };
    };
    const helper = mine.body.bots.find((one) => one.handle === "helper");
    expect(helper?.visibility).toBe("private");
    expect(helper?.orchestrator).toBe(false);
    // Private means private: the admin does not see it in the list either.
    expect((await botsNow()).find((one) => one.handle === "helper")).toBeUndefined();
  }, 120_000);

  test("a member's sync leaves somebody else's bot as it was, and an admin's applies it", async () => {
    expect(
      (
        await write(
          "bots/tally/bot.yaml",
          "handle: tally\nname: Tally the Renamed\ntools: [chat_post]\ntriggers:\n  - mention\n",
        )
      ).status,
    ).toBe(200);
    const byMember = await reloadAs(member);
    expect(byMember.updated).toEqual([]);
    expect(byMember.failed.map((one) => one.handle)).toContain("tally");
    expect((await botsNow()).find((one) => one.handle === "tally")?.name).toBe("Tally");

    // Taking its directory away is not the member's to do either.
    rmSync(join(projectsDir, ws, project, "bots", "tally"), { recursive: true, force: true });
    const removed = await reloadAs(member);
    expect(removed.removed).toEqual([]);
    expect((await botsNow()).find((one) => one.handle === "tally")).toBeDefined();

    expect((await botsNow()).find((one) => one.handle === "tally")?.status).toBe("active");

    // The admin's sync does both.
    const byAdmin = await reload();
    expect(byAdmin.removed).toContain("tally");
    // Gone from the repository is not gone: that takes somebody who asks for it.
    const [tally] = await booted.db.db
      .select()
      .from(schema.bots)
      .where(eq(schema.bots.handle, "tally"));
    expect(tally?.status).toBe("paused");
    const asked = await call(`/api/workspaces/${ws}/bots/${tally?.id}`, { method: "DELETE" });
    expect(asked.status).toBe(204);
    expect((await botsNow()).find((one) => one.handle === "tally")).toBeUndefined();
  }, 120_000);
});

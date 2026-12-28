/**
 * Perch in laptop mode with a sample workspace in it: `perch demo`, plus people, conversations, a
 * board, and a stand-in model and agent. gate.ts starts it and waits for the line it prints when
 * the workspace is ready. Everything goes through the services a person's clicks go through.
 *
 * In the image this file lives in apps/api/demo and agent.ts in apps/runner/demo.
 */
import { dirname } from "node:path";
import { schema } from "@perch/db";
import { and, eq, sql } from "drizzle-orm";
import { startLaptop } from "../../cli/src/laptop.ts";
import { findChannelByName } from "../src/repos/channels.ts";
import { findProjectByKey } from "../src/repos/projects.ts";
import { insertMembership } from "../src/repos/workspaces.ts";
import { projectDeps } from "../src/routes/projects.ts";
import { createChannel, joinChannel } from "../src/services/channels.ts";
import { demoDepsFrom, seedDemo } from "../src/services/demo.ts";
import { post, react, textBlocks } from "../src/services/messages.ts";
import { completeSetup } from "../src/services/setup.ts";
import { ensureProfile } from "../src/services/users.ts";

const { messages } = schema;
const need = (name: string): string => {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
};
const origin = need("PERCH_DEMO_ORIGIN");
const password = need("PERCH_DEMO_PASSWORD");

process.env.PERCH_ACP_AGENTS = JSON.stringify({
  demo: {
    name: "Demo agent (scripted)",
    command: process.execPath,
    args: [`${import.meta.dir}/../../runner/demo/agent.ts`],
  },
});
process.env.PERCH_ACP_AGENT = "demo";
process.env.PERCH_TELEMETRY = "off";

const laptop = await startLaptop({
  dataDir: need("PERCH_DEMO_DATA"),
  port: Number(need("PERCH_DEMO_PORT")),
  host: "127.0.0.1",
  publicUrl: origin,
  previewPort: Number(need("PERCH_DEMO_PREVIEW_PORT")),
  previewUrl: need("PERCH_DEMO_PREVIEW_URL"),
  logLevel: "warn",
});
const { booted } = laptop;
const db = booted.db.db;
const as = (id: string) => ({ actor: { type: "user" as const, id }, meta: {} });

const setup = await completeSetup(
  { db, bus: booted.bus, auth: booted.auth, publicUrl: booted.env.publicUrl },
  {
    admin: { name: "You", email: need("PERCH_DEMO_EMAIL"), password },
    workspace: { name: "Birdhouse" },
    publicUrl: booted.env.publicUrl,
    telemetry: false,
  },
);
const { workspaceId, userId: you } = setup;

// The brain comes first, so that the bots seeded next can answer as soon as they are asked.
const credential = await booted.brains.addCredential({
  workspaceId,
  userId: you,
  provider: "custom",
  kind: "endpoint",
  scope: "workspace",
  label: "Demo (scripted replies)",
  baseUrl: need("PERCH_DEMO_MODEL"),
  by: as(you),
});
for (const [name, defaultFor] of [
  ["Demo brain", "chat"],
  ["Demo brain for code", "code"],
] as const) {
  await booted.brains.addProfile({
    workspaceId,
    userId: you,
    name,
    provider: "custom",
    modelId: "demo-model",
    credentialId: credential.id,
    defaultFor,
    by: as(you),
  });
}

// Agents run on the scripted one here, whatever way a session is started, in new projects too.
await db.execute(sql`alter table projects alter column default_engine set default 'acp'`);

const seeded = await seedDemo(demoDepsFrom(projectDeps(booted), booted.bots), {
  workspaceId,
  userId: you,
  by: as(you),
  project: true,
  preview: true,
});

// Perch's own welcome says the bots still need a model; here they have one.
await db
  .update(messages)
  .set({
    blocks: textBlocks(
      "Welcome to the Perch demo. Everything here is sample data, and you can change any of it.\n\n" +
        "- Mention @helpdesk or @editor in a message and they answer. Their replies are scripted, and so is the coding agent.\n" +
        "- Open Code for the bun-api project: files, a terminal, a live preview, and an agent session.\n" +
        "- The board has a few items in progress.\n\n" +
        "Changes are lost when the demo restarts.",
    ),
  })
  .where(and(eq(messages.workspaceId, workspaceId), eq(messages.authorId, you)));

// A first commit, so that Changes shows what a visitor or the agent did and nothing else.
const [repo] = await Array.fromAsync(
  new Bun.Glob("projects/*/*/package.json").scan({ cwd: need("PERCH_DEMO_DATA"), absolute: true }),
);
if (repo) {
  const git = (...args: string[]) =>
    Bun.spawn(
      ["git", "-c", "user.name=Robin", "-c", "user.email=robin@birdhouse.example", ...args],
      { cwd: dirname(repo), stdout: "ignore" },
    ).exited;
  await git("add", "-A");
  await git("commit", "-q", "-m", "chore: start from the bun-api template");
}

/** Made-up teammates. They have accounts so their names are real rows, and passwords nobody has. */
async function teammate(name: string): Promise<string> {
  const email = `${name.toLowerCase()}@birdhouse.example`;
  const made = await booted.auth.api.signUpEmail({
    body: { name, email, password: crypto.randomUUID() + crypto.randomUUID() },
  });
  const person = await ensureProfile(db, { authUserId: made.user.id, email, name });
  await insertMembership(db, { workspaceId, userId: person.id, role: "member" });
  return person.id;
}
const robin = await teammate("Robin");
const wren = await teammate("Wren");
const jay = await teammate("Jay");

const chat = { db: { db }, bus: booted.bus };
await createChannel(chat, {
  workspaceId,
  type: "public",
  name: "launch",
  topic: "Getting the feeder app out on Friday",
  userId: robin,
  by: as(robin),
});
await createChannel(chat, {
  workspaceId,
  type: "public",
  name: "random",
  topic: "Birds, mostly",
  userId: jay,
  by: as(jay),
});

async function talk(
  name: string,
  lines: [who: string, text: string, replies?: [string, string][], emoji?: [string, string][]][],
) {
  const channel = await findChannelByName(db, workspaceId, name);
  if (!channel) throw new Error(`no #${name}`);
  for (const who of [you, robin, wren, jay])
    await joinChannel(chat, channel, { userId: who, by: as(who) });
  for (const [who, text, replies = [], emoji = []] of lines) {
    const message = await post(chat, {
      channel,
      userId: who,
      blocks: textBlocks(text),
      by: as(who),
    });
    for (const [other, said] of replies)
      await post(chat, {
        channel,
        userId: other,
        blocks: textBlocks(said),
        threadRootId: message.id,
        by: as(other),
      });
    for (const [other, one] of emoji)
      await react(chat, { channel, message, userId: other, emoji: one, on: true, by: as(other) });
  }
}

await talk("general", [
  [
    robin,
    "Morning! The feeder app demo is on Friday at 2. The board has what's left.",
    [
      [wren, "Search fix is up for review."],
      [jay, "I'll record the demo on Thursday."],
    ],
    [
      [wren, "👍"],
      [jay, "🎉"],
    ],
  ],
  [wren, "Try it: write a message here, start a thread, or add a reaction. It all works."],
]);
await talk("launch", [
  [
    robin,
    "Launch checklist:\n- search returns birds with accents\n- export button\n- release notes",
  ],
  [
    wren,
    'Search was dropping names like `Përla`. Fixed it by normalising both sides:\n```ts\nconst plain = (s: string) => s.normalize("NFD").replace(/\\p{M}/gu, "");\n```',
    [[robin, "Nice and small. Reviewing now."]],
    [[robin, "🚀"]],
  ],
  [jay, "Do we want dark mode for Friday?", [[robin, "Next cycle. Let's keep Friday small."]]],
]);
await talk("random", [
  [jay, "Saw a kingfisher on the way in. Best commute this month."],
  [
    wren,
    "Jealous. All I got was a pigeon with opinions.",
    [],
    [
      [jay, "😂"],
      [robin, "😂"],
    ],
  ],
]);

const project = await findProjectByKey(db, workspaceId, seeded.project?.key ?? "");
if (project) {
  const items = [
    [
      "Search misses birds with accents in their name",
      "bug",
      "in_review",
      1,
      wren,
      'Searching "Perla" should find "Përla".',
    ],
    ["Export sightings as CSV", "feature", "running", 2, robin, "One button on the list page."],
    [
      "Pick the photo for the launch post",
      "task",
      "needs_you",
      2,
      you,
      "Two options are in #launch. Which one?",
    ],
    ["Write the release notes", "task", "queued", 3, jay, "Short, three bullets."],
    ["Dark mode", "feature", "backlog", 4, null, "Follow the system setting."],
    ["Let people follow a feeder", "feature", "backlog", 4, null, ""],
    ["Add a health check", "task", "done", 3, wren, "GET /health answers { ok: true }."],
  ] as const;
  for (const [title, type, state, priority, who, description] of items) {
    await booted.work.create({
      project,
      title,
      type,
      state,
      priority,
      description,
      userId: robin,
      assignee: who ? { type: "user", id: who } : null,
      labels: type === "bug" ? ["search"] : [],
      by: as(robin),
    });
  }
}

console.log("perch-demo: ready");
const stop = () => void laptop.stop().finally(() => process.exit(0));
process.once("SIGTERM", stop);
process.once("SIGINT", stop);

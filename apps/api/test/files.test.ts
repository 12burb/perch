import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { schema } from "@perch/db";
import { eq } from "drizzle-orm";
import type { Booted } from "../src/boot.ts";
import { DELIVERIES_KEPT_MS, keepHouse } from "../src/jobs/housekeeping.ts";
import { getChannel } from "../src/repos/channels.ts";
import { releaseFiles } from "../src/repos/files.ts";
import { getMessage, insertMessage } from "../src/repos/messages.ts";
import { insertWebhook } from "../src/repos/webhooks.ts";
import { insertMembership } from "../src/repos/workspaces.ts";
import { type RunningServer, serve } from "../src/server.ts";
import { MAX_UPLOAD_BYTES, safeName } from "../src/services/files.ts";
import { edit } from "../src/services/messages.ts";
import { bootTestApp } from "../src/testing.ts";

/**
 * Task 2.3 (spec §5.2 "file uploads with previews", §6 `files`, §7.1): what happens to a file.
 * Uploading it, saying it in a channel, getting it back, and — the part that matters — what a
 * browser is allowed to do with it when it comes back (ADR-0093).
 */

let booted: Booted;
let running: RunningServer;
let base = "";
let filesDir = "";
let ws = "";
let channel = "";
let wren = { cookie: "", id: "" };
let mallory = { cookie: "", id: "" };

// A one-pixel PNG, which is a real image and small enough to write out here.
const PNG = Uint8Array.from(
  atob(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  ),
  (c) => c.charCodeAt(0),
);

beforeAll(async () => {
  filesDir = mkdtempSync(join(tmpdir(), "perch-files-"));
  booted = await bootTestApp({ PERCH_FILES_DIR: filesDir });
  running = serve(booted, { port: 0, hostname: "127.0.0.1" });
  base = running.url;
}, 60_000);

afterAll(async () => {
  await running.stop();
  rmSync(filesDir, { recursive: true, force: true });
});

function cookiesFrom(res: Response): string {
  return res.headers
    .getSetCookie()
    .map((c) => c.split(";")[0] ?? "")
    .filter(Boolean)
    .join("; ");
}

async function call(path: string, cookie: string, init: { method?: string; json?: unknown } = {}) {
  const res = await fetch(`${base}${path}`, {
    method: init.method ?? "GET",
    headers: { cookie, "content-type": "application/json", origin: base },
    body: init.json === undefined ? undefined : JSON.stringify(init.json),
  });
  const text = await res.text();
  return { status: res.status, body: (text ? JSON.parse(text) : null) as unknown };
}

async function signUp(name: string, email: string) {
  const res = await fetch(`${base}/api/auth/sign-up/email`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: base },
    body: JSON.stringify({ name, email, password: "correct horse battery staple" }),
  });
  expect(res.status).toBe(200);
  const cookie = cookiesFrom(res);
  const me = (await call("/api/me", cookie)) as { body: { id: string } };
  return { cookie, id: me.body.id };
}

type Uploaded = { id: string; name: string; mime: string; size: number; preview: boolean };

async function upload(cookie: string, workspace: string, file: File) {
  const form = new FormData();
  form.set("file", file);
  const res = await fetch(`${base}/api/workspaces/${workspace}/files`, {
    method: "POST",
    headers: { cookie, origin: base },
    body: form,
  });
  const text = await res.text();
  return { status: res.status, body: (text ? JSON.parse(text) : null) as Uploaded };
}

describe("files (task 2.3)", () => {
  test("a name is only ever a name", () => {
    expect(safeName("notes.md")).toBe("notes.md");
    expect(safeName("../../etc/passwd")).toBe("passwd");
    expect(safeName("C:\\Windows\\system32\\drivers\\etc\\hosts")).toBe("hosts");
    expect(safeName(`bell${String.fromCharCode(7)}.txt`)).toBe("bell.txt");
    expect(safeName("   ")).toBe("file");
    // A browser posting an empty part sends no filename at all.
    expect(safeName(undefined)).toBe("file");
  });

  test("upload an image, say it in a channel, and get it back", async () => {
    const stamp = Date.now();
    wren = await signUp("Wren", `wren-file-${stamp}@perch.test`);
    const made = (await call("/api/workspaces", wren.cookie, {
      method: "POST",
      json: { name: "File Nest" },
    })) as { body: { id: string } };
    ws = made.body.id;
    const created = (await call(`/api/workspaces/${ws}/channels`, wren.cookie, {
      method: "POST",
      json: { type: "public", name: "general" },
    })) as { body: { id: string } };
    channel = created.body.id;

    const png = await upload(
      wren.cookie,
      ws,
      new File([PNG], "a pixel.png", { type: "image/png" }),
    );
    expect(png.status).toBe(201);
    expect(png.body).toMatchObject({ name: "a pixel.png", mime: "image/png", preview: true });
    expect(png.body.size).toBe(PNG.byteLength);

    // A message carries the block; the api hands back the file beside it so the client can draw it.
    const said = (await call(`/api/workspaces/${ws}/channels/${channel}/messages`, wren.cookie, {
      method: "POST",
      json: {
        blocks: [
          { type: "file", fileId: png.body.id, text: "the pixel" },
          { type: "text", text: "here it is" },
        ],
      },
    })) as { status: number; body: { files: Uploaded[]; blocks: { type: string }[] } };
    expect(said.status).toBe(201);
    expect(said.body.blocks.map((b) => b.type)).toEqual(["file", "text"]);
    expect(said.body.files).toHaveLength(1);
    expect(said.body.files[0]).toMatchObject({ id: png.body.id, name: "a pixel.png" });

    // The preview is the image, served as itself and never sniffed.
    const preview = await fetch(`${base}/api/files/${png.body.id}/preview`, {
      headers: { cookie: wren.cookie },
    });
    expect(preview.status).toBe(200);
    expect(preview.headers.get("content-type")).toBe("image/png");
    expect(preview.headers.get("x-content-type-options")).toBe("nosniff");
    expect(preview.headers.get("content-disposition")).toContain("inline");
    expect(new Uint8Array(await preview.arrayBuffer())).toEqual(PNG);

    // The file itself is always a download, whatever it is.
    const download = await fetch(`${base}/api/files/${png.body.id}`, {
      headers: { cookie: wren.cookie },
    });
    expect(download.status).toBe(200);
    expect(download.headers.get("content-type")).toBe("application/octet-stream");
    expect(download.headers.get("content-disposition")).toContain("attachment");
    expect(download.headers.get("content-disposition")).toContain("a pixel.png");
  }, 60_000);

  test("an upload that could run in a browser never does", async () => {
    const svg = await upload(
      wren.cookie,
      ws,
      new File(
        ['<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'],
        "x.svg",
        {
          type: "image/svg+xml",
        },
      ),
    );
    expect(svg.status).toBe(201);
    // No preview for a type that carries script: it is a download and nothing else.
    expect(svg.body.preview).toBe(false);
    const preview = await fetch(`${base}/api/files/${svg.body.id}/preview`, {
      headers: { cookie: wren.cookie },
    });
    expect(preview.status).toBe(404);
    const download = await fetch(`${base}/api/files/${svg.body.id}`, {
      headers: { cookie: wren.cookie },
    });
    expect(download.headers.get("content-type")).toBe("application/octet-stream");
    expect(download.headers.get("content-security-policy")).toContain("sandbox");
  }, 30_000);

  test("a file belongs to its workspace, and to nobody else", async () => {
    const stamp = Date.now();
    mallory = await signUp("Mallory", `mallory-file-${stamp}@perch.test`);
    const theirs = (await call("/api/workspaces", mallory.cookie, {
      method: "POST",
      json: { name: "Other Nest" },
    })) as { body: { id: string } };
    const mine = await upload(
      wren.cookie,
      ws,
      new File(["secret"], "notes.txt", { type: "text/plain" }),
    );
    expect(mine.status).toBe(201);

    // Somebody outside the workspace cannot read it — and is not told it exists (ADR-0090).
    const refused = await fetch(`${base}/api/files/${mine.body.id}`, {
      headers: { cookie: mallory.cookie },
    });
    expect(refused.status).toBe(404);

    // …and cannot point a message in their own workspace at it either.
    const channelOfTheirs = (await call(
      `/api/workspaces/${theirs.body.id}/channels`,
      mallory.cookie,
      { method: "POST", json: { type: "public", name: "general" } },
    )) as { body: { id: string } };
    const borrowed = await call(
      `/api/workspaces/${theirs.body.id}/channels/${channelOfTheirs.body.id}/messages`,
      mallory.cookie,
      { method: "POST", json: { blocks: [{ type: "file", fileId: mine.body.id }] } },
    );
    expect(borrowed.status).toBe(422);
  }, 60_000);

  test("an empty file and one over the limit are both refused", async () => {
    const empty = await upload(
      wren.cookie,
      ws,
      new File([], "nothing.txt", { type: "text/plain" }),
    );
    expect(empty.status).toBe(422);
    const huge = await upload(
      wren.cookie,
      ws,
      new File([new Uint8Array(MAX_UPLOAD_BYTES + 1)], "big.bin", {
        type: "application/octet-stream",
      }),
    );
    expect(huge.status).toBe(422);
  }, 60_000);
});

/** A file is as private as where it was said, and there as long as a message has it (ADR-0221). */
describe("a file and the messages that have it", () => {
  type Said = { id: string; files: Uploaded[] };
  let mo = { cookie: "", id: "" };

  const text = (name: string) => new File([`what ${name} says`], name, { type: "text/plain" });

  const room = async (who: { cookie: string }, type: string, name: string) =>
    (
      (await call(`/api/workspaces/${ws}/channels`, who.cookie, {
        method: "POST",
        json: { type, name },
      })) as { body: { id: string } }
    ).body.id;

  const say = async (who: { cookie: string }, to: string, ...ids: string[]) =>
    (await call(`/api/workspaces/${ws}/channels/${to}/messages`, who.cookie, {
      method: "POST",
      json: {
        blocks: [
          { type: "text", text: "here" },
          ...ids.map((fileId) => ({ type: "file", fileId })),
        ],
      },
    })) as { status: number; body: Said };

  const message = async (
    who: { cookie: string },
    id: string,
    init: { method: string; json?: unknown },
  ) => (await call(`/api/workspaces/${ws}/messages/${id}`, who.cookie, init)).status;

  const read = async (who: { cookie: string }, id: string) =>
    (await fetch(`${base}/api/files/${id}`, { headers: { cookie: who.cookie } })).status;

  /** How many files' bytes are on the volume. */
  const stored = () =>
    readdirSync(filesDir, { recursive: true, withFileTypes: true }).filter((one) => one.isFile())
      .length;

  const later = (days: number) => new Date(Date.now() + days * 24 * 60 * 60_000);

  test("an id somebody saw once is not a right to read the file, by posting it either", async () => {
    mo = await signUp("Mo", `mo-file-${Date.now()}@perch.test`);
    await insertMembership(booted.db.db, { workspaceId: ws, userId: mo.id, role: "member" });
    const theirs = await room(wren, "private", "salaries");
    const own = await room(mo, "private", "mo-alone");
    const file = (await upload(wren.cookie, ws, text("salaries.txt"))).body;
    expect((await say(wren, theirs, file.id)).status).toBe(201);
    expect(await read(mo, file.id)).toBe(404);

    expect((await say(mo, own, file.id)).status).toBe(422);
    const plain = await say(mo, own);
    const added = { blocks: [{ type: "file", fileId: file.id }] };
    expect(await message(mo, plain.body.id, { method: "PATCH", json: added })).toBe(422);
    expect(await read(mo, file.id)).toBe(404);

    // Said where Mo reads it, it is Mo's to pass on; and an edit keeps what the message has.
    expect((await say(wren, channel, file.id)).status).toBe(201);
    const passed = await say(mo, own, file.id);
    expect(passed.status).toBe(201);
    const reworded = { blocks: [{ type: "text", text: "look" }, ...added.blocks] };
    expect(await message(mo, passed.body.id, { method: "PATCH", json: reworded })).toBe(200);
  }, 60_000);

  test("a file goes with the last message that has it, for whoever uploaded it too", async () => {
    const file = (await upload(wren.cookie, ws, text("wrong.txt"))).body;
    const beside = (await upload(wren.cookie, ws, text("right.txt"))).body;
    const first = await say(wren, channel, file.id, beside.id);
    const second = await say(wren, channel, file.id);
    expect(await message(wren, first.body.id, { method: "DELETE" })).toBe(204);
    // Another message still has the one, and none the other.
    expect(await read(wren, file.id)).toBe(200);
    expect(await read(wren, beside.id)).toBe(404);
    // Taking it out of the last one is as good as deleting that.
    const words = { blocks: [{ type: "text", text: "never mind" }] };
    expect(await message(wren, second.body.id, { method: "PATCH", json: words })).toBe(200);
    expect(await read(wren, file.id)).toBe(404);
    expect((await say(wren, channel, file.id)).status).toBe(422);

    // The bytes go with the next clean-up, and only theirs.
    const before = stored();
    await keepHouse(booted);
    expect(stored()).toBe(before - 2);
    const rows = await booted.db.db.select().from(schema.files).where(eq(schema.files.id, file.id));
    expect(rows).toHaveLength(0);
  }, 60_000);

  test("an edit does not put back a file that another edit took out as it began", async () => {
    const file = (await upload(wren.cookie, ws, text("twice.txt"))).body;
    const said = await say(wren, channel, file.id);
    const [room, before] = [
      await getChannel(booted.db.db, channel),
      await getMessage(booted.db.db, said.body.id),
    ];
    if (!room || !before) throw new Error("the message is not there");
    const without = { blocks: [{ type: "text", text: "no file" }] };
    expect(await message(wren, said.body.id, { method: "PATCH", json: without })).toBe(200);
    // This one read the message when it still had the file, whose bytes are on their way out by now.
    const late = edit(
      { db: booted.db, bus: booted.bus },
      {
        channel: room,
        message: before,
        userId: wren.id,
        blocks: [{ type: "file", fileId: file.id }],
        by: { actor: { type: "user", id: wren.id }, meta: {} },
      },
    );
    await expect(late).rejects.toThrow("not one you can post here");
  }, 60_000);

  test("an upload nobody went on to post is kept a week, and one that was posted for good", async () => {
    const waiting = (await upload(wren.cookie, ws, text("draft.txt"))).body;
    const posted = (await upload(wren.cookie, ws, text("posted.txt"))).body;
    expect((await say(wren, channel, posted.id)).status).toBe(201);
    await keepHouse(booted, later(6));
    expect(await read(wren, waiting.id)).toBe(200);
    await keepHouse(booted, later(8));
    expect(await read(wren, waiting.id)).toBe(404);
    expect(await read(wren, posted.id)).toBe(200);
    // Nothing lets go of a file while a message has it, whoever asks.
    expect(await releaseFiles(booted.db.db, [posted.id])).toEqual([]);
  }, 60_000);

  test("a preflight card's pictures are the card's, to read, to keep and to take away", async () => {
    const taken = await upload(wren.cookie, ws, new File([PNG], "home.png", { type: "image/png" }));
    const picture = taken.body.id;
    const card = await insertMessage(booted.db.db, {
      workspaceId: ws,
      channelId: channel,
      authorType: "user",
      authorId: wren.id,
      blocks: [
        {
          type: "preflight_card",
          state: "passed",
          verdict: "warn",
          rows: [
            { name: "bun test", kind: "command", ok: true },
            { name: "/", kind: "route", ok: true, fileId: picture },
          ],
        },
      ],
    });
    // Whoever sees the card sees the page it is about, and finds it by its name.
    expect(await read(mo, picture)).toBe(200);
    const found = await call(`/api/workspaces/${ws}/search?q=home.png&type=files`, mo.cookie);
    expect(JSON.stringify(found.body)).toContain(picture);
    await keepHouse(booted, later(8));
    expect(await read(wren, picture)).toBe(200);
    expect(await message(wren, card.id, { method: "DELETE" })).toBe(204);
    expect(await read(wren, picture)).toBe(404);
  }, 60_000);

  test("a webhook delivery is remembered for a month, and not for ever", async () => {
    const { db } = booted.db;
    const webhook = await insertWebhook(db, {
      workspaceId: ws,
      provider: "github",
      name: "Pushes",
      channelId: channel,
      ciphertext: await booted.vault.encrypt("secret"),
      createdBy: wren.id,
    });
    const now = Date.now();
    await db.insert(schema.webhookDeliveries).values([
      {
        webhookId: webhook.id,
        deliveryId: "old",
        receivedAt: new Date(now - DELIVERIES_KEPT_MS - 60_000),
      },
      {
        webhookId: webhook.id,
        deliveryId: "recent",
        receivedAt: new Date(now - DELIVERIES_KEPT_MS + 60_000),
      },
    ]);
    await keepHouse(booted, new Date(now));
    const left = await db.select().from(schema.webhookDeliveries);
    expect(left.map((one) => one.deliveryId)).toEqual(["recent"]);
  }, 60_000);
});

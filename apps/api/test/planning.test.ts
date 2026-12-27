import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { schema } from "@perch/db";
import { eq } from "drizzle-orm";
import type { Booted } from "../src/boot.ts";
import { findProject } from "../src/repos/projects.ts";
import { type RunningServer, serve } from "../src/server.ts";
import { bootTestApp } from "../src/testing.ts";

/**
 * Task 3.26 (spec §4 "Work (Plane)"): the planning around the items — cycles with a burndown and
 * agent throughput, modules, the views people save, the intake queue, and sub-items and relations.
 *
 * The two acceptance clauses are the last two tests: a cycle closes with its burndown, and a view
 * somebody saved is the view they get back.
 */

let booted: Booted;
let running: RunningServer;
let base = "";
let cookie = "";
let ws = "";
let project = "";
let userId = "";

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
  return { status: res.status, text, body: (text ? JSON.parse(text) : null) as never };
}

type Item = {
  id: string;
  identifier: string;
  title: string;
  state: string;
  cycle_id: string | null;
  module_id: string | null;
  parent_id: string | null;
  estimate: number | null;
  intake_status: string | null;
  completed_at: string | null;
  description_doc: unknown;
};

type Items = { items: Item[]; total: number; next_cursor: string | null };
type Described = Item & { description: string; description_version: string };
type Refused = { error: { details: { reason: string } } };

async function add(title: string, extra: Record<string, unknown> = {}): Promise<Item> {
  const made = await call(`/api/workspaces/${ws}/projects/${project}/work-items`, {
    method: "POST",
    json: { title, ...extra },
  });
  expect(made.status).toBe(201);
  return made.body as Item;
}

/** What the board and the bots hear about items, until it is stopped. */
function hearItems() {
  const heard: { id: string; changes: string[] }[] = [];
  const stop = booted.bus.subscribe("work_item.updated", (event) => {
    heard.push({ id: event.payload.workItemId, changes: event.payload.changes ?? [] });
  });
  return {
    stop: () => {
      stop();
      return heard;
    },
  };
}

async function finish(id: string): Promise<Item> {
  const done = await call(`/api/work-items/${id}`, { method: "PATCH", json: { state: "done" } });
  expect(done.status).toBe(200);
  return done.body as Item;
}

beforeAll(async () => {
  booted = await bootTestApp({});
  running = serve(booted, { port: 0, hostname: "127.0.0.1" });
  base = running.url;
  const signed = await fetch(`${base}/api/auth/sign-up/email`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: base },
    body: JSON.stringify({
      name: "Wren",
      email: "wren-planning@perch.test",
      password: "correct horse battery staple",
    }),
  });
  expect(signed.status).toBe(200);
  cookie = cookiesFrom(signed);
  userId = ((await call("/api/me")).body as { id: string }).id;
  ws = (
    (await call("/api/workspaces", { method: "POST", json: { name: "Nest" } })).body as {
      id: string;
    }
  ).id;
  project = (
    (
      await call(`/api/workspaces/${ws}/projects`, {
        method: "POST",
        json: { name: "Feeder", key: "FEED" },
      })
    ).body as { id: string }
  ).id;
}, 60_000);

afterAll(async () => {
  await running?.stop();
});

describe("cycles, modules, views and intake (task 3.26)", () => {
  test("a module is a part of the product, and items belong to one", async () => {
    const made = await call(`/api/workspaces/${ws}/projects/${project}/modules`, {
      method: "POST",
      json: { name: "Perches", description: "Where a bird sits" },
    });
    expect(made.status).toBe(201);
    const module = made.body as { id: string; name: string };

    const item = await add("Sand the perch", { module_id: module.id });
    expect(item.module_id).toBe(module.id);

    const listed = await call(`/api/workspaces/${ws}/projects/${project}/modules`);
    expect((listed.body as { modules: { id: string }[] }).modules.map((one) => one.id)).toEqual([
      module.id,
    ]);

    const renamed = await call(`/api/modules/${module.id}`, {
      method: "PATCH",
      json: { name: "Perching" },
    });
    expect((renamed.body as { name: string }).name).toBe("Perching");

    // The board can be asked for one module's items alone.
    const only = await call(
      `/api/workspaces/${ws}/projects/${project}/work-items?module=${module.id}`,
    );
    expect((only.body as { items: Item[] }).items.map((one) => one.id)).toEqual([item.id]);
  }, 60_000);

  test("taking a cycle or a module away tells the board about the items that were in it", async () => {
    const made = async (kind: "cycles" | "modules") =>
      (
        (
          await call(`/api/workspaces/${ws}/projects/${project}/${kind}`, {
            method: "POST",
            json: { name: "Short-lived" },
          })
        ).body as { id: string }
      ).id;
    const [cycle, module] = [await made("cycles"), await made("modules")];
    const item = await add("Hang the bell", { cycle_id: cycle, module_id: module });
    const heard = hearItems();
    expect((await call(`/api/cycles/${cycle}`, { method: "DELETE" })).status).toBe(204);
    expect((await call(`/api/modules/${module}`, { method: "DELETE" })).status).toBe(204);
    expect(heard.stop()).toEqual([
      { id: item.id, changes: ["cycle"] },
      { id: item.id, changes: ["module"] },
    ]);
    const now = (await call(`/api/work-items/${item.id}`)).body as Item;
    expect([now.cycle_id, now.module_id]).toEqual([null, null]);
  }, 60_000);

  test("sub-items and relations are written from both ends", async () => {
    const epic = await add("Build the nest", { type: "epic" });
    const child = await add("Weave the twigs", { parent_id: epic.id });
    expect(child.parent_id).toBe(epic.id);

    const other = await add("Find the twigs");
    const related = await call(`/api/work-items/${other.id}/relations`, {
      method: "POST",
      json: { related_id: child.id, kind: "blocks" },
    });
    expect(related.status).toBe(201);

    // The epic knows its children; the blocked item knows it is blocked, without being told.
    const epicSide = await call(`/api/work-items/${epic.id}/relations`);
    expect((epicSide.body as { children: Item[] }).children.map((one) => one.id)).toEqual([
      child.id,
    ]);
    const childSide = await call(`/api/work-items/${child.id}/relations`);
    const back = (
      childSide.body as { relations: { kind: string; related_id: string; item: Item | null }[] }
    ).relations;
    expect(back.map((one) => [one.kind, one.related_id])).toEqual([["blocked_by", other.id]]);
    // With the item on the other end, so a panel shows a title rather than an id.
    expect(back[0]?.item?.title).toBe("Find the twigs");

    // A sub-item of a sub-item is a tree nobody can read on a phone.
    const deeper = await add("Choose a twig");
    const refused = await call(`/api/work-items/${deeper.id}`, {
      method: "PATCH",
      json: { parent_id: child.id },
    });
    expect(refused.status).toBe(422);
    // Nor is one made in the other order: an epic with sub-items cannot go under another.
    const above = await add("Settle in");
    const under = await call(`/api/work-items/${epic.id}`, {
      method: "PATCH",
      json: { parent_id: above.id },
    });
    expect(under.status).toBe(422);

    // Two items that wait for each other could never be cleared.
    for (const [from, to, kind] of [
      [child.id, other.id, "blocks"],
      [other.id, child.id, "blocked_by"],
    ] as const) {
      const circle = await call(`/api/work-items/${from}/relations`, {
        method: "POST",
        json: { related_id: to, kind },
      });
      expect(circle.status).toBe(422);
    }

    // Taking it away takes both ends.
    const gone = await call(`/api/work-items/${other.id}/relations/blocks/${child.id}`, {
      method: "DELETE",
    });
    expect(gone.status).toBe(204);
    expect(
      (
        (await call(`/api/work-items/${child.id}/relations`)).body as {
          relations: unknown[];
        }
      ).relations,
    ).toEqual([]);
  }, 60_000);

  test("a description can be a document, and the plain text stays beside it", async () => {
    const item = await add("Write it down");
    const doc = {
      type: "doc",
      content: [{ type: "paragraph", content: [{ type: "text", text: "Twigs, then moss." }] }],
    };
    const saved = await call(`/api/work-items/${item.id}`, {
      method: "PATCH",
      json: { description: "Twigs, then moss.", description_doc: doc },
    });
    expect(saved.status).toBe(200);
    const body = saved.body as Item & { description: string };
    expect(body.description).toBe("Twigs, then moss.");
    expect(body.description_doc).toEqual(doc);
  }, 60_000);

  test("a new item that is refused was not made", async () => {
    const listed = async () =>
      ((await call(`/api/workspaces/${ws}/projects/${project}/work-items`)).body as Items).total;
    const heard: string[] = [];
    const stop = booted.bus.subscribe("work_item.created", (event) => {
      heard.push(event.payload.workItemId);
    });
    const before = await listed();
    const gone = Bun.randomUUIDv7();
    const child = await add("Weave a side", { parent_id: (await add("Weave")).id });
    for (const [extra, status] of [
      [{ cycle_id: gone }, 404],
      [{ module_id: gone }, 404],
      [{ parent_id: gone }, 404],
      [{ parent_id: child.id }, 422],
    ] as const) {
      const refused = await call(`/api/workspaces/${ws}/projects/${project}/work-items`, {
        method: "POST",
        json: { title: "Not to be", ...extra },
      });
      expect(refused.status).toBe(status);
    }
    stop();
    expect(await listed()).toBe(before + 2);
    expect(heard).toHaveLength(2);
  }, 60_000);

  test("a description is one thing, whoever wrote it last", async () => {
    const item = await add("Describe the nest");
    const paragraph = (text: string) => ({ type: "paragraph", content: [{ type: "text", text }] });
    const doc = { type: "doc", content: [paragraph("Twigs,"), paragraph("then moss.")] };
    const change = async (json: Record<string, unknown>) => {
      const got = await call(`/api/work-items/${item.id}`, { method: "PATCH", json });
      return { status: got.status, body: got.body as Described };
    };
    // A client that sends the document alone: the words are the document's.
    const written = await change({ description_doc: doc });
    expect(written.body.description).toBe("Twigs,\n\nthen moss.");
    expect(written.body.description_doc).toEqual(doc);

    // One that knows only words, as an agent does: the document that says something else goes.
    const words = await change({ description: "Moss first." });
    expect(words.body.description).toBe("Moss first.");
    expect(words.body.description_doc).toBeNull();

    // A save that says what it was made from does not go over what somebody wrote since.
    const mine = { description: "Mine.", description_version: written.body.description_version };
    const refused = await change(mine);
    expect(refused.status).toBe(409);
    expect((refused.body as unknown as Refused).error.details.reason).toBe("description_changed");
    const now = (await call(`/api/work-items/${item.id}`)).body as Described;
    expect(now.description).toBe("Moss first.");
    expect(now.description_version).toBe(words.body.description_version);
    const saved = await change({ ...mine, description_version: now.description_version });
    expect([saved.status, saved.body.description]).toEqual([200, "Mine."]);

    // Written when the two could still disagree: what the agents were given is what people see.
    const apart = { description: { text: "Newer.", doc } };
    await booted.db.db.update(schema.workItems).set(apart).where(eq(schema.workItems.id, item.id));
    const old = (await call(`/api/work-items/${item.id}`)).body as Described;
    expect([old.description, old.description_doc]).toEqual(["Newer.", null]);

    // Or when a document could be sent without its words: there is one, so it is shown.
    const alone = { description: { text: "", doc } };
    await booted.db.db.update(schema.workItems).set(alone).where(eq(schema.workItems.id, item.id));
    expect(((await call(`/api/work-items/${item.id}`)).body as Described).description_doc).toEqual(
      doc,
    );

    // A script that sends both, and the words another way: they are the document's, and it stays.
    const both = await change({ description: "**Twigs**, then moss", description_doc: doc });
    expect(both.body.description).toBe("Twigs,\n\nthen moss.");
    expect(both.body.description_doc).toEqual(doc);

    // A document has a size, as the words do, and is a document.
    const huge = { type: "doc", content: [paragraph("x".repeat(2_000_000))] };
    expect((await change({ description_doc: huge })).status).toBe(422);
    expect((await change({ description_doc: { any: "thing" } })).status).toBe(422);
    expect((await change({ description: "x".repeat(100_001) })).status).toBe(422);

    // And it is read with the item, not with every list the item is in.
    const board = await call(`/api/workspaces/${ws}/projects/${project}/work-items`);
    const row = (board.body as Items).items.find((one) => one.id === item.id);
    expect(row?.title).toBe("Describe the nest");
    expect(Object.keys(row ?? {})).not.toContain("description");
    expect(Object.keys(row ?? {})).not.toContain("description_doc");
  }, 60_000);

  test("a project with hundreds of finished items still shows the one just made", async () => {
    const old = (
      await call(`/api/workspaces/${ws}/projects`, {
        method: "POST",
        json: { name: "Old nest", key: "OLD", source: "empty" },
      })
    ).body as { id: string };
    const path = `/api/workspaces/${ws}/projects/${old.id}`;
    const finishedAt = (n: number) => new Date(Date.UTC(2026, 0, 1, 0, n));
    await booted.db.db.insert(schema.workItems).values(
      Array.from({ length: 205 }, (_, at) => ({
        workspaceId: ws,
        projectId: old.id,
        number: at + 1,
        title: `old ${at + 1}`,
        state: "done" as const,
        priority: at % 5,
        completedAt: finishedAt(at),
        createdBy: userId,
      })),
    );
    const cycle = (await call(`${path}/cycles`, { method: "POST", json: { name: "Now" } }))
      .body as { id: string };
    const fresh = (
      await call(`${path}/work-items`, {
        method: "POST",
        json: { title: "just made", cycle_id: cycle.id },
      })
    ).body as Item;
    const list = async (query: string) => (await call(`${path}/work-items?${query}`)).body as Items;

    // What is open comes first, and then what was finished last.
    const first = await list("limit=50");
    expect(first.total).toBe(206);
    expect(first.items.slice(0, 3).map((one) => one.title)).toEqual([
      "just made",
      "old 205",
      "old 204",
    ]);
    expect((await list(`limit=50&cycle=${cycle.id}`)).items.map((one) => one.id)).toEqual([
      fresh.id,
    ]);
    // By what it is called, and by its name.
    expect((await list("q=JUST")).items.map((one) => one.id)).toEqual([fresh.id]);
    expect((await list("q=JUST%00made")).items.map((one) => one.id)).toEqual([fresh.id]);
    expect((await list("q=old-7")).items.map((one) => one.title)).toEqual(["old 7"]);

    // Every page once, in every order, whatever shares a value with whatever.
    for (const order of ["priority", "created", "updated", "due", "title"]) {
      for (const direction of ["asc", "desc"]) {
        const seen: string[] = [];
        let cursor: string | null = "";
        while (cursor !== null) {
          const page: Items = await list(
            `limit=60&order=${order}&direction=${direction}${cursor ? `&cursor=${cursor}` : ""}`,
          );
          seen.push(...page.items.map((one) => one.id));
          cursor = page.next_cursor;
        }
        expect([order, direction, seen.length, new Set(seen).size]).toEqual([
          order,
          direction,
          206,
          206,
        ]);
      }
    }
    // A cursor is a place in one order.
    const elsewhere = await call(
      `${path}/work-items?order=title&cursor=${(await list("limit=5")).next_cursor}`,
    );
    expect(elsewhere.status).toBe(422);
    const cursor = (after: unknown[]) =>
      Buffer.from(JSON.stringify({ order: "priority:", after })).toString("base64url");
    for (const bad of [
      "nonsense",
      cursor([0, null, null, 1e12]),
      cursor([0, null, "1", 7]),
      cursor([0, "1", null, 7]),
    ]) {
      expect((await call(`${path}/work-items?cursor=${bad}`)).status).toBe(422);
    }

    // A month of due dates is a question of its own.
    await call(`/api/work-items/${fresh.id}`, {
      method: "PATCH",
      json: { due_at: "2026-05-31T12:00:00Z" },
    });
    const month = (from: string, to: string) =>
      list(`due_from=${from}T00:00:00Z&due_to=${to}T00:00:00Z`);
    expect((await month("2026-05-01", "2026-06-01")).items.map((one) => one.id)).toEqual([
      fresh.id,
    ]);
    expect((await month("2026-06-01", "2026-07-01")).items).toEqual([]);
  }, 60_000);

  test("intake is a queue, and accepting is what makes something this team's work", async () => {
    // Something that arrived rather than being typed: a bot raising it through the Bot API sets
    // `source: intake`, which is what puts it in the queue.
    const heard: string[] = [];
    const stops = (["intake.received", "intake.accepted", "intake.declined"] as const).map((type) =>
      booted.bus.subscribe(type, () => {
        heard.push(type);
      }),
    );
    const row = await findProject(booted.db.db, ws, project);
    if (!row) throw new Error("no project");
    const raised = await booted.work.create({
      project: row,
      title: "Somebody says the feeder is empty",
      userId,
      source: "intake",
      by: { actor: { type: "system" }, meta: {} },
    });
    expect(raised.intakeStatus).toBe("pending");

    const queue = await call(`/api/workspaces/${ws}/projects/${project}/intake`);
    expect((queue.body as { items: Item[] }).items.map((one) => one.id)).toContain(raised.id);
    // Until then it is not on the board, and nobody can move it or hand it to an agent.
    const onBoard = async () =>
      (
        (await call(`/api/workspaces/${ws}/projects/${project}/work-items`)).body as Items
      ).items.some((one) => one.id === raised.id);
    expect(await onBoard()).toBe(false);
    for (const [path, method, json] of [
      ["", "PATCH", { state: "queued" }],
      ["/start-session", "POST", {}],
    ] as const) {
      const early = await call(`/api/work-items/${raised.id}${path}`, { method, json });
      expect(early.status).toBe(409);
    }
    const landed = await call(`/api/workspaces/${ws}/projects/${project}/merge-queue`, {
      method: "POST",
      json: { work_item_id: raised.id, branch: "bot/idea" },
    });
    expect(landed.status).toBe(409);

    // Accepting can convert it on the way in: a report becomes a bug.
    const accepted = await call(`/api/work-items/${raised.id}/intake/accept`, {
      method: "POST",
      json: { type: "bug" },
    });
    expect(accepted.status).toBe(200);
    expect((accepted.body as Item & { type: string }).type).toBe("bug");
    expect((accepted.body as Item).intake_status).toBe("accepted");
    expect(await onBoard()).toBe(true);

    // And it leaves the queue, which is the whole point of triaging it.
    const after = await call(`/api/workspaces/${ws}/projects/${project}/intake`);
    expect((after.body as { items: Item[] }).items.map((one) => one.id)).not.toContain(raised.id);

    // Twice is refused rather than silently repeated.
    expect(
      (await call(`/api/work-items/${raised.id}/intake/accept`, { method: "POST", json: {} }))
        .status,
    ).toBe(422);

    // Declining cancels and keeps the row, so what was turned down can still be found.
    const second = await booted.work.create({
      project: row,
      title: "Somebody wants a bigger feeder",
      userId,
      source: "intake",
      by: { actor: { type: "system" }, meta: {} },
    });
    const declined = await call(`/api/work-items/${second.id}/intake/decline`, { method: "POST" });
    expect(declined.status).toBe(200);
    expect((declined.body as Item).state).toBe("cancelled");
    expect((declined.body as Item).intake_status).toBe("declined");
    for (const stop of stops) stop();
    expect(heard).toEqual([
      "intake.received",
      "intake.accepted",
      "intake.received",
      "intake.declined",
    ]);
  }, 60_000);

  test("another project's cycle is not there to accept into, and its item keeps its own name", async () => {
    const other = (await call(`/api/workspaces/${ws}/projects`, {
      method: "POST",
      json: { name: "neighbour", key: "NBR", source: "empty", default_branch: "main" },
    })) as { status: number; body: { id: string } };
    expect(other.status).toBe(201);
    const cycle = (await call(`/api/workspaces/${ws}/projects/${other.body.id}/cycles`, {
      method: "POST",
      json: {
        name: "Theirs",
        starts_at: new Date().toISOString(),
        ends_at: new Date(Date.now() + 7 * 86_400_000).toISOString(),
      },
    })) as { status: number; body: { id: string } };
    expect(cycle.status).toBe(201);
    const row = await findProject(booted.db.db, ws, project);
    if (!row) throw new Error("no project");
    const raised = await booted.work.create({
      project: row,
      title: "The feeder squeaks",
      userId,
      source: "intake",
      by: { actor: { type: "system" }, meta: {} },
    });
    for (const id of [cycle.body.id, Bun.randomUUIDv7()]) {
      const refused = await call(`/api/work-items/${raised.id}/intake/accept`, {
        method: "POST",
        json: { cycle_id: id },
      });
      expect(refused.status).toBe(404);
    }

    const theirs = (await call(`/api/workspaces/${ws}/projects/${other.body.id}/work-items`, {
      method: "POST",
      json: { title: "Next door" },
    })) as { body: { id: string; identifier: string } };
    const related = await call(`/api/work-items/${raised.id}/relations`, {
      method: "POST",
      json: { kind: "relates", related_id: theirs.body.id },
    });
    expect(related.status).toBe(201);
    type Related = { item: { identifier: string } };
    expect((related.body as Related).item.identifier).toBe(theirs.body.identifier);
    const listed = await call(`/api/work-items/${raised.id}/relations`);
    expect((listed.body as { relations: Related[] }).relations[0]?.item.identifier).toBe(
      theirs.body.identifier,
    );
  }, 60_000);

  test("a cycle closes with its burndown, and what is unfinished carries over", async () => {
    const week = 7 * 86_400_000;
    const startsAt = new Date(Date.now() - week);
    const made = await call(`/api/workspaces/${ws}/projects/${project}/cycles`, {
      method: "POST",
      json: {
        name: "Cycle 12",
        starts_at: startsAt.toISOString(),
        ends_at: new Date(Date.now() + week).toISOString(),
      },
    });
    expect(made.status).toBe(201);

    // A cycle is its project's: an item in another project cannot be put in it (spec §9.1
    // scoping), any more than under a parent from elsewhere — and the same for a module.
    const elsewhere = (await call(`/api/workspaces/${ws}/projects`, {
      method: "POST",
      json: { name: "Elsewhere", source: "empty" },
    })) as { status: number; body: { id: string } };
    expect(elsewhere.status).toBe(201);
    const stray = (await call(`/api/workspaces/${ws}/projects/${elsewhere.body.id}/work-items`, {
      method: "POST",
      json: { title: "not in this cycle" },
    })) as { status: number; body: Item };
    expect(stray.status).toBe(201);
    const intoCycle = await call(`/api/work-items/${stray.body.id}`, {
      method: "PATCH",
      json: { cycle_id: (made.body as { id: string }).id },
    });
    expect(intoCycle.status).toBe(404);
    const module = (await call(`/api/workspaces/${ws}/projects/${project}/modules`, {
      method: "POST",
      json: { name: "Billing" },
    })) as { status: number; body: { id: string } };
    expect(module.status).toBe(201);
    const intoModule = await call(`/api/work-items/${stray.body.id}`, {
      method: "PATCH",
      json: { module_id: module.body.id },
    });
    expect(intoModule.status).toBe(404);
    expect(((await call(`/api/work-items/${stray.body.id}`)).body as Item).cycle_id).toBeNull();
    const cycle = made.body as { id: string; status: string };

    const next = (
      await call(`/api/workspaces/${ws}/projects/${project}/cycles`, {
        method: "POST",
        json: { name: "Cycle 13" },
      })
    ).body as { id: string };

    const one = await add("Clean the feeder", { cycle_id: cycle.id, estimate: 3 });
    const two = await add("Refill the feeder", { cycle_id: cycle.id, estimate: 2 });
    const three = await add("Paint the feeder", { cycle_id: cycle.id, estimate: 5 });
    // One of them was done by an agent, which is what throughput is about.
    const bot = (await call(`/api/workspaces/${ws}/bots`, {
      method: "POST",
      json: {
        handle: "feeder",
        name: "Feeder",
        visibility: "workspace",
        spec: { persona: "You feed things.", triggers: [], tools: [] },
      },
    })) as { body: { id: string } };
    const given = await call(`/api/work-items/${one.id}`, {
      method: "PATCH",
      json: { assignee: { type: "bot", id: bot.body.id } },
    });
    expect(given.status).toBe(200);
    await finish(one.id);
    await finish(two.id);

    const burndown = await call(`/api/cycles/${cycle.id}/burndown`);
    expect(burndown.status).toBe(200);
    const chart = burndown.body as {
      scope: number;
      scope_estimate: number;
      done: number;
      days: { date: string; remaining: number; remaining_estimate: number; ideal: number }[];
      throughput: { date: string; by_agent: number; by_person: number }[];
    };
    expect(chart.scope).toBe(3);
    expect(chart.scope_estimate).toBe(10);
    expect(chart.done).toBe(2);
    // A line from the start of the cycle to now, ending on what is actually left. The first day
    // is empty because the line is what existed by then, and these items were made today — which
    // is the point of counting from the items rather than from a scope somebody typed in.
    expect(chart.days.length).toBe(8);
    expect(chart.days[0]?.remaining).toBe(0);
    expect(chart.days.at(-1)?.remaining).toBe(1);
    expect(chart.days.at(-1)?.remaining_estimate).toBe(5);
    // Halfway through the fortnight, an even pace would have half of it left.
    expect(chart.days.at(-1)?.ideal).toBe(1.5);
    // Who finished them: one was an agent's, one a person's, both today.
    const today = chart.throughput.at(-1);
    expect(today?.by_agent).toBe(1);
    expect(today?.by_person).toBe(1);

    // Closing hands back the burndown it ended on, and moves the unfinished work to Cycle 13 —
    // never to `done`, because a fortnight ending is not work being finished.
    const heard = hearItems();
    const closed = await call(`/api/cycles/${cycle.id}/close`, {
      method: "POST",
      json: { into: next.id },
    });
    expect(closed.status).toBe(200);
    const result = closed.body as {
      cycle: { status: string };
      carried_over: number;
      burndown: { scope: number; done: number; days: unknown[] };
    };
    expect(result.cycle.status).toBe("closed");
    expect(result.carried_over).toBe(1);
    expect(result.burndown.scope).toBe(3);
    expect(result.burndown.done).toBe(2);
    expect(result.burndown.days.length).toBeGreaterThan(1);

    const carried = (await call(`/api/work-items/${three.id}`)).body as Item;
    expect(carried.cycle_id).toBe(next.id);
    expect(carried.state).toBe("backlog");
    // And everybody else's board is told which item it was.
    expect(heard.stop()).toEqual([{ id: three.id, changes: ["cycle"] }]);
    // The finished ones stayed where they were finished.
    expect(((await call(`/api/work-items/${one.id}`)).body as Item).cycle_id).toBe(cycle.id);
    // Asked again, it says what it said when it closed, whatever has become of its items.
    await call(`/api/work-items/${two.id}`, { method: "PATCH", json: { cycle_id: null } });
    const later = await call(`/api/cycles/${cycle.id}/burndown`);
    expect(later.body as unknown).toEqual(result.burndown);
    // It is over: nothing is carried into it, and it does not close twice.
    for (const [from, into] of [
      [next.id, cycle.id],
      [cycle.id, next.id],
    ]) {
      const refused = await call(`/api/cycles/${from}/close`, { method: "POST", json: { into } });
      expect(refused.status).toBe(422);
    }
    // One that is opened again is counted from its items again.
    await call(`/api/cycles/${cycle.id}`, { method: "PATCH", json: { status: "active" } });
    const reopened = await call(`/api/cycles/${cycle.id}/burndown`);
    expect((reopened.body as { scope: number }).scope).toBe(1);
    // A closed cycle is closed by its own door, not by typing a status.
    expect(
      (await call(`/api/cycles/${next.id}`, { method: "PATCH", json: { status: "closed" } }))
        .status,
    ).toBe(422);
  }, 60_000);

  test("a burndown runs to today, at the pace of the whole cycle", async () => {
    const day = 86_400_000;
    const at = (days: number) => new Date(Date.now() + days * day);
    const cycleOf = async (json: Record<string, unknown>) =>
      (
        (await call(`/api/workspaces/${ws}/projects/${project}/cycles`, { method: "POST", json }))
          .body as { id: string }
      ).id;
    type Chart = { days: { date: string; ideal: number; done: number }[]; done: number };
    const chartOf = async (id: string) =>
      (await call(`/api/cycles/${id}/burndown`)).body as unknown as Chart;
    const today = new Date().toISOString().slice(0, 10);

    const fortnight = await cycleOf({
      name: "Fortnight",
      starts_at: at(-3).toISOString(),
      ends_at: at(11).toISOString(),
    });
    for (let n = 0; n < 14; n += 1) await add(`Twig ${n}`, { cycle_id: fortnight });
    const early = await chartOf(fortnight);
    expect(early.days.map((one) => one.ideal)).toEqual([14, 13, 12, 11]);

    // One with no dates starts when it was made, not when its oldest item was.
    const open = await cycleOf({ name: "Open ended" });
    const old = await add("An old twig", { cycle_id: open });
    await booted.db.db
      .update(schema.workItems)
      .set({ createdAt: at(-200) })
      .where(eq(schema.workItems.id, old.id));
    await finish(old.id);
    const chart = await chartOf(open);
    expect(chart.days).toEqual([expect.objectContaining({ date: today, done: 1 })]);
    // And a long one shows its last days, not its first.
    const long = await chartOf(await cycleOf({ name: "Long", starts_at: at(-200).toISOString() }));
    expect(long.days.at(-1)?.date).toBe(today);
    expect(long.days.length).toBeLessThanOrEqual(91);
  }, 60_000);

  test("a view somebody saved is the view they get back", async () => {
    const urgent = await add("The hawk is back", { priority: 1, labels: ["safety"] });
    await add("Sweep the seed husks", { priority: 4, labels: ["chores"] });
    const alsoUrgent = await add("Mend the roof", { priority: 1, labels: ["safety"] });

    const saved = await call(`/api/workspaces/${ws}/views`, {
      method: "POST",
      json: {
        name: "Urgent, oldest first",
        project_id: project,
        layout: "list",
        filters: { priorities: [1], labels: ["safety"], states: ["backlog"] },
        display: { orderBy: "created", direction: "asc", properties: ["state", "assignee"] },
        shared: true,
      },
    });
    expect(saved.status).toBe(201);
    const view = saved.body as { id: string; layout: string; filters: unknown; display: unknown };
    expect(view.layout).toBe("list");

    // Asking for the view gives back exactly what it is about, in the order it says.
    const got = await call(`/api/workspaces/${ws}/projects/${project}/work-items?view=${view.id}`);
    expect(got.status).toBe(200);
    const board = got.body as { items: Item[]; view: { id: string; layout: string } | null };
    expect(board.items.map((one) => one.id)).toEqual([urgent.id, alsoUrgent.id]);
    // And the view itself comes back with it, so the client draws the right layout.
    expect(board.view?.id).toBe(view.id);
    expect(board.view?.layout).toBe("list");

    // It is in the list of views this person can see, filters and display intact.
    const listed = await call(`/api/workspaces/${ws}/views?project=${project}`);
    const mine = (listed.body as { views: { id: string; filters: unknown; display: unknown }[] })
      .views;
    expect(mine.map((one) => one.id)).toEqual([view.id]);
    expect(mine[0]?.filters).toEqual({
      priorities: [1],
      labels: ["safety"],
      states: ["backlog"],
    });
    expect(mine[0]?.display).toEqual({
      orderBy: "created",
      direction: "asc",
      properties: ["state", "assignee"],
    });

    // What is asked for on top narrows it further: nothing the view leaves out comes back.
    const within = async (query: string) =>
      (
        (
          await call(
            `/api/workspaces/${ws}/projects/${project}/work-items?view=${view.id}&${query}`,
          )
        ).body as Items
      ).items.map((one) => one.title);
    expect(await within("state=done")).toEqual([]);
    expect(await within("label=chores")).toEqual([]);
    expect(await within("q=roof")).toEqual(["Mend the roof"]);

    // One item found by its name and saved as a view is still that item.
    const named = await call(`/api/workspaces/${ws}/views`, {
      method: "POST",
      json: { name: "The hawk", project_id: project, filters: { search: urgent.identifier } },
    });
    const found = await call(
      `/api/workspaces/${ws}/projects/${project}/work-items?view=${(named.body as Item).id}`,
    );
    expect((found.body as Items).items.map((one) => one.id)).toEqual([urgent.id]);

    // Changing the view changes what it is about, and nothing else.
    const changed = await call(`/api/views/${view.id}`, {
      method: "PATCH",
      json: { layout: "spreadsheet", filters: { priorities: [4] } },
    });
    expect(changed.status).toBe(200);
    const after = await call(
      `/api/workspaces/${ws}/projects/${project}/work-items?view=${view.id}`,
    );
    expect((after.body as { items: Item[] }).items.map((one) => one.title)).toEqual([
      "Sweep the seed husks",
    ]);

    // Somebody else's unshared view is not theirs to read.
    const hidden = await call(`/api/workspaces/${ws}/views`, {
      method: "POST",
      json: { name: "Just mine", project_id: project, shared: false },
    });
    expect(hidden.status).toBe(201);
    expect(
      (
        await call(`/api/views/${(hidden.body as { id: string }).id}`, {
          method: "DELETE",
        })
      ).status,
    ).toBe(204);
  }, 60_000);
});

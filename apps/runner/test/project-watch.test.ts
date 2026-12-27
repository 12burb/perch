import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PROJECT_FILES, type RunnerNotification } from "@perch/events";
import { createServices } from "../src/handlers.ts";
import { removeTree } from "./helpers/tmp.ts";

/** A change to a file Perch reads is heard of whoever made it, without asking (ADR-0216). */

const WS = "0190f2d0-0000-7000-8000-000000000001";
const PROJECT = "0190f2d0-0000-7000-8000-0000000000a1";
const ctx = { workspace_id: WS, user_id: "0190f2d0-0000-7000-8000-0000000000aa", cap: "test" };

const root = mkdtempSync(join(tmpdir(), "perch-watch-"));
afterAll(() => removeTree(root));

test("a project in use says which of the files Perch reads has changed, and says it again to a new api", async () => {
  const said: string[][] = [];
  const services = createServices({
    projects: { root, watchIntervalMs: 20 },
    notify: (one: RunnerNotification) => {
      if (one.method === "fs.changed" && one.params.project === PROJECT)
        said.push(one.params.paths);
    },
  });
  const next = async (count: number) => {
    const deadline = Date.now() + 10_000;
    while (said.length < count && Date.now() < deadline) await Bun.sleep(10);
    // And nothing more than that: a file that stays as it is is no news.
    await Bun.sleep(100);
    expect(said).toHaveLength(count);
    return said.at(-1);
  };
  try {
    const dir = join(root, WS, PROJECT);
    mkdirSync(join(dir, ".perch"), { recursive: true });
    await Bun.sleep(60);
    expect(said).toEqual([]);

    await services.handlers["fs.list"]?.({ ...ctx, project: PROJECT, path: "" });
    expect(await next(1)).toEqual([...PROJECT_FILES]);

    // As a command in a terminal does it, and git: nobody says anything.
    writeFileSync(join(dir, ".perch/project.json"), "{}");
    expect(await next(2)).toEqual([".perch/project.json"]);
    writeFileSync(join(dir, "other.txt"), "x");
    writeFileSync(join(dir, ".devcontainer.json"), "{}");
    expect(await next(3)).toEqual([".devcontainer.json"]);
    rmSync(join(dir, ".perch"), { recursive: true });
    expect(await next(4)).toEqual([".perch/project.json"]);

    services.watch.again();
    expect(await next(5)).toEqual([...PROJECT_FILES]);

    await services.handlers["project.remove"]?.({ ...ctx, project: PROJECT });
    await next(5);
  } finally {
    services.close();
  }
}, 30_000);

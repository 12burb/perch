import { type ChildProcess, spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, type Page } from "@playwright/test";

/**
 * The Vite dev server the preview specs watch, run as a project's own. A preview shows what runs in its
 * project's directory and nothing else on the machine (ADR-0209), so it is started there, the way
 * somebody's terminal in Perch would start it. The app it serves is `scripts/e2e-server.ts`'s, which is
 * the same one for every project.
 */
type Manifest = { projects: string; vite: { port: number; dir: string } };

/** Where this run's server put everything: no two runs on a machine share a directory. */
export function manifest(): Manifest {
  const path = process.env.E2E_MANIFEST ?? join(tmpdir(), "perch-e2e-manifest.json");
  return JSON.parse(readFileSync(path, "utf8")) as Manifest;
}

/** What a file of that app says. */
export function viteFile(path: string): string {
  return readFileSync(join(manifest().vite.dir, path), "utf8");
}

let running: ChildProcess | null = null;
// A spec that fails takes its worker along, and the port has to be free for the next one.
process.on("exit", () => running?.kill("SIGKILL"));

export async function stopVite(): Promise<void> {
  const child = running;
  running = null;
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const gone = new Promise<void>((done) => child.once("exit", () => done()));
  child.kill("SIGKILL");
  await gone;
}

/**
 * Serves the app from the directory of this project (its key or its id), in the workspace with this
 * slug, and waits until Perch has it as the project's.
 */
export async function serveVite(page: Page, slug: string, project: string): Promise<void> {
  await stopVite();
  const { projects, vite } = manifest();
  const ids = await page.evaluate(
    async (asked) => {
      const mine = (await (await fetch("/api/workspaces")).json()) as {
        workspaces: { id: string; slug: string }[];
      };
      const ws = mine.workspaces.find((one) => one.slug === asked.slug)?.id ?? "";
      const list = (await (await fetch(`/api/workspaces/${ws}/projects`)).json()) as {
        projects: { id: string; key: string }[];
      };
      const found = list.projects.find((one) => [one.key, one.id].includes(asked.project));
      return { ws, project: found?.id ?? "" };
    },
    { slug, project },
  );
  expect(ids.project, `no project ${project} in ${slug}`).not.toBe("");
  running = spawn("bun", [resolve(__dirname, "../apps/web/node_modules/.bin/vite"), vite.dir], {
    cwd: join(projects, ids.ws, ids.project),
    // Vite ends when its stdin does, so it is given one that stays open.
    stdio: ["pipe", "inherit", "inherit"],
    env: { ...process.env, VITE_CONFIG_NATIVE_IGNORE_WARNING: "true" },
  });
  const listed = () =>
    page.evaluate(
      async ({ ws, project, port }) => {
        const res = await fetch(`/api/workspaces/${ws}/projects/${project}/previews`);
        const { ports } = (await res.json()) as { ports: { port: number; runner_id: string }[] };
        return ports.some((one) => one.port === port && one.runner_id !== "");
      },
      { ...ids, port: vite.port },
    );
  await expect.poll(listed, { timeout: 60_000, message: "the project's preview is up" }).toBe(true);
}

import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInProcessRunner } from "@perch/runner";
import type { Booted } from "../src/boot.ts";
import { bootTestApp } from "../src/testing.ts";

/**
 * What a project's own files say is what Perch goes by, whoever changed them last (ADR-0216): a save in
 * the editor, an upload, a branch, or something on the runner that tells nobody.
 */

const ORIGIN = "http://localhost:3000";
let booted: Booted;
let projectsDir = "";
let cookie = "";
let ws = "";
/** The runner goes away before a postCreateCommand has ended. */
let away = false;

type Project = {
  id: string;
  status: string;
  status_message: string | null;
  config: { run?: Record<string, string>; background?: Record<string, unknown> };
  config_error: string | null;
  actions: { id: string }[];
  devcontainer: Record<string, unknown> | null;
};

async function call<T>(
  path: string,
  init: { method?: string; json?: unknown; form?: FormData } = {},
): Promise<{ status: number; body: T }> {
  const res = await booted.app.request(`${ORIGIN}${path}`, {
    method: init.method ?? "GET",
    headers: {
      origin: ORIGIN,
      cookie,
      ...(init.json === undefined ? {} : { "content-type": "application/json" }),
    },
    body: init.form ?? (init.json === undefined ? undefined : JSON.stringify(init.json)),
  });
  return { status: res.status, body: (res.status === 204 ? null : await res.json()) as T };
}

const read = async (id: string) =>
  (await call<Project>(`/api/workspaces/${ws}/projects/${id}`)).body;

async function until(id: string, done: (project: Project) => boolean): Promise<Project> {
  const deadline = Date.now() + 20_000;
  for (;;) {
    const project = await read(id);
    if (done(project)) return project;
    if (Date.now() > deadline) throw new Error(`still ${JSON.stringify(project)}`);
    await Bun.sleep(50);
  }
}

async function project(source: "empty" | "upload"): Promise<{ id: string; dir: string }> {
  const { body } = await call<Project>(`/api/workspaces/${ws}/projects`, {
    method: "POST",
    json: { name: `Nest ${crypto.randomUUID().slice(0, 8)}`, source },
  });
  await until(body.id, ({ status }) => status === "ready");
  return { id: body.id, dir: join(projectsDir, ws, body.id) };
}

const save = (id: string, path: string, content: unknown) =>
  call(`/api/workspaces/${ws}/projects/${id}/fs/write`, {
    method: "PUT",
    json: { path, content: typeof content === "string" ? content : JSON.stringify(content) },
  });

beforeAll(async () => {
  booted = await bootTestApp({});
  projectsDir = mkdtempSync(join(tmpdir(), "perch-config-"));
  const runner = createInProcessRunner({ projectsDir, watchIntervalMs: 50 });
  booted.runners.attach({
    ...runner,
    call: async (method, params, options) => {
      if (away && "postCreate" in params) throw new Error("the runner connection closed");
      return runner.call(method, params, options);
    },
  });
  const signedUp = await booted.app.request(`${ORIGIN}/api/auth/sign-up/email`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: ORIGIN },
    body: JSON.stringify({
      name: "Wren",
      email: "wren-config@perch.test",
      password: "correct horse battery staple",
    }),
  });
  cookie = signedUp.headers
    .getSetCookie()
    .map((one) => one.split(";")[0])
    .join("; ");
  ws = (await call<{ id: string }>("/api/workspaces", { method: "POST", json: { name: "Nest" } }))
    .body.id;
}, 60_000);

afterAll(async () => {
  await booted.close();
  rmSync(projectsDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

test("project.json saved in the editor holds from then on, and a broken one says what is wrong", async () => {
  const { id } = await project("empty");
  expect((await read(id)).actions).toEqual([]);
  expect((await save(id, ".perch/project.json", { run: { dev: "bun dev" } })).status).toBe(200);
  const saved = await read(id);
  expect(saved.config.run).toEqual({ dev: "bun dev" });
  expect(saved.actions.map((one) => one.id)).toEqual(["dev"]);

  await save(id, ".perch/project.json", "{ run: ");
  expect((await read(id)).config_error).toStartWith(".perch/project.json: ");
}, 60_000);

test("a change that nobody told the api of is found: a command on the runner, and another branch", async () => {
  const { id, dir } = await project("empty");
  const heard: string[] = [];
  const off = booted.bus.subscribe("project.updated", ({ payload }) => {
    if (payload.projectId === id) heard.push(...(payload.changes ?? []));
  });
  mkdirSync(join(dir, ".perch"));
  writeFileSync(join(dir, ".perch/project.json"), JSON.stringify({ run: { test: "bun test" } }));
  await until(id, ({ config }) => config.run?.test === "bun test");
  expect(heard).toEqual(["config"]);

  await call(`/api/workspaces/${ws}/projects/${id}/git/commit`, {
    method: "POST",
    json: { message: "a project of its own" },
  });
  heard.length = 0;
  const git = `/api/workspaces/${ws}/projects/${id}/git/branches`;
  expect((await call(git, { method: "POST", json: { name: "next", create: true } })).status).toBe(
    200,
  );
  // Everybody's checkout is on it now, so whoever has the project open hears of it.
  expect(heard).toEqual(["files"]);
  await save(id, ".perch/project.json", { run: { test: "bun test --bail" } });
  await call(`/api/workspaces/${ws}/projects/${id}/git/commit`, {
    method: "POST",
    json: { message: "another test" },
  });
  expect((await call(git, { method: "POST", json: { name: "main" } })).status).toBe(200);
  await until(id, ({ config }) => config.run?.test === "bun test");
  off();
}, 60_000);

test("what may run with nobody asked is widened by a person only, and narrowed by anybody", async () => {
  const { id, dir } = await project("empty");
  const file = join(dir, ".perch/project.json");
  await save(id, ".perch/project.json", { background: { unattended: ["Read *"] } });
  expect((await read(id)).config.background).toEqual({ unattended: ["Read *"] });

  const wider = { unattended: ["Read *", "Bash *"], testLoop: { attempts: 1 }, autoSettle: true };
  writeFileSync(file, JSON.stringify({ background: wider, run: { test: "true" } }));
  const held = await until(id, ({ config }) => config.run?.test === "true");
  expect(held.config.background).toEqual({ unattended: ["Read *"], autoSettle: true });
  expect(held.config_error).toContain("Bash *, testLoop");

  const reload = `/api/workspaces/${ws}/projects/${id}/config/reload`;
  const asked = await call<Project>(reload, { method: "POST" });
  expect(asked.body.config.background).toEqual(wider);
  expect(asked.body.config_error).toBeNull();

  writeFileSync(file, JSON.stringify({ background: { unattended: ["Bash *"] } }));
  const narrower = await until(id, ({ config }) => config.run === undefined);
  expect(narrower.config.background).toEqual({ unattended: ["Bash *"] });
  expect(narrower.config_error).toBeNull();
}, 60_000);

test("an uploaded project's postCreateCommand runs after the upload that brings it, and a failure is said", async () => {
  const { id, dir } = await project("upload");
  const upload = async (files: Record<string, string>) => {
    const form = new FormData();
    for (const [path, text] of Object.entries(files)) form.append("file", new File([text], path));
    const at = `/api/workspaces/${ws}/projects/${id}/files`;
    expect((await call(at, { method: "POST", form })).status).toBe(200);
  };
  await upload({
    "name.txt": "wren",
    ".perch/project.json": JSON.stringify({ run: { dev: "bun dev" } }),
    ".devcontainer.json": JSON.stringify({ postCreateCommand: "cat name.txt >> made.txt" }),
  });
  const now = await read(id);
  expect(now.actions.map((one) => one.id)).toEqual(["dev"]);
  expect(now.devcontainer).toEqual({ postCreateCommand: "cat name.txt >> made.txt" });
  const made = () => readFileSync(join(dir, "made.txt"), "utf8").trim();
  const deadline = Date.now() + 20_000;
  while (!(await Bun.file(join(dir, "made.txt")).exists()) && Date.now() < deadline) {
    await Bun.sleep(20);
  }
  // Once: neither what the runner says of the file nor another upload runs it again.
  await upload({ "other.txt": "x" });
  await Bun.sleep(500);
  expect(made()).toBe("wren");

  await upload({ ".devcontainer.json": JSON.stringify({ postCreateCommand: "exit 3" }) });
  const failed = await until(id, ({ status_message }) => status_message !== null);
  expect(failed.status_message).toBe("postCreateCommand exited 3");
  expect(failed.status).toBe("ready");

  away = true;
  await upload({ ".devcontainer.json": JSON.stringify({ postCreateCommand: "true" }) });
  await until(id, ({ status_message }) => status_message !== failed.status_message);
  expect((await read(id)).status_message).toBe(
    "postCreateCommand did not finish: the runner connection closed",
  );
  away = false;
}, 60_000);

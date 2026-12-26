#!/usr/bin/env bun
/**
 * The one-container smoke (ADR-0195): against a running `docker run … ghcr.io/12burb/perch`, a
 * stranger finishes the wizard, signs in, starts a starter project and types into a terminal in it.
 * The project's preview says Perch has left its port free, which on one machine is not a given, and
 * that the image's second port is published: previews are served there and never on the first
 * (ADR-0197). The terminal is what says the container is put together right: which user it is, whose home, what a
 * project's commands inherit, and that the agent CLIs are there.
 *
 * With `--again`, against the same volume after the container was stopped or killed: the admin
 * signs in and the project is still there.
 *
 * Usage: bun scripts/container-smoke.ts http://localhost:7372 [--again]
 */

const base = (process.argv[2] ?? "http://localhost:7372").replace(/\/$/, "");
const again = process.argv.includes("--again");
const admin = { email: "admin@example.test", password: "correct horse battery staple" };

async function call<T>(path: string, options: { cookie?: string; body?: unknown } = {}) {
  const res = await fetch(`${base}${path}`, {
    method: options.body === undefined ? "GET" : "POST",
    headers: {
      origin: base,
      ...(options.cookie ? { cookie: options.cookie } : {}),
      ...(options.body === undefined ? {} : { "content-type": "application/json" }),
    },
    ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
  });
  if (!res.ok) throw new Error(`${path}: ${res.status} ${await res.text()}`);
  return { data: (await res.json()) as T, res };
}

const instance = (await call<{ setup_complete: boolean; mode: string }>("/api/instance")).data;
if (instance.mode !== "laptop") throw new Error(`expected laptop mode, got ${instance.mode}`);
if (instance.setup_complete !== again) {
  throw new Error(again ? "the volume forgot the instance" : "expected a fresh instance");
}
if (!again) {
  await call("/api/setup", {
    body: {
      admin: { name: "Smoke Admin", ...admin },
      workspace: { name: "Smoke" },
      public_url: base,
      telemetry: false,
    },
  });
}

const signIn = await call("/api/auth/sign-in/email", { body: admin });
const cookie = signIn.res.headers
  .getSetCookie()
  .map((one) => one.split(";")[0] ?? "")
  .join("; ");
const { workspaces } = (
  await call<{ workspaces: Array<{ id: string }> }>("/api/workspaces", { cookie })
).data;
const workspace = workspaces[0]?.id;
if (!workspace) throw new Error("the admin has no workspace");
const projects = `/api/workspaces/${workspace}/projects`;

if (again) {
  const listed = (await call<{ projects: Array<{ name: string }> }>(projects, { cookie })).data;
  if (!listed.projects.some((one) => one.name === "Smoke project")) {
    throw new Error(`the project is gone: ${JSON.stringify(listed)}`);
  }
  console.log("container smoke: the volume still has the admin, the workspace and the project");
  process.exit(0);
}

const page = await (await fetch(`${base}/`)).text();
if (!page.includes('<div id="root">')) throw new Error("the web app is not served");

type Project = { id: string; status: string };
let project = (
  await call<Project>(`${projects}/template`, {
    cookie,
    body: { name: "Smoke project", template: "bun-api" },
  })
).data;
for (let waited = 0; project.status !== "ready"; waited += 1) {
  if (waited > 60 || project.status === "failed") {
    throw new Error(`the project is ${project.status}`);
  }
  await Bun.sleep(1_000);
  project = (await call<Project>(`${projects}/${project.id}`, { cookie })).data;
}

// The Start button, and what it started: the project's own answer, not Perch's.
const previews = `${projects}/${project.id}/previews`;
type Served = { running: boolean; serving: boolean; log: string };
let served = (await call<Served>(`${previews}/start`, { cookie, body: {} })).data;
for (let waited = 0; !(served.running && served.serving); waited += 1) {
  if (waited > 30) throw new Error(`the dev server did not start: ${JSON.stringify(served)}`);
  await Bun.sleep(1_000);
  served = (await call<Served>(`${previews}/start`, { cookie, body: {} })).data;
}
type Listed = { ports: Array<{ url: string | null; configured: boolean }> };
const { ports } = (await call<Listed>(previews, { cookie })).data;
const address = ports.find((one) => one.configured)?.url ?? "";
if (!address || new URL(address).origin === new URL(base).origin) {
  throw new Error(`the preview has no address of its own: ${address || "none"}`);
}
const preview = await (await fetch(address, { headers: { cookie } })).text();
if (!preview.includes("<title>Bun API</title>"))
  throw new Error(`the preview is not the project's: ${preview}`);

// The two ports are two origins, and each keeps to its own: no preview beside Perch, where a page
// could act as whoever looks at it, and no Perch beside the previews.
const onPerch = `${base}${new URL(address).pathname}`;
const fetched = await fetch(onPerch, { headers: { cookie, "sec-fetch-mode": "cors" } });
if (fetched.status !== 403) throw new Error(`Perch's own port served a preview: ${fetched.status}`);
const opened = await fetch(onPerch, { headers: { cookie }, redirect: "manual" });
if (opened.status !== 302 || opened.headers.get("location") !== address) {
  throw new Error(`Perch's own port did not send a preview on: ${opened.status}`);
}
const beside = await fetch(`${new URL(address).origin}/api/me`, { headers: { cookie } });
if (beside.status !== 404) throw new Error(`the preview port answers /api/me: ${beside.status}`);

// What a project's commands see. The words are built by the shell, so the echo of what was typed
// is not taken for the answer.
const probe = [
  'echo "uid"=$(id -u) "home"=$HOME "data"=[$PERCH_DATA_DIR] "port"=[$PORT] "node_env"=[$NODE_ENV]',
  'for c in codex claude gemini opencode hermes git rg tmux uv node bun; do command -v $c >/dev/null || echo "missing"-$c; done',
  // Where ssh-keygen puts a key: the account's home, not HOME, and in the volume.
  'echo "account"=$(getent passwd 1000 | cut -d: -f6)',
  'echo "container"-$((40 + 2))',
].join("; ");
const said = await new Promise<string>((resolve, reject) => {
  const url = `${base.replace(/^http/, "ws")}${projects}/${project.id}/terminal?cols=200&rows=50`;
  const socket = new WebSocket(url, {
    headers: { cookie, origin: base },
  } as unknown as string[]);
  let output = "";
  const timer = setTimeout(() => reject(new Error(`no answer from the shell: ${output}`)), 60_000);
  socket.onerror = () => reject(new Error("the terminal's socket failed"));
  socket.onmessage = (event) => {
    const frame = JSON.parse(String(event.data)) as { t: string; d?: string };
    if (frame.t === "open") socket.send(JSON.stringify({ t: "i", d: `${probe}\r` }));
    if (frame.t === "o") output += frame.d ?? "";
    if (frame.t === "e") reject(new Error(`the terminal did not open: ${String(event.data)}`));
    if (!output.includes("container-42")) return;
    clearTimeout(timer);
    socket.close();
    resolve(output);
  };
});
for (const expected of [
  "uid=1000",
  "home=/data/homes/",
  "data=[]",
  "port=[]",
  "node_env=[]",
  "account=/data/home",
]) {
  if (!said.includes(expected)) throw new Error(`the shell did not say ${expected}: ${said}`);
}
const missing = said.match(/missing-\w+/g);
if (missing) throw new Error(`the shell has no ${missing.join(", ")}`);

// Guessing a password stops being answered: others may be able to reach this one (ADR-0195).
let refused = 0;
for (let guess = 0; guess < 6; guess += 1) {
  const res = await fetch(`${base}/api/auth/sign-in/email`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: base },
    body: JSON.stringify({ email: admin.email, password: `not the password ${guess}` }),
  });
  if (res.status === 429) refused += 1;
}
if (refused === 0) throw new Error("six wrong passwords in a row were all answered");

console.log(
  "container smoke: the wizard, sign-in, the web app, a project, its preview and a shell in it",
);
process.exit(0);

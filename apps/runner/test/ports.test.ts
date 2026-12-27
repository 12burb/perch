import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dialAddress, type RunnerNotification } from "@perch/events";
import { runnerPolicy } from "../src/policy.ts";
import {
  dedupe,
  listLinux,
  listPorts,
  PortTable,
  parseCwds,
  parseLsof,
  parseNetstat,
  parseProcesses,
  parseProcNetTcp,
  watchPorts,
} from "../src/ports.ts";
import { PreviewManager } from "../src/preview.ts";
import { removeTree } from "./helpers/tmp.ts";

/** Task 1.5: listening ports from the platform tables, and the watcher that reports changes. */

const WORKSPACE = "11111111-1111-4111-8111-111111111111";
const PROJECT = "22222222-2222-4222-8222-222222222222";
const FIXTURE = join(import.meta.dir, "fixtures", "dev-server.ts");

describe("ports (task 1.5)", () => {
  test("parses /proc/net/tcp listeners with pids from the socket inode map", () => {
    const text = `  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode
   0: 0100007F:1F90 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 12345 1 0000000000000000 100 0 0 10 0
   1: 00000000:0016 00000000:0000 0A 00000000:00000000 00:00000000 00000000     0        0 999 1 0000000000000000 100 0 0 10 0
   2: 0100007F:A3F4 0100007F:1F90 01 00000000:00000000 00:00000000 00000000  1000        0 555 1 0000000000000000 20 4 30 10 -1
   3: 0B00007F:9C41 00000000:0000 0A 00000000:00000000 00:00000000 00000000     0        0 777 1 0000000000000000 100 0 0 10 0
`;
    // The last is Docker's own resolver, which every container on a network has: nobody's server.
    expect(parseProcNetTcp(text, new Map([["12345", 4242]]))).toEqual([
      { port: 8080, pid: 4242, address: "127.0.0.1" },
      { port: 22, address: "0.0.0.0" },
    ]);
  });

  test("a server that starts to listen during the look is not one nobody knows", () => {
    // What nobody knows is let through to every project (`mayPreview`), so it has to be known or not
    // be there yet.
    for (const startsBefore of [1, 2]) {
      let looks = 0;
      const listens = () => ++looks >= startsBefore;
      const table = () =>
        listens() ? ["  sl\n   0: 0100007F:1F90 0:0 0A 0:0 0:0 0 1000 0 12345 1"] : [];
      const held = () => new Map(listens() ? [["12345", 4242]] : []) as Map<string, number>;
      expect(listLinux(table, held)).toEqual(
        startsBefore === 1 ? [{ port: 8080, pid: 4242, address: "127.0.0.1" }] : [],
      );
    }
  });

  test("and where each is bound, on IPv6 as well", () => {
    const line = (address: string) =>
      `   0: ${address}:1435 00000000000000000000000000000000:0000 0A 0:0 0:0 0 1000 0 7 1`;
    const text = [
      "  sl  local_address",
      line("00000000000000000000000001000000"),
      line("00000000000000000000000000000000"),
      line("0000000000000000FFFF00000100007F"),
      line("B80D0120000000000000000001000000"),
    ].join("\n");
    expect(parseProcNetTcp(text, new Map()).map((one) => one.address)).toEqual([
      "::1",
      "::",
      "127.0.0.1",
      "2001:db8::1",
    ]);
  });

  test("parses lsof and netstat output", () => {
    expect(parseLsof("p100\nn*:5173\np200\nn127.0.0.1:3000\nn[::1]:3000\n")).toEqual([
      { port: 5173, pid: 100, address: "*" },
      { port: 3000, pid: 200, address: "127.0.0.1" },
      { port: 3000, pid: 200, address: "::1" },
    ]);
    expect(
      parseNetstat(`
Active Connections

  Proto  Local Address          Foreign Address        State           PID
  TCP    0.0.0.0:135            0.0.0.0:0              LISTENING       1234
  TCP    127.0.0.1:5173         0.0.0.0:0              LISTENING       5678
  TCP    127.0.0.1:49152        127.0.0.1:5173         ESTABLISHED     5678
  TCP    [::1]:4321             [::]:0                 LISTENING       91
  UDP    0.0.0.0:123            *:*                                    1234
`),
    ).toEqual([
      { port: 135, pid: 1234, address: "0.0.0.0" },
      { port: 5173, pid: 5678, address: "127.0.0.1" },
      { port: 4321, pid: 91, address: "::1" },
    ]);
  });

  test("a port bound more than once is reached where the most can reach it", () => {
    const at = (...addresses: string[]) =>
      dedupe(addresses.map((address) => ({ port: 80, pid: 1, address })))[0]?.address;
    expect(at("::1", "127.0.0.1")).toBe("127.0.0.1");
    expect(at("127.0.0.1", "172.18.0.4")).toBe("172.18.0.4");
    expect(at("::1", "::", "127.0.0.1")).toBe("::");
    // And a project's own comes before whatever else has the number, on another address.
    const owner = { workspace_id: WORKSPACE, project: PROJECT };
    expect(
      dedupe([
        { port: 80, pid: 1, address: "0.0.0.0", owner: null },
        { port: 80, pid: 2, address: "::1", owner },
      ]),
    ).toEqual([{ port: 80, pid: 2, address: "::1", owner }]);
    expect(["0.0.0.0", "::", "*", undefined, "127.0.0.1"].map(dialAddress)).toEqual(
      Array(5).fill("127.0.0.1"),
    );
    expect(["::1", "127.0.0.2", "172.18.0.4"].map(dialAddress)).toEqual([
      "::1",
      "127.0.0.2",
      "172.18.0.4",
    ]);
  });

  test("what macOS says of a process and its directory", () => {
    const engine = "/Applications/Docker.app/Contents/MacOS/com.docker.backend";
    expect(
      parseProcesses(`    1     0 /sbin/launchd\n  200     1 ${engine}\n  345   200 (node)\n`),
    ).toEqual(
      new Map([
        [1, { parent: 0, name: "launchd" }],
        [200, { parent: 1, name: "com.docker.backend" }],
        [345, { parent: 200, name: "(node)" }],
      ]),
    );
    expect(parseCwds("p200\nfcwd\nn/Users/wren/projects/a b\np345\nfcwd\nn/\n")).toEqual(
      new Map([
        [200, "/Users/wren/projects/a b"],
        [345, "/"],
      ]),
    );
  });

  test("dedupe keeps one entry per port, ascending, preferring a known pid", () => {
    expect(
      dedupe([{ port: 80 }, { port: 22, pid: 5 }, { port: 80, pid: 9 }, { port: 80, pid: 7 }]),
    ).toEqual([
      { port: 22, pid: 5 },
      { port: 80, pid: 7 },
    ]);
  });

  test("listPorts sees a port this process opens", async () => {
    const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("ok") });
    try {
      const ports = await listPorts();
      const mine = ports.find((p) => p.port === server.port);
      expect(mine, JSON.stringify(ports)).toBeDefined();
      if (process.platform === "linux") expect(mine?.pid).toBe(process.pid);
    } finally {
      server.stop(true);
    }
  });

  test("watchPorts reports the list on the first look, then whenever it changes, and stops", async () => {
    const lists = [
      [{ port: 3000 }],
      [{ port: 3000 }],
      [{ port: 3000 }, { port: 5173, pid: 1 }],
      [],
    ];
    let calls = 0;
    const seen: RunnerNotification[] = [];
    const stop = watchPorts((n) => seen.push(n), {
      intervalMs: 10,
      list: async () => lists[Math.min(calls++, lists.length - 1)] ?? [],
    });
    const deadline = Date.now() + 2_000;
    while (seen.length < 3 && Date.now() < deadline) await Bun.sleep(10);
    stop();
    expect(seen).toEqual([
      { method: "ports.changed", params: { ports: [{ port: 3000 }] } },
      { method: "ports.changed", params: { ports: [{ port: 3000 }, { port: 5173, pid: 1 }] } },
      { method: "ports.changed", params: { ports: [] } },
    ]);
    const after = calls;
    await Bun.sleep(40);
    expect(calls).toBe(after);
  });
});

/** Windows says nothing about where a process runs, and there the runner cannot tell. */
describe.skipIf(process.platform === "win32")("whose a port is (ADR-0209)", () => {
  const cleanup: (() => unknown)[] = [];
  afterEach(async () => {
    for (const one of cleanup.splice(0).reverse()) await one();
  });

  /** A runner's projects directory with one project in it. */
  function projects() {
    const root = mkdtempSync(join(tmpdir(), "perch-ports-"));
    cleanup.push(() => removeTree(root));
    const project = join(root, WORKSPACE, PROJECT);
    mkdirSync(project, { recursive: true });
    return { root, project };
  }

  /** A dev server in this directory, and the port it took. */
  async function serveIn(cwd: string, program = process.execPath): Promise<number> {
    mkdirSync(cwd, { recursive: true });
    const proc = Bun.spawn([program, FIXTURE, "--listen"], { cwd, stdout: "pipe" });
    cleanup.push(() => {
      proc.kill();
      return proc.exited;
    });
    const said = new TextDecoder().decode((await proc.stdout.getReader().read()).value);
    return Number(/port (\d+)/.exec(said)?.[1]);
  }

  const mine = { workspace_id: WORKSPACE, project: PROJECT };

  test("a project's: whatever runs in its directory, or in one of its worktrees", async () => {
    const { root, project } = projects();
    // The runner may know the directory by another name than the system does.
    const link = `${root}-link`;
    symlinkSync(root, link);
    cleanup.push(() => removeTree(link));
    const table = new PortTable({ root: link });
    for (const dir of [project, join(project, "apps/web"), `${project}.worktrees/a-branch`]) {
      const port = await serveIn(dir);
      expect(await table.find(port), dir).toMatchObject({
        port,
        address: "127.0.0.1",
        owner: mine,
      });
      expect(await table.forPreview({ port, ...mine })).toMatchObject({ port });
      const others = [
        { workspace_id: crypto.randomUUID() },
        { workspace_id: WORKSPACE, project: crypto.randomUUID() },
      ];
      for (const other of others) {
        await expect(table.forPreview({ port, ...other })).rejects.toThrow(
          `on port ${port} is not`,
        );
      }
    }
  }, 30_000);

  test("nobody's: anything else on the machine, a project's neighbour and an agent's server", async () => {
    const { root, project } = projects();
    let engines: number[] = [];
    const table = new PortTable({ root, engines: () => engines });
    for (const dir of [tmpdir(), root, join(root, ".previews"), join(root, WORKSPACE)]) {
      const port = await serveIn(dir);
      expect(await table.find(port), dir).toMatchObject({ port, owner: null });
      await expect(table.forPreview({ port, workspace_id: WORKSPACE })).rejects.toThrow("is not");
    }
    engines = [await serveIn(project)];
    expect(await table.find(engines[0] ?? 0)).toMatchObject({ owner: null });
    // A port nothing is on is nothing to refuse: whoever asks finds out by dialling it.
    expect(await table.forPreview({ port: 1, workspace_id: WORKSPACE })).toBeUndefined();
  }, 30_000);

  test("a container's port is held by its engine, which does not say whose it is", async () => {
    const { root, project } = projects();
    const table = new PortTable({ root });
    for (const name of ["docker-proxy", "com.docker.backend"]) {
      const engine = join(root, name);
      symlinkSync(process.execPath, engine);
      const port = await serveIn(tmpdir(), engine);
      for (const found of [await table.find(port), await table.forPreview({ port, ...mine })]) {
        expect(found, name).toMatchObject({ port });
        expect(typeof found?.pid, name).toBe("number");
        expect(found, name).not.toHaveProperty("owner");
      }
      // Unless it was started for one container, where that project is.
      expect(await table.find(await serveIn(project, engine)), name).toMatchObject({ owner: mine });
    }
  }, 30_000);

  test("what Start started is the project's, wherever it went from there", async () => {
    const { root } = projects();
    const previews = new PreviewManager({ root, policy: runnerPolicy(), stopGraceMs: 500 });
    cleanup.push(() => previews.closeAll());
    const table = new PortTable({ root, started: () => previews.started() });
    const run = { ...mine, user_id: "someone", cap: "cap" };
    await previews.start({
      ...run,
      command: `cd / && "${process.execPath}" "${FIXTURE}" --listen`,
    });
    let port = 0;
    for (const stop = Date.now() + 10_000; !port && Date.now() < stop; await Bun.sleep(50)) {
      port = Number(/port (\d+)/.exec((await previews.status(run)).log)?.[1] ?? 0);
    }
    expect(await table.find(port)).toMatchObject({ port, owner: mine });
  }, 30_000);
});

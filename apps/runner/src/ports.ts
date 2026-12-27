/**
 * ports.list and ports.changed (spec §7.6, §5.6 "auto-detect ports", task 1.5): the TCP ports a
 * machine is listening on, from /proc on Linux (pids for the runner's own processes), lsof on macOS,
 * netstat on Windows; a poller notifies the api when the set changes.
 */
import { readdirSync, readFileSync, readlinkSync } from "node:fs";
import { platform } from "node:os";
import { basename, relative, sep } from "node:path";
import {
  isLoopbackAddress,
  JSON_RPC_ERRORS,
  type ListeningPort,
  mayPreview,
  type PortOwner,
  type RunnerNotification,
  RunnerRpcError,
} from "@perch/events";
import { childEnv } from "./env.ts";
import { asProcessFs, asUser, isolation } from "./identity.ts";
import { realish } from "./paths.ts";

export type { ListeningPort } from "@perch/events";

/** inode → pid for processes whose /proc/<pid>/fd is readable: the runner's own user's, and members'. */
function socketOwners(): Map<string, number> {
  const owners = new Map<string, number>();
  let pids: string[];
  try {
    pids = readdirSync("/proc").filter((name) => /^\d+$/.test(name));
  } catch {
    return owners;
  }
  for (const pid of pids) {
    try {
      asProcessFs(pid, () => {
        for (const fd of readdirSync(`/proc/${pid}/fd`)) {
          try {
            const target = readlinkSync(`/proc/${pid}/fd/${fd}`);
            const match = /^socket:\[(\d+)\]$/.exec(target);
            if (match?.[1]) owners.set(match[1], Number(pid));
          } catch {
            // closed meanwhile
          }
        }
      });
    } catch {
      // gone or unreadable
    }
  }
  return owners;
}

const LISTEN = "0A";
/** 127.0.0.11 as the kernel prints it: Docker's own resolver, in every container on a network. */
const DOCKER_DNS = "0B00007F";

/** An address as the kernel's table has it: 32 bits at a time, each of them back to front. */
function addressOf(hex: string): string | undefined {
  const bytes = (hex.match(/.{8}/g) ?? []).flatMap((word) =>
    (word.match(/../g) ?? []).map((pair) => Number.parseInt(pair, 16)).reverse(),
  );
  if (bytes.length === 4) return bytes.join(".");
  if (bytes.length !== 16) return undefined;
  // One of the older kind in the clothes of the newer.
  if (bytes.slice(0, 12).join() === "0,0,0,0,0,0,0,0,0,0,255,255") return bytes.slice(12).join(".");
  const groups = Array.from({ length: 8 }, (_, at) =>
    (((bytes[at * 2] ?? 0) << 8) | (bytes[at * 2 + 1] ?? 0)).toString(16),
  );
  return new URL(`http://[${groups.join(":")}]`).hostname.slice(1, -1);
}

/** The two halves of `127.0.0.1:3000`, `[::1]:3000` and `*:3000`. */
function split(local: string): { address: string; port: number } {
  const colon = local.lastIndexOf(":");
  return {
    address: local.slice(0, Math.max(0, colon)).replace(/^\[|\]$/g, ""),
    port: Number(local.slice(colon + 1)),
  };
}

function entry(port: number, pid: number | undefined, address: string | undefined): ListeningPort {
  return { port, ...(pid === undefined ? {} : { pid }), ...(address ? { address } : {}) };
}

export function parseProcNetTcp(text: string, owners: Map<string, number>): ListeningPort[] {
  const out: ListeningPort[] = [];
  for (const line of text.split("\n").slice(1)) {
    const cols = line.trim().split(/\s+/);
    const local = cols[1];
    const state = cols[3];
    const inode = cols[9];
    if (!local || state !== LISTEN || local.startsWith(`${DOCKER_DNS}:`)) continue;
    const port = Number.parseInt(local.slice(local.lastIndexOf(":") + 1), 16);
    if (!port) continue;
    const address = addressOf(local.slice(0, local.lastIndexOf(":")));
    out.push(entry(port, inode ? owners.get(inode) : undefined, address));
  }
  return out;
}

function socketTables(): string[] {
  return ["/proc/net/tcp", "/proc/net/tcp6"].flatMap((file) => {
    try {
      return [readFileSync(file, "utf8")];
    } catch {
      // no such table on this kernel
      return [];
    }
  });
}

/** `tables` and `owners` are how the machine is looked at. */
export function listLinux(tables = socketTables, owners = socketOwners): ListeningPort[] {
  const listening = tables();
  const held = owners();
  return listening.flatMap((table) => parseProcNetTcp(table, held));
}

export function parseLsof(text: string): ListeningPort[] {
  const out: ListeningPort[] = [];
  let pid: number | undefined;
  for (const line of text.split("\n")) {
    if (line.startsWith("p")) pid = Number(line.slice(1));
    else if (line.startsWith("n")) {
      const { port, address } = split(line.slice(1));
      if (port) out.push(entry(port, pid, address));
    }
  }
  return out;
}

function listDarwin(): ListeningPort[] {
  const proc = Bun.spawnSync(["lsof", "-nP", "-iTCP", "-sTCP:LISTEN", "-F", "pn"], {
    env: childEnv(),
  });
  return proc.exitCode === 0 ? parseLsof(proc.stdout.toString()) : [];
}

export function parseNetstat(text: string): ListeningPort[] {
  const out: ListeningPort[] = [];
  for (const line of text.split("\n")) {
    const cols = line.trim().split(/\s+/);
    if (cols[0] !== "TCP" || cols[3] !== "LISTENING") continue;
    const { port, address } = split(cols[1] ?? "");
    const pid = Number(cols[4]);
    if (port) out.push(entry(port, Number.isFinite(pid) && pid > 0 ? pid : undefined, address));
  }
  return out;
}

function listWindows(): ListeningPort[] {
  // Of every protocol: asked for `tcp` it leaves out what listens on IPv6, which on Windows is where
  // `localhost` often is.
  const proc = Bun.spawnSync(["netstat", "-ano"], { env: childEnv() });
  return proc.exitCode === 0 ? parseNetstat(proc.stdout.toString()) : [];
}

/** How many can reach it: everybody, this machine's network, this machine; `::1` comes last. */
function width({ address }: ListeningPort): number {
  if (address === undefined) return -1;
  if (address === "0.0.0.0" || address === "::" || address === "*") return 4;
  if (!isLoopbackAddress(address)) return 3;
  return address === "127.0.0.1" ? 2 : address === "::1" ? 0 : 1;
}

/**
 * Two listeners can share a port, on two addresses. The one that speaks for it is a project's before
 * anything else, then one whose process is known, then the one the most can reach.
 */
function before(a: ListeningPort, b: ListeningPort): boolean {
  if (Boolean(a.owner) !== Boolean(b.owner)) return Boolean(a.owner);
  if ((a.pid === undefined) !== (b.pid === undefined)) return a.pid !== undefined;
  if (width(a) !== width(b)) return width(a) > width(b);
  return (a.pid ?? 0) < (b.pid ?? 0);
}

/** One entry per port, ascending. */
export function dedupe(ports: ListeningPort[]): ListeningPort[] {
  const byPort = new Map<number, ListeningPort>();
  for (const one of ports) {
    const seen = byPort.get(one.port);
    if (!seen || before(one, seen)) byPort.set(one.port, one);
  }
  return [...byPort.values()].sort((a, b) => a.port - b.port);
}

function listeners(): ListeningPort[] {
  switch (platform()) {
    case "linux":
      return listLinux();
    case "darwin":
      return listDarwin();
    case "win32":
      return listWindows();
    default:
      return [];
  }
}

export async function listPorts(): Promise<ListeningPort[]> {
  return dedupe(listeners());
}

/** What a machine says of a process; undefined where it does not. */
type Processes = {
  cwd(pid: number): string | undefined;
  parent(pid: number): number | undefined;
  /** What it was started as, without its directory. */
  name(pid: number): string | undefined;
};

const linuxProcesses: Processes = {
  cwd(pid) {
    try {
      return asProcessFs(pid, () => readlinkSync(`/proc/${pid}/cwd`));
    } catch {
      return undefined;
    }
  },
  parent(pid) {
    try {
      // The name of a process may have anything in it; what follows the last `)` is fields.
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      return Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]) || undefined;
    } catch {
      return undefined;
    }
  },
  name(pid) {
    try {
      return readFileSync(`/proc/${pid}/comm`, "utf8").trim();
    } catch {
      return undefined;
    }
  },
};

/** `ps -axo pid=,ppid=,comm=`: whose child each process is, and what it was started as. */
export function parseProcesses(text: string): Map<number, { parent: number; name: string }> {
  const processes = new Map<number, { parent: number; name: string }>();
  for (const line of text.split("\n")) {
    const [, pid, parent, path = ""] = /^\s*(\d+)\s+(\d+)\s*(.*)$/.exec(line) ?? [];
    if (pid) processes.set(Number(pid), { parent: Number(parent), name: basename(path.trim()) });
  }
  return processes;
}

/** `lsof -d cwd -F pn`: the directory each process is in. */
export function parseCwds(text: string): Map<number, string> {
  const cwds = new Map<number, string>();
  let pid = 0;
  for (const line of text.split("\n")) {
    if (line.startsWith("p")) pid = Number(line.slice(1));
    else if (line.startsWith("n") && pid) cwds.set(pid, line.slice(1));
  }
  return cwds;
}

/** macOS has no /proc: all of it is asked once, about these processes and all above them. */
function darwinProcesses(pids: number[]): Processes {
  // `lsof` fails when one of them has gone meanwhile, and says what it knows of the others all the same.
  const said = (argv: string[]) => {
    const run = asUser(null, argv, childEnv());
    return Bun.spawnSync(run.argv, { env: run.env, stderr: "ignore" }).stdout.toString();
  };
  const processes = parseProcesses(said(["ps", "-axo", "pid=,ppid=,comm="]));
  const parent = (pid: number) => processes.get(pid)?.parent;
  const asked = new Set(pids.flatMap((pid) => lineage(pid, parent)));
  const cwds = parseCwds(said(["lsof", "-a", "-d", "cwd", "-p", [...asked].join(","), "-F", "pn"]));
  return { cwd: (pid) => cwds.get(pid), parent, name: (pid) => processes.get(pid)?.name };
}

/** A process and everything above it, as far as this one or the first of the machine. */
function lineage(pid: number, parent: (pid: number) => number | undefined): number[] {
  const out: number[] = [];
  for (let at: number | undefined = pid; at && at > 1 && at !== process.pid; at = parent(at)) {
    if (out.includes(at)) break;
    out.push(at);
  }
  return out;
}

/**
 * The processes in one of these directories or below. On a machine that is somebody's own only those
 * this runner started: an editor of theirs that is open there is not Perch's to end. Linux only; what
 * the others would say takes a look at every process there is.
 */
export function processesIn(dirs: readonly string[]): number[] {
  if (platform() !== "linux") return [];
  const roots = dirs.map(realish);
  const { cwd, parent } = linuxProcesses;
  const startedHere = (pid: number) => {
    for (let at = parent(pid), seen = 0; at && at > 1 && seen < 1_000; at = parent(at), seen++) {
      if (at === process.pid) return true;
    }
    return false;
  };
  return readdirSync("/proc")
    .filter((name) => /^\d+$/.test(name))
    .map(Number)
    .filter((pid) => {
      const at = pid === process.pid ? undefined : cwd(pid);
      const inside = roots.some((root) => at === root || at?.startsWith(`${root}/`));
      return inside && (isolation() !== null || startedHere(pid));
    });
}

/**
 * What listens on a machine for a dev server in a container: Docker's and Podman's proxies, and what
 * runs the containers on a Mac. Such a port is the engine's whichever project the container is of.
 */
const CONTAINER_ENGINE =
  /^(docker-proxy|com\.docker\..*|rootlesskit|rootlessport|slirp4netns|pasta(\.avx2)?|gvproxy|limactl|orbstack.*)$/i;

const UUID = "[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}";
/** `<workspace>/<project>`, or the directory its worktrees are in, and whatever is below. */
const PROJECT_DIR = new RegExp(`^(${UUID})/(${UUID})(?:\\.worktrees)?(?:/|$)`, "i");

export type PortTableOptions = {
  /** Where the projects are: `<root>/<workspace>/<project>`. */
  root: string;
  /** The dev servers Perch started itself, by the pid of what they were started as. */
  started?: () => Map<number, PortOwner>;
  /** Ports of the agents' own servers: in a project's directory, and nobody's page. */
  engines?: () => Iterable<number>;
};

/**
 * The listening ports, and whose they are (ADR-0209). A preview shows a project's dev server and
 * nothing else that happens to listen on the machine, and only the machine can tell the two apart: a
 * dev server is a process Perch started for the project, or one that runs in its directory, or under
 * one that does.
 */
export class PortTable {
  /**
   * Told once and good for as long as the process has the port, since looking takes a while; that the
   * machine does not say as well.
   */
  #owners = new Map<string, PortOwner | null | undefined>();
  #last: { at: number; ports: ListeningPort[] } | undefined;

  constructor(private readonly options: PortTableOptions) {}

  /** The table as it is now. */
  async look(): Promise<ListeningPort[]> {
    const ports = dedupe(this.#owned(listeners()));
    this.#last = { at: Date.now(), ports };
    return ports;
  }

  /**
   * One port, from a table that is a moment old at most. One that is not in it may have appeared
   * since, and is looked for: nothing gets by for being new.
   */
  async find(port: number): Promise<ListeningPort | undefined> {
    const last = this.#last && Date.now() - this.#last.at < 2_500 ? this.#last.ports : [];
    const known = last.find((one) => one.port === port);
    return known ?? (await this.look()).find((one) => one.port === port);
  }

  /** The port, for a preview of this workspace; refused when it is somebody else's. */
  async forPreview(params: {
    port: number;
    workspace_id: string;
    project?: string | undefined;
  }): Promise<ListeningPort | undefined> {
    const found = await this.find(params.port);
    const of = { workspaceId: params.workspace_id, project: params.project };
    if (found && !mayPreview(found, of)) {
      throw new RunnerRpcError(
        JSON_RPC_ERRORS.forbidden,
        `what is on port ${params.port} is not this ${params.project ? "project" : "workspace"}'s`,
      );
    }
    return found;
  }

  #owned(ports: ListeningPort[]): ListeningPort[] {
    const root = realish(this.options.root);
    const started = this.options.started?.() ?? new Map<number, PortOwner>();
    const engines = new Set(this.options.engines?.() ?? []);
    const owners = new Map<string, PortOwner | null | undefined>();
    const unknown = ports.flatMap(({ pid, port }) =>
      pid === undefined || this.#owners.has(`${pid}:${port}`) ? [] : [pid],
    );
    const processes =
      platform() === "linux"
        ? linuxProcesses
        : platform() === "darwin" && unknown.length > 0
          ? darwinProcesses(unknown)
          : undefined;
    const out = ports.map((one) => {
      // Which of its own ports are Perch's and no preview, the api knows (`RunnerRegistry.ownPorts`).
      if (one.pid === undefined || one.pid === process.pid) return one;
      const key = `${one.pid}:${one.port}`;
      const owner = engines.has(one.port)
        ? null
        : this.#owners.has(key)
          ? this.#owners.get(key)
          : processes && ownerOf(one.pid, processes, started, root);
      owners.set(key, owner);
      return owner === undefined ? one : { ...one, owner };
    });
    this.#owners = owners;
    return out;
  }
}

function ownerOf(
  pid: number,
  processes: Processes,
  started: Map<number, PortOwner>,
  root: string,
): PortOwner | null | undefined {
  const above = lineage(pid, processes.parent);
  for (const one of above) {
    const known = started.get(one);
    if (known) return known;
  }
  for (const one of above) {
    const cwd = processes.cwd(one);
    const [, workspace, project] =
      PROJECT_DIR.exec(cwd ? relative(root, cwd).split(sep).join("/") : "") ?? [];
    if (workspace && project) return { workspace_id: workspace, project };
  }
  // Somebody else's process, which this machine says nothing about, or one that speaks for another.
  const unsaid =
    processes.cwd(pid) === undefined || CONTAINER_ENGINE.test(processes.name(pid) ?? "");
  return unsaid ? undefined : null;
}

function key(ports: ListeningPort[]): string {
  return ports.map((p) => [p.port, p.pid, p.address, p.owner?.project ?? p.owner].join()).join(";");
}

/**
 * Polls the listening ports and emits ports.changed with the whole list: once on the first look (so
 * the api knows the state at connect) and then whenever it changes.
 */
export function watchPorts(
  emit: (notification: RunnerNotification) => void,
  options: { intervalMs?: number; list?: () => Promise<ListeningPort[]> } = {},
): () => void {
  const list = options.list ?? listPorts;
  let last: string | null = null;
  let stopped = false;
  const tick = async () => {
    if (stopped) return;
    try {
      const ports = await list();
      if (stopped) return;
      const now = key(ports);
      if (now !== last) emit({ method: "ports.changed", params: { ports } });
      last = now;
    } catch {
      // a transient failure to read the tables; try again next tick
    }
  };
  void tick();
  const timer = setInterval(() => void tick(), options.intervalMs ?? 2_000);
  timer.unref?.();
  return () => {
    stopped = true;
    clearInterval(timer);
  };
}

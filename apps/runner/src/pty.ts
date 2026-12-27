/**
 * Shells on a runner (spec §5.1 terminal, §7.6 pty.*, task 1.7, ADR-0073): one PTY per pty_id,
 * spawned through bun-pty (ADR-0029), inside tmux where the machine has it (`new-session -A` so
 * the same person in the same project gets the same session back, even across runner restarts)
 * and a plain login shell elsewhere. Each person and directory has a tmux server of their own
 * (`-L`): tmux copies the environment of whoever starts a server into it once, and every session
 * on that server starts from it, so one shared server gave the second person the first one's HOME,
 * PERCH_USER and project environment (ADR-0171). Output goes to the stream the api opens for the stream token;
 * a shell whose last stream closes stays alive for a grace period so a reload or a closed drawer
 * reattaches to it, scrollback replayed. A second tab on the same shell has a stream of its own: both
 * see it and both type in it, and its size is what the last of them asked for (ADR-0216). Somebody who
 * has left the workspace gets no such grace: `end` finishes every shell they have in it, tmux and all
 * (ADR-0199).
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { platform } from "node:os";
import { isAbsolute, join, resolve, sep } from "node:path";
import type { RunnerRequestParams, RunnerStream } from "@perch/events";
import { STREAM_OPEN_TIMEOUT_MS } from "@perch/events";
import type { IPty } from "bun-pty";
import { spawn } from "bun-pty";
import { childEnv } from "./env.ts";
import { descendantsOf, killTree } from "./exec.ts";
import { asUser, isolation } from "./identity.ts";
import type { Notify } from "./notify.ts";
import type { StreamOpener } from "./streams.ts";

export type PtyOptions = {
  /** The projects root; a relative cwd resolves inside it. */
  root: string;
  /** Where hosted homes live (/data/homes/<user>); a user's directory there becomes HOME. */
  homes?: string;
  /** How long a detached shell survives without a stream (default 10 min). */
  graceMs?: number;
  /** How much recent output a reattaching stream gets (default 64 KiB). */
  scrollbackBytes?: number;
  /** tmux when available (default), or never. */
  tmux?: boolean;
  /** The shell to run when tmux is not used (default: $SHELL, else sh / powershell). */
  shell?: string;
  notify?: Notify;
  streams?: StreamOpener;
};

type Shell = {
  id: string;
  pty: IPty;
  scrollback: string;
  /** Output not yet folded into scrollback (a query might be split across chunks). */
  carry: () => string;
  /** Who has it open, each with how to stop listening to them. */
  streams: Map<RunnerStream, () => void>;
  graceTimer: Timer | null;
  exited: boolean;
  exitCode: number | null;
  cwd: string;
  user: string;
  /** Whose it is and for which workspace, as the request's capability said rather than its text. */
  owner: { workspace: string; user: string };
};

let tmuxPath: string | null | undefined;
/** tmux, when the machine has it (never on Windows). */
export function tmux(): string | null {
  if (platform() === "win32") return null;
  if (tmuxPath === undefined) tmuxPath = Bun.which("tmux");
  return tmuxPath;
}

/** The tmux server and session for a person in a directory: stable, so a reattach finds it. */
export function tmuxSessionName(user: string, cwd: string): string {
  return `perch-${createHash("sha1").update(`${user}\n${cwd}`).digest("hex").slice(0, 12)}`;
}

function defaultShell(): string {
  if (platform() === "win32") return process.env.COMSPEC ?? "powershell.exe";
  return process.env.SHELL || "/bin/sh";
}

export function shellCommand(
  options: Pick<PtyOptions, "tmux" | "shell">,
  cwd: string,
  user: string,
  size: { cols: number; rows: number },
): { file: string; args: string[] } {
  const bin = options.tmux === false ? null : tmux();
  if (bin) {
    const name = tmuxSessionName(user, cwd);
    return {
      file: bin,
      args: [
        // A server of its own, so the session's shell starts from this person's environment.
        "-L",
        name,
        "-u",
        "new-session",
        "-A",
        "-s",
        name,
        "-x",
        String(size.cols),
        "-y",
        String(size.rows),
        "-c",
        cwd,
        // Perch draws its own chrome; tmux's status line (black on green) fails contrast checks.
        ";",
        "set-option",
        "status",
        "off",
      ],
    };
  }
  const file = options.shell ?? defaultShell();
  return { file, args: platform() === "win32" ? [] : ["-l"] };
}

/**
 * Terminal queries the shell (or tmux) sent the terminal once: replaying them would make xterm answer
 * again, and the answers would land in the shell as keystrokes. Device attributes (DA1/DA2/DA3),
 * cursor and status reports (DSR), XTVERSION, mode queries (DECRQM), XTGETTCAP, kitty keyboard
 * queries, and OSC colour queries are dropped from the scrollback; everything else stays.
 */
const TERMINAL_QUERIES =
  // biome-ignore lint/suspicious/noControlCharactersInRegex: these are terminal escape sequences
  /\u001b\[(?:\??[0-9;]*)?[cn]|\u001b\[[>=](?:[0-9;]*)?c|\u001b\[>[0-9;]*q|\u001b\[\?[0-9;]*\$p|\u001b\[\?u|\u001bP\+q[^\u001b]*\u001b\\|\u001b\](?:4;\d+;\?|1[0-9];\?)[^\u0007\u001b]*(?:\u0007|\u001b\\)/g;

export function stripTerminalQueries(text: string): string {
  return text.replace(TERMINAL_QUERIES, "");
}

/**
 * How many tmux servers have work in them: something started from a shell that is still running,
 * whether or not anybody has the terminal open (ADR-0205). A shell at its prompt is not work.
 */
export function tmuxServersAtWork(proc = "/proc"): number {
  const children = new Map<number, number[]>();
  const servers: number[] = [];
  let pids: string[];
  try {
    pids = readdirSync(proc).filter((name) => /^\d+$/.test(name));
  } catch {
    // No /proc here: a hosted runner is a Linux container, and nothing else is stopped for idling.
    return 0;
  }
  for (const pid of pids) {
    let stat: string;
    try {
      stat = readFileSync(join(proc, pid, "stat"), "utf8");
    } catch {
      continue;
    }
    // `pid (name) state ppid …`, and a name may have brackets and spaces of its own.
    const end = stat.lastIndexOf(")");
    const parent = Number(stat.slice(end + 2).split(" ")[1]);
    if (stat.slice(stat.indexOf("(") + 1, end) === "tmux: server") servers.push(Number(pid));
    children.set(parent, [...(children.get(parent) ?? []), Number(pid)]);
  }
  return servers.filter((server) =>
    (children.get(server) ?? []).some((shell) => (children.get(shell) ?? []).length > 0),
  ).length;
}

/**
 * A shell's environment: the runner's, with every PERCH_* variable blanked (they configure Perch's
 * own processes and carry its connect token, master key, and session secret; the vault-in,
 * gateway-out rule keeps them out of terminals and of anything started from one), plus TERM,
 * PERCH=1, PERCH_USER, and a HOME of their own under the homes directory when the runner has one.
 * Blanked rather than dropped: the PTY layer starts from the runner's real process environment and
 * merges what it is given on top, so a key left out would still reach the shell.
 */
export function shellEnv(
  options: Pick<PtyOptions, "homes">,
  user: string,
  base: NodeJS.ProcessEnv = process.env,
  project: Record<string, string> = {},
): Record<string, string> {
  const env = childEnv(base);
  // The project's own environment (task 2.13), after the runner's and before Perch's own names:
  // a project may set DATABASE_URL, and may not set PERCH_USER. Nor where tmux keeps its servers:
  // the runner has to find a person's sessions again to end them (ADR-0199).
  for (const [key, value] of Object.entries(project))
    if (!key.startsWith("PERCH_") && !key.startsWith("TMUX")) env[key] = value;
  env.TERM = "xterm-256color";
  env.COLORTERM = "truecolor";
  env.PERCH = "1";
  env.PERCH_USER = user;
  if (!env.LANG) env.LANG = "C.UTF-8";
  // Where members run as their own uids the home is made, owned and set by the identity layer
  // (ADR-0171); a root-owned directory made here first would only have to be handed over.
  if (options.homes && !isolation()) {
    const home = join(options.homes, user);
    try {
      mkdirSync(home, { recursive: true, mode: 0o700 });
    } catch {
      // a read-only homes directory: the runner's own HOME stays
    }
    if (existsSync(home)) env.HOME = home;
  }
  return env;
}

export class PtyManager {
  private readonly shells = new Map<string, Shell>();
  private readonly pending = new Map<string, { id: string; timer: Timer }>();

  constructor(private readonly options: PtyOptions) {}

  /** Opens a shell, or reattaches to one this runner still holds; answers with a stream token. */
  async open(params: RunnerRequestParams<"pty.open">): Promise<{
    stream_token: string;
    pty_id: string;
    reattached: boolean;
  }> {
    const existing = params.pty_id ? this.shells.get(params.pty_id) : undefined;
    const cwd = isAbsolute(params.cwd) ? params.cwd : resolve(this.options.root, params.cwd);
    let shell: Shell;
    let reattached = false;
    // A shell is reattached only by the person it belongs to, in the directory it runs in.
    if (existing && !existing.exited && existing.user === params.user && existing.cwd === cwd) {
      shell = existing;
      reattached = true;
      shell.pty.resize(params.cols, params.rows);
    } else {
      shell = this.spawn(params);
    }
    // Until its stream is there, and that may be never: one nobody can reach is not kept, or the
    // runner would say for good that it has a terminal open (ADR-0205).
    if (shell.streams.size === 0) this.startGrace(shell);
    const token = crypto.randomUUID();
    const timer = setTimeout(() => {
      this.pending.delete(token);
    }, STREAM_OPEN_TIMEOUT_MS);
    timer.unref?.();
    this.pending.set(token, { id: shell.id, timer });
    // The socket runner opens the stream itself; the in-process runner pairs it when the api asks.
    if (this.options.streams) {
      this.options.streams
        .open(token)
        .then((stream) => this.attachToken(token, stream))
        .catch(() => {
          this.pending.delete(token);
        });
    }
    return { stream_token: token, pty_id: shell.id, reattached };
  }

  /** The api (in-process) or the socket client hands over the stream for a token. */
  attachToken(token: string, stream: RunnerStream): boolean {
    const entry = this.pending.get(token);
    if (!entry) {
      stream.close();
      return false;
    }
    clearTimeout(entry.timer);
    this.pending.delete(token);
    const shell = this.shells.get(entry.id);
    if (!shell || shell.exited) {
      stream.close();
      return false;
    }
    this.attach(shell, stream);
    return true;
  }

  private spawn(params: RunnerRequestParams<"pty.open">): Shell {
    const cwd = isAbsolute(params.cwd) ? params.cwd : resolve(this.options.root, params.cwd);
    if (!existsSync(cwd)) throw new Error(`cwd does not exist: ${params.cwd}`);
    const size = { cols: params.cols, rows: params.rows };
    const command = shellCommand(this.options, cwd, params.user, size);
    // The shell is its member's, uid and HOME (ADR-0171): the verified user_id, not the free-text
    // `user` the session is named for.
    const run = asUser(
      params.user_id,
      [command.file, ...command.args],
      shellEnv(this.options, params.user, process.env, params.env ?? {}),
      cwd,
    );
    const [file = command.file, ...args] = run.argv;
    const pty = spawn(file, args, {
      name: "xterm-256color",
      cols: size.cols,
      rows: size.rows,
      cwd,
      env: run.env,
    });
    let carry = "";
    const shell: Shell = {
      id: crypto.randomUUID(),
      pty,
      scrollback: "",
      carry: () => carry,
      streams: new Map(),
      graceTimer: null,
      exited: false,
      exitCode: null,
      cwd,
      user: params.user,
      owner: { workspace: params.workspace_id, user: params.user_id },
    };
    const cap = this.options.scrollbackBytes ?? 64 * 1024;
    pty.onData((data) => {
      // Every terminal answers a query, and one answer was asked for: only the last to come sees it.
      const streams = [...shell.streams.keys()];
      const answering = streams.pop();
      const shown = streams.length > 0 ? stripTerminalQueries(data) : "";
      if (shown) for (const stream of streams) stream.send(shown);
      answering?.send(data);
      // Queries may be split across chunks: keep a short tail unscanned until the next chunk.
      const scan = carry + data;
      const keep = Math.min(scan.length, 64);
      const settled = stripTerminalQueries(scan.slice(0, scan.length - keep));
      carry = scan.slice(scan.length - keep);
      shell.scrollback = (shell.scrollback + settled).slice(-cap);
    });
    pty.onExit((event) => {
      shell.exited = true;
      shell.exitCode = event.exitCode;
      this.options.notify?.({
        method: "pty.exit",
        params: { pty_id: shell.id, code: event.exitCode },
      });
      this.dispose(shell);
    });
    this.shells.set(shell.id, shell);
    return shell;
  }

  private startGrace(shell: Shell): void {
    if (shell.graceTimer) clearTimeout(shell.graceTimer);
    shell.graceTimer = setTimeout(() => this.close(shell.id), this.options.graceMs ?? 600_000);
    shell.graceTimer.unref?.();
  }

  private attach(shell: Shell, stream: RunnerStream): void {
    if (shell.graceTimer) clearTimeout(shell.graceTimer);
    shell.graceTimer = null;
    const replay = shell.scrollback + stripTerminalQueries(shell.carry());
    if (replay) stream.send(replay);
    const offMessage = stream.onMessage((data) => shell.pty.write(data));
    const offClose = stream.onClose(() => {
      // Keep the shell for a while: a reload or a closed drawer comes back for it.
      if (shell.streams.delete(stream) && shell.streams.size === 0) this.startGrace(shell);
    });
    shell.streams.set(stream, () => {
      offMessage();
      offClose();
    });
  }

  write(id: string, data: string): boolean {
    const shell = this.shells.get(id);
    if (!shell || shell.exited) return false;
    shell.pty.write(data);
    return true;
  }

  resize(id: string, cols: number, rows: number): boolean {
    const shell = this.shells.get(id);
    if (!shell || shell.exited) return false;
    shell.pty.resize(cols, rows);
    return true;
  }

  /** Ends a shell: the stream closes and the process is killed (a tmux session lives on). */
  close(id: string, why?: "away"): boolean {
    const shell = this.shells.get(id);
    if (!shell) return false;
    // Before the kill, whose exit is heard at once and would be the shell's own.
    this.dispose(shell, why);
    if (!shell.exited) {
      shell.exited = true;
      try {
        shell.pty.kill();
      } catch {
        // already gone
      }
    }
    return true;
  }

  /**
   * Ends every shell somebody has in a workspace, with no grace period and with what is running in
   * it (ADR-0199): the ones a drawer is open on, the ones waiting for one to open again, and the tmux
   * sessions behind them. Those outlive the runner's own process, so every project of the workspace
   * is asked for one, not only the shells this process remembers.
   */
  async end(params: RunnerRequestParams<"pty.end">): Promise<{ ended: number }> {
    const { workspace_id: workspace, user_id: user } = params;
    const mine = [...this.shells.values()].filter(
      (shell) => shell.owner.user === user && shell.owner.workspace === workspace,
    );
    // Somebody an isolated runner has never run anything for has nothing here, and asking as them
    // would give them an account to ask with.
    const known = isolation()?.knownMembers().includes(user) ?? true;
    const places = known ? this.projectsOf(workspace) : [];
    await this.finish(
      mine,
      places.map((cwd) => [user, tmuxSessionName(user, cwd)]),
    );
    return { ended: mine.length };
  }

  /**
   * The same for everybody's shells in a directory that is about to go (ADR-0216): the ones this
   * process has, and the tmux sessions there of anybody it knows of, whoever asks included.
   */
  async endIn(dir: string, user: string): Promise<void> {
    const there = [...this.shells.values()].filter(
      (shell) => shell.cwd === dir || shell.cwd.startsWith(join(dir, sep)),
    );
    const people = new Set(
      isolation()?.knownMembers() ?? [user, ...[...this.shells.values()].map((one) => one.user)],
    );
    await this.finish(
      there,
      [...people].map((one) => [one, tmuxSessionName(one, dir)]),
    );
  }

  /** Shells with what is running in them, and tmux sessions by whose they are and their name. */
  private async finish(shells: Shell[], sessions: [user: string, name: string][]): Promise<void> {
    const names = new Map(sessions.map(([user, name]) => [name, user]));
    for (const shell of shells) {
      const { user } = shell.owner;
      names.set(tmuxSessionName(shell.user, shell.cwd), user);
      if (platform() === "win32") {
        killTree({ pid: shell.pty.pid, kill: () => shell.pty.kill() }, false);
      } else {
        // Read before anything is killed: what a dead shell leaves behind has lost its parent.
        await this.killAs(user, [...descendantsOf(shell.pty.pid), shell.pty.pid]);
      }
      this.close(shell.id);
    }
    if (this.options.tmux === false) return;
    for (const [name, user] of names) await this.endTmux(user, name);
  }

  private projectsOf(workspace: string): string[] {
    const dir = resolve(this.options.root, workspace);
    try {
      return readdirSync(dir).map((entry) => join(dir, entry));
    } catch {
      // Nothing of this workspace's has ever been on this machine.
      return [];
    }
  }

  /** A person's tmux server and all it runs; nothing, when there is no server of that name. */
  private async endTmux(user: string, name: string): Promise<void> {
    const bin = tmux();
    if (!bin) return;
    const servers = await this.runAs(user, [bin, "-L", name, "list-sessions", "-F", "#{pid}"]);
    const pids = new Set(servers.split("\n").map((line) => Number(line.trim())));
    const running = [...pids].filter((pid) => Number.isInteger(pid) && pid > 1);
    if (running.length === 0) return;
    const all = running.flatMap((pid) => [...descendantsOf(pid), pid]);
    await this.runAs(user, [bin, "-L", name, "kill-server"]);
    // tmux hangs up on its shells, which is a request; this is not.
    await this.killAs(user, all);
  }

  /**
   * As the person themselves, never as the runner: on a hosted runner that is root, and which
   * processes these are is something the person's own programs had a say in.
   */
  private async killAs(user: string, pids: readonly number[]): Promise<void> {
    if (pids.length === 0) return;
    await this.runAs(user, ["sh", "-c", 'kill -KILL "$@"', "sh", ...pids.map(String)]);
  }

  private async runAs(user: string, argv: string[]): Promise<string> {
    const run = asUser(user, argv, childEnv());
    const proc = Bun.spawn(run.argv, {
      env: run.env,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "ignore",
      // What answers under a tmux server's name is the person's own process, and may choose not to.
      timeout: 5_000,
      killSignal: "SIGKILL",
    });
    const said = await new Response(proc.stdout).text();
    await proc.exited;
    return said;
  }

  private dispose(shell: Shell, why?: "away"): void {
    if (shell.graceTimer) clearTimeout(shell.graceTimer);
    shell.graceTimer = null;
    this.shells.delete(shell.id);
    for (const [stream, detach] of shell.streams) {
      detach();
      stream.close(why);
    }
    shell.streams.clear();
  }

  has(id: string): boolean {
    const shell = this.shells.get(id);
    return shell !== undefined && !shell.exited;
  }

  get size(): number {
    return this.shells.size;
  }

  /** Every shell down (runner shutdown). What runs in tmux goes on, and is found again. */
  closeAll(): void {
    const why = this.options.tmux !== false && tmux() ? "away" : undefined;
    for (const id of [...this.shells.keys()]) this.close(id, why);
    for (const [token, entry] of this.pending) {
      clearTimeout(entry.timer);
      this.pending.delete(token);
    }
  }
}

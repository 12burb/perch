import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { within } from "../../../scripts/launch-bar.ts";
import { sha256 } from "../src/upgrade.ts";

/**
 * `install.sh` (task 4.3): the `curl | sh` a stranger runs, against a stand-in release server on
 * this machine rather than GitHub.
 *
 * The installer is POSIX sh so that it runs wherever `curl` does, which also means nothing
 * typechecks it — so the test runs the real script, and the case that matters is the tampered one:
 * a binary whose checksum does not match what the release published installs nothing at all.
 */

const root = resolve(import.meta.dir, "..", "..", "..");
const script = join(root, "install.sh");
const platform = process.platform === "darwin" ? "darwin" : "linux";
const cpu = process.arch === "arm64" ? "arm64" : "x64";
const asset = `perch-${platform}-${cpu}`;

const servers: { stop: (closeActiveConnections?: boolean) => void }[] = [];
afterEach(() => {
  while (servers.length > 0) servers.pop()?.stop(true);
});

/** What the stand-in answers with: a body, or whatever a function makes of the n-th time it is asked. */
type Answer = string | ((time: number) => Response);

function serve(tag: string, files: Record<string, Answer>) {
  const asked = new Map<string, number>();
  const server = Bun.serve({
    port: 0,
    // A download that stalls is the installer's to give up on, not this server's.
    idleTimeout: 0,
    fetch(request) {
      const url = new URL(request.url);
      if (url.pathname === "/releases/latest") return Response.json({ tag_name: tag });
      const name = url.pathname.replace(`/download/${tag}/`, "");
      const body = files[name];
      const time = (asked.get(name) ?? 0) + 1;
      asked.set(name, time);
      if (typeof body === "function") return body(time);
      return body === undefined ? new Response("no", { status: 404 }) : new Response(body);
    },
  });
  servers.push(server);
  const base = `http://127.0.0.1:${server.port}`;
  return { releases: `${base}/releases`, downloads: `${base}/download`, asked };
}

const sumOf = (body: string, name = asset) =>
  `${sha256(new TextEncoder().encode(body))}  ${name}\n`;

/** A perch that answers its version, which is what the installer asks of one before it is installed. */
const perch = (version: string) => `#!/bin/sh\necho ${version}\n`;

/** A directory for the front of PATH, with these commands in it. */
function commands(scripts: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "perch-install-bin-"));
  for (const [name, body] of Object.entries(scripts)) {
    writeFileSync(join(dir, name), `#!/bin/sh\n${body}\n`);
    chmodSync(join(dir, name), 0o755);
  }
  return dir;
}

/** A directory with a perch in it that works, and the check that it is all there is afterwards. */
function withOldPerch() {
  const dir = mkdtempSync(join(tmpdir(), "perch-install-"));
  writeFileSync(join(dir, "perch"), perch("0.1.0"));
  return {
    dir,
    untouched() {
      expect(readFileSync(join(dir, "perch"), "utf8")).toBe(perch("0.1.0"));
      expect(readdirSync(dir)).toEqual(["perch"]);
    },
  };
}

/**
 * Spawned rather than spawnSync'd: the stand-in release server answers on this process's event
 * loop, and a synchronous wait would leave `curl` talking to something that cannot reply.
 */
async function install(
  env: Record<string, string>,
  command = ["sh", script],
  inherited: Record<string, string | undefined> = process.env,
) {
  const proc = Bun.spawn(command, {
    // Whether the machine these run on has a cosign is not what most of them are about.
    env: { ...inherited, PERCH_ALLOW_UNSIGNED: "1", ...env },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { code, out: `${out}${err}` };
}

describe.skipIf(process.platform === "win32")("install.sh (task 4.3)", () => {
  test("installs the newest release, checksum checked, and says where it put it", async () => {
    // One of the stranger's two ways in, and one leg of the launch bar (task 4.13): what this
    // times is the installer itself — resolve the release, download, check the sum, put it on the
    // path — against a release server on loopback, so what is measured is Perch's part of it.
    const started = performance.now();
    const dir = mkdtempSync(join(tmpdir(), "perch-install-"));
    const binary = "#!/bin/sh\necho perch 0.3.0\n";
    const where = serve("v0.3.0", {
      [asset]: binary,
      SHA256SUMS: `${sha256(new TextEncoder().encode(binary))}  ${asset}\n`,
    });

    const run = await install({
      PERCH_INSTALL_DIR: dir,
      PERCH_RELEASES_API: where.releases,
      PERCH_DOWNLOAD_BASE: where.downloads,
    });

    expect(run.code, run.out).toBe(0);
    expect(run.out).toContain(`installed v0.3.0 to ${dir}/perch`);
    expect(readFileSync(join(dir, "perch"), "utf8")).toBe(binary);
    // It has to be runnable without a chmod from whoever downloaded it.
    expect(statSync(join(dir, "perch")).mode & 0o111).toBeGreaterThan(0);
    // And it really runs.
    const ran = Bun.spawnSync([join(dir, "perch")], { stdout: "pipe" });
    expect(ran.stdout.toString().trim()).toBe("perch 0.3.0");
    within("curl-sh", performance.now() - started);
  });

  test("a tampered binary installs nothing", async () => {
    const dir = mkdtempSync(join(tmpdir(), "perch-install-"));
    const where = serve("v0.3.0", {
      [asset]: "not what the release published",
      SHA256SUMS: `${sha256(new TextEncoder().encode("the honest perch"))}  ${asset}\n`,
    });

    const run = await install({
      PERCH_INSTALL_DIR: dir,
      PERCH_RELEASES_API: where.releases,
      PERCH_DOWNLOAD_BASE: where.downloads,
    });

    expect(run.code).not.toBe(0);
    expect(run.out).toContain("does not match the checksum v0.3.0 published");
    expect(existsSync(join(dir, "perch"))).toBe(false);
  });

  test("PERCH_VERSION takes a named release, and PERCH_REQUIRE_SIGNATURE refuses an unsigned one", async () => {
    const dir = mkdtempSync(join(tmpdir(), "perch-install-"));
    const binary = "#!/bin/sh\necho perch 0.2.0\n";
    // No /releases/latest is served at all: the named version must not need it.
    const where = serve("v0.2.0", {
      [asset]: binary,
      SHA256SUMS: `${sha256(new TextEncoder().encode(binary))}  ${asset}\n`,
    });
    const env = {
      PERCH_INSTALL_DIR: dir,
      PERCH_VERSION: "v0.2.0",
      PERCH_DOWNLOAD_BASE: where.downloads,
      PERCH_RELEASES_API: "http://127.0.0.1:1/releases",
    };

    const strict = await install({ ...env, PERCH_REQUIRE_SIGNATURE: "1" });
    expect(strict.code).not.toBe(0);
    expect(strict.out).toContain("nothing was installed");
    expect(existsSync(join(dir, "perch"))).toBe(false);

    const run = await install(env);
    expect(run.code, run.out).toBe(0);
    expect(readFileSync(join(dir, "perch"), "utf8")).toBe(binary);
  });

  /** What every case below serves unless it says otherwise: v0.3.0, whole and unsigned. */
  const release = (files: Record<string, Answer> = {}) => {
    const where = serve("v0.3.0", {
      [asset]: perch("0.3.0"),
      SHA256SUMS: sumOf(perch("0.3.0")),
      ...files,
    });
    const env = { PERCH_RELEASES_API: where.releases, PERCH_DOWNLOAD_BASE: where.downloads };
    return { env, asked: where.asked };
  };
  const gone = () => new Response("busy", { status: 503 });

  test("with cosign here, a signature that is not there stops the install", async () => {
    const old = withOldPerch();
    const calls = join(mkdtempSync(join(tmpdir(), "perch-cosign-")), "calls");
    const cosign = commands({ cosign: `echo "$1" >> ${calls}; exit 0` });
    const env = {
      PERCH_INSTALL_DIR: old.dir,
      PATH: `${cosign}:${process.env.PATH}`,
      PERCH_ALLOW_UNSIGNED: "",
    };

    const unsigned = await install({ ...env, ...release().env });
    expect(unsigned.code, unsigned.out).not.toBe(0);
    expect(unsigned.out).toContain("v0.3.0 published no signature over its checksums");
    old.untouched();

    // One of the pair is not a signature either.
    const half = release({ "SHA256SUMS.sig": "MEUCIQ..." }).env;
    expect((await install({ ...env, ...half })).code).not.toBe(0);
    old.untouched();

    // Nor is a server that is having a bad day a release without one, whatever was allowed.
    const busy = release({ "SHA256SUMS.sig": gone, "SHA256SUMS.pem": gone }).env;
    const refused = await install({ ...env, ...busy, PERCH_ALLOW_UNSIGNED: "1" });
    expect(refused.code, refused.out).not.toBe(0);
    expect(refused.out).toContain("could not download the signature over the checksums (HTTP 503)");
    expect(refused.out).not.toContain("published no signature");
    old.untouched();
    expect(existsSync(calls)).toBe(false);

    const allowed = await install({ ...env, ...release().env, PERCH_ALLOW_UNSIGNED: "1" });
    expect(allowed.code, allowed.out).toBe(0);
    const signed = release({ "SHA256SUMS.sig": "MEUCIQ...", "SHA256SUMS.pem": "-----BEGIN" }).env;
    const run = await install({ ...env, ...signed, PERCH_REQUIRE_SIGNATURE: "1" });
    expect(run.code, run.out).toBe(0);
    expect(run.out).toContain("signed by 12burb/perch's release workflow");
    expect(readFileSync(calls, "utf8")).toBe("verify-blob\n");
  }, 60_000);

  test("a binary that does not run here leaves the perch that was there, and says so", async () => {
    const old = withOldPerch();
    const foreign = "#!/lib/ld-of-another-libc.so.1\n";
    const run = await install({
      PERCH_INSTALL_DIR: old.dir,
      ...release({ [asset]: foreign, SHA256SUMS: sumOf(foreign) }).env,
    });
    expect(run.code, run.out).not.toBe(0);
    expect(run.out).toContain(`${asset} v0.3.0 does not run on this machine`);
    expect(run.out).not.toContain("installed v0.3.0");
    old.untouched();
  });

  test("a binary of another version than the release's is not installed; one from before --version is", async () => {
    const old = withOldPerch();
    const other = perch("0.2.0");
    const env = { PERCH_INSTALL_DIR: old.dir };
    const stale = release({ [asset]: other, SHA256SUMS: sumOf(other) }).env;
    const run = await install({ ...env, ...stale });
    expect(run.code, run.out).not.toBe(0);
    expect(run.out).toContain("says it is 0.2.0");
    old.untouched();

    // The candidate for a release is signed too, and is not the release.
    const candidate = perch("0.3.0-rc.1");
    const early = release({ [asset]: candidate, SHA256SUMS: sumOf(candidate) }).env;
    expect((await install({ ...env, ...early })).code).not.toBe(0);
    old.untouched();
    // What Bun has to say about the machine is no part of the answer.
    const warns = "#!/bin/sh\necho 'warn: about this CPU' >&2\necho 0.3.0\n";
    const warned = release({ [asset]: warns, SHA256SUMS: sumOf(warns) }).env;
    const took = await install({ ...env, ...warned });
    expect(took.code, took.out).toBe(0);

    const before =
      "#!/bin/sh\necho 'unknown command: --version' >&2\necho 'Usage: perch' >&2\nexit 2\n";
    const without = release({ [asset]: before, SHA256SUMS: sumOf(before) }).env;
    expect((await install({ ...env, ...without })).code).toBe(0);
    expect(readFileSync(join(old.dir, "perch"), "utf8")).toBe(before);
  });

  test("the last step is a rename, readable by everybody, and never into a directory", async () => {
    const old = withOldPerch();
    const moved = join(mkdtempSync(join(tmpdir(), "perch-mv-")), "moved");
    const bin = commands({
      mv: `for last; do echo "$last" >> ${moved}; done\nPATH=${process.env.PATH} exec mv "$@"`,
      // Whoever runs this may keep what they write to themselves.
      sh: `umask 077; exec /bin/sh "$@"`,
    });
    const run = await install({
      PERCH_INSTALL_DIR: old.dir,
      ...release().env,
      PATH: `${bin}:${process.env.PATH}`,
    });
    expect(run.code, run.out).toBe(0);
    const paths = readFileSync(moved, "utf8")
      .split("\n")
      .filter((one) => one.startsWith("/"));
    expect(paths.map((one) => dirname(one))).toEqual([old.dir, old.dir]);
    expect(statSync(join(old.dir, "perch")).mode & 0o777).toBe(0o755);
    expect(readdirSync(old.dir)).toEqual(["perch"]);

    const taken = mkdtempSync(join(tmpdir(), "perch-install-"));
    mkdirSync(join(taken, "perch"));
    const refused = await install({ PERCH_INSTALL_DIR: taken, ...release().env });
    expect(refused.code, refused.out).not.toBe(0);
    expect(refused.out).toContain(`${taken}/perch is a directory`);
    expect(readdirSync(join(taken, "perch"))).toEqual([]);
  });

  test.skipIf(process.getuid?.() === 0)(
    "a directory that is not theirs is said to be (root may write anywhere)",
    async () => {
      const dir = mkdtempSync(join(tmpdir(), "perch-install-"));
      chmodSync(dir, 0o555);
      const run = await install({ PERCH_INSTALL_DIR: dir, ...release().env });
      expect(run.code, run.out).toBe(1);
      expect(run.out).toContain("choose another place with PERCH_INSTALL_DIR");
    },
  );

  test("a terminal under Rosetta gets the Apple silicon binary", async () => {
    const dir = mkdtempSync(join(tmpdir(), "perch-install-"));
    const bin = commands({
      uname: 'if [ "$1" = -m ]; then echo x86_64; else echo Darwin; fi',
      sysctl: "echo 1",
    });
    const run = await install({
      PERCH_INSTALL_DIR: dir,
      PATH: `${bin}:${process.env.PATH}`,
      ...release({
        "perch-darwin-arm64": perch("0.3.0"),
        SHA256SUMS: sumOf(perch("0.3.0"), "perch-darwin-arm64"),
      }).env,
    });
    expect(run.code, run.out).toBe(0);
    expect(run.out).toContain("downloading perch-darwin-arm64 v0.3.0");
  });

  test("a server that is busy once is asked again, and a missing file is not", async () => {
    const dir = mkdtempSync(join(tmpdir(), "perch-install-"));
    const busyOnce = release({ [asset]: (n) => (n === 1 ? gone() : new Response(perch("0.3.0"))) });
    const run = await install({ PERCH_INSTALL_DIR: dir, ...busyOnce.env });
    expect(run.code, run.out).toBe(0);
    expect(busyOnce.asked.get(asset)).toBe(2);

    const missing = release({ [asset]: () => new Response("no", { status: 404 }) });
    const refused = await install({ PERCH_INSTALL_DIR: dir, ...missing.env });
    expect(refused.code).not.toBe(0);
    expect(refused.out).toContain("(HTTP 404); nothing was installed");
    expect(missing.asked.get(asset)).toBe(1);
  }, 30_000);

  test("a download that stalls ends, and leaves the perch that was there", async () => {
    const old = withOldPerch();
    const stalled = release({
      [asset]: () =>
        new Response(new ReadableStream({ start: (to) => to.enqueue(new Uint8Array(1_000)) })),
    });
    const run = await install({
      PERCH_INSTALL_DIR: old.dir,
      PERCH_STALL_SECONDS: "1",
      ...stalled.env,
    });
    expect(run.code, run.out).not.toBe(0);
    expect(run.out).toContain("trying again");
    expect(run.out).toContain("nothing was installed");
    old.untouched();
  }, 60_000);

  test("one that is interrupted, or whose terminal is closed, leaves that perch and nothing else", async () => {
    const { env } = release({
      [asset]: () =>
        new Response(new ReadableStream({ start: (to) => to.enqueue(new Uint8Array(1_000)) })),
    });
    for (const [signal, code] of [
      ["SIGINT", 130],
      ["SIGHUP", 129],
    ] as const) {
      const old = withOldPerch();
      // A process group of its own, which is what a terminal sends its signals to.
      const proc = Bun.spawn(["sh", script], {
        env: { ...process.env, PERCH_INSTALL_DIR: old.dir, ...env },
        stdout: "ignore",
        stderr: "ignore",
        detached: true,
      });
      const staged = () => readdirSync(old.dir).some((one) => one.startsWith(".perch.new."));
      for (let i = 0; i < 200 && !staged(); i++) await Bun.sleep(50);
      expect(staged()).toBe(true);
      process.kill(-proc.pid, signal);
      expect(await proc.exited, signal).toBe(code);
      old.untouched();
    }
  }, 60_000);
});

/**
 * `install.ps1`, in the PowerShell that comes with Windows. Only Windows has the registry it writes the
 * PATH to, so this is the Windows job's to run; the user's own PATH is put back afterwards.
 */
describe.skipIf(process.platform !== "win32")("install.ps1 (task 4.3)", () => {
  const asset = "perch-windows-x64.exe";
  const powershell = ["powershell", "-NoProfile", "-ExecutionPolicy", "Bypass"];
  // CI's shell is the newer PowerShell, which leaves its own modules' path to every program under it, and
  // Windows PowerShell cannot load those. Without the variable it finds the ones it came with.
  const inherited = Object.fromEntries(
    Object.entries(process.env).filter(([name]) => name.toUpperCase() !== "PSMODULEPATH"),
  );
  // The long name: Windows PowerShell makes one of the RUNNER~1 a temporary directory may be under.
  const work = realpathSync.native(mkdtempSync(join(tmpdir(), "perch-install-ps1-")));
  const environment = (does: string, env: Record<string, string> = {}): string => {
    const open = "$key = [Microsoft.Win32.Registry]::CurrentUser.CreateSubKey('Environment')";
    const proc = Bun.spawnSync([...powershell, "-Command", `${open}; ${does}`], {
      env: { ...inherited, ...env },
      stdout: "pipe",
      stderr: "pipe",
    });
    if (proc.exitCode !== 0) throw new Error(proc.stderr.toString());
    return proc.stdout.toString().trim();
  };
  /** The kind of the user's PATH and its text, with its variables as they are written. */
  const userPath = () => {
    const [kind = "", path = ""] = environment(
      "if ($key.GetValueNames() -contains 'Path') { $key.GetValueKind('Path'); $key.GetValue('Path', '', 'DoNotExpandEnvironmentNames') }",
    ).split(/\r?\n/);
    return { kind, path };
  };
  const setUserPath = ({ kind, path }: { kind: string; path: string }) =>
    environment(
      kind ? "$key.SetValue('Path', $env:TO, $env:KIND)" : "$key.DeleteValue('Path', $false)",
      { TO: path, KIND: kind },
    );

  let before = { kind: "", path: "" };
  let binary: ArrayBuffer;
  const files = async () => ({
    [asset]: () => new Response(binary),
    SHA256SUMS: `${sha256(new Uint8Array(binary))} *${asset}\n`,
  });
  const run = async (served: Record<string, Answer>, env: Record<string, string>) => {
    const where = serve("v0.3.9", served);
    return await install(
      { PERCH_RELEASES_API: where.releases, PERCH_DOWNLOAD_BASE: where.downloads, ...env },
      [...powershell, "-File", join(root, "install.ps1")],
      inherited,
    );
  };

  beforeAll(async () => {
    before = userPath();
    // Windows starts programs and not scripts, so the stand-in is one.
    writeFileSync(join(work, "perch.ts"), 'console.log("0.3.9");\n');
    const built = Bun.spawnSync(
      ["bun", "build", "--compile", join(work, "perch.ts"), "--outfile", join(work, "perch.exe")],
      { stdout: "pipe", stderr: "pipe" },
    );
    if (built.exitCode !== 0) throw new Error(built.stderr.toString());
    binary = await Bun.file(join(work, "perch.exe")).arrayBuffer();
  }, 120_000);

  afterAll(() => {
    setUserPath(before);
    rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  });

  test("installs the newest release over an older one, and adds to the PATH what is not there", async () => {
    const dir = join(work, "good");
    mkdirSync(dir);
    writeFileSync(join(dir, "perch.exe"), "an older perch");
    setUserPath({ kind: "ExpandString", path: "%USERPROFILE%\\their-own;" });
    for (const time of ["first", "again"]) {
      const done = await run(await files(), { PERCH_INSTALL_DIR: dir });
      expect(done.code, `${time}: ${done.out}`).toBe(0);
      expect(done.out).toContain("installed v0.3.9 to");
      expect(readdirSync(dir)).toEqual(["perch.exe"]);
      // As the user wrote it, with its variable, and once.
      expect(userPath()).toEqual({
        kind: "ExpandString",
        path: `%USERPROFILE%\\their-own;${dir}`,
      });
    }
    const ran = Bun.spawnSync([join(dir, "perch.exe"), "--version"], { stdout: "pipe" });
    expect(ran.stdout.toString().trim()).toBe("0.3.9");
  }, 180_000);

  test("goes through the proxy that Windows, and not the environment, knows", async () => {
    const dir = join(work, "proxied");
    const { downloads } = serve("v0.3.9", await files());
    const env = {
      ...{ PERCH_INSTALL_DIR: dir, PERCH_VERSION: "v0.3.9", VIA: new URL(downloads).origin },
      // Nobody's: only the proxy can answer for it.
      PERCH_DOWNLOAD_BASE: "http://releases.invalid/download",
      SCRIPT: join(root, "install.ps1"),
    };
    const through = "[Net.WebRequest]::DefaultWebProxy = New-Object Net.WebProxy($env:VIA)";
    const command = [...powershell, "-Command", `${through}; & $env:SCRIPT`];
    const done = await install(env, command, inherited);
    expect(done.code, done.out).toBe(0);
    expect(readdirSync(dir)).toEqual(["perch.exe"]);
  }, 60_000);

  test("a tampered binary, one that does not run, and an unsigned one with cosign here install nothing", async () => {
    const dir = join(work, "refused");
    const env = { PERCH_INSTALL_DIR: dir };
    const tampered = await run({ ...(await files()), [asset]: "not what was published" }, env);
    expect(tampered.code, tampered.out).not.toBe(0);
    expect(tampered.out).toContain("does not match the checksum v0.3.9 published");
    expect(readdirSync(dir)).toEqual([]);

    const text = "not a program";
    const broken = await run({ [asset]: text, SHA256SUMS: sumOf(text, asset) }, env);
    expect(broken.code, broken.out).not.toBe(0);
    expect(broken.out).toContain("does not run on this machine");
    expect(readdirSync(dir)).toEqual([]);

    const bin = join(work, "bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "cosign.cmd"), "@exit /b 0\r\n");
    // Windows writes it Path, and an environment with two of them has whichever comes first.
    const named = Object.keys(process.env).find((one) => one.toUpperCase() === "PATH") ?? "Path";
    const unsigned = await run(await files(), {
      ...env,
      [named]: `${bin};${process.env.PATH}`,
      PERCH_ALLOW_UNSIGNED: "",
    });
    expect(unsigned.code, unsigned.out).not.toBe(0);
    expect(unsigned.out).toContain("published no signature over its checksums");
    expect(readdirSync(dir)).toEqual([]);
  }, 180_000);
});

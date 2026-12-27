/**
 * Upgrading the `perch` binary in place (task 4.3).
 *
 * The rule here is that nothing is trusted because it came from the internet: an asset is written
 * only after its SHA-256 matches the line for it in the release's own `SHA256SUMS`, and that
 * checksum file is itself signed by the release workflow with cosign (keyless, Sigstore) — so when
 * cosign is on this machine the signature has to be there and hold, and `--require-signature` refuses
 * an upgrade on a machine without it. What passed is run once before it replaces anything. The same
 * asset names, checksum file, signature and rules are what `install.sh` and
 * `install.ps1` use, so there is one way to get a Perch and one way to check it.
 *
 * Everything is a function over a `fetch` and a directory, so a test can stand up a release server
 * on this machine and watch a real upgrade happen.
 */
import { chmodSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";

/** Where the releases are, unless somebody points this somewhere else. */
export const RELEASES = "https://api.github.com/repos/12burb/perch/releases";

/** Who signed a release: GitHub Actions running this repository's release workflow. */
export const OIDC_ISSUER = "https://token.actions.githubusercontent.com";

export type Platform = "linux" | "darwin" | "win32";
export type Arch = "x64" | "arm64";

export class UpgradeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UpgradeError";
  }
}

/**
 * The asset this machine wants. The names are `scripts/build-cli.ts`'s, which is what the release
 * uploads: `perch-linux-x64`, `perch-darwin-arm64`, `perch-windows-x64.exe`.
 */
export function assetFor(platform: string, arch: string): string {
  const cpu = arch === "arm64" || arch === "aarch64" ? "arm64" : "x64";
  if (platform === "win32" || platform === "windows") {
    if (cpu !== "x64") throw new UpgradeError("Perch ships one Windows binary, and it is x64");
    return "perch-windows-x64.exe";
  }
  if (platform === "darwin") return `perch-darwin-${cpu}`;
  if (platform === "linux") return `perch-linux-${cpu}`;
  throw new UpgradeError(`there is no Perch binary for ${platform}`);
}

export type Release = {
  /** The tag, as the release names it: `v0.2.0`. */
  tag: string;
  /** Asset name → where to download it. */
  assets: Record<string, string>;
};

type GitHubRelease = {
  tag_name?: unknown;
  draft?: unknown;
  prerelease?: unknown;
  assets?: unknown;
};

/** What a GitHub release answer says, narrowed to what an upgrade needs. */
export function toRelease(body: unknown): Release {
  const release = body as GitHubRelease;
  const tag = typeof release.tag_name === "string" ? release.tag_name : "";
  if (!tag) throw new UpgradeError("that release has no tag");
  const assets: Record<string, string> = {};
  for (const asset of Array.isArray(release.assets) ? release.assets : []) {
    const one = asset as { name?: unknown; browser_download_url?: unknown };
    if (typeof one.name === "string" && typeof one.browser_download_url === "string") {
      assets[one.name] = one.browser_download_url;
    }
  }
  return { tag, assets };
}

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

/** How many times something is asked for before the answer is no, as in the installers. */
const ATTEMPTS = 4;

/** How long a server may send nothing: `PERCH_STALL_SECONDS`, as in the installers. */
const stallMs = () => (Number(process.env.PERCH_STALL_SECONDS) || 30) * 1_000;

export type Downloaded = { ok: true; bytes: Uint8Array } | { ok: false; status: number };

/**
 * All of a URL, or the status it was refused with. A connection that is cut, a server that is busy and
 * a download that has gone quiet are tried again; when that does not help, it throws.
 */
export async function download(
  url: string,
  options: { fetch?: FetchLike; headers?: Record<string, string> } = {},
): Promise<Downloaded> {
  const call = options.fetch ?? fetch;
  let why = "";
  for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
    if (attempt > 1) await Bun.sleep((attempt - 1) * 1_000);
    const controller = new AbortController();
    const stalled = () => controller.abort(new Error("it stalled"));
    let quiet = setTimeout(stalled, stallMs());
    try {
      const response = await call(url, {
        signal: controller.signal,
        ...(options.headers ? { headers: options.headers } : {}),
      });
      if (response.ok) {
        const chunks: Uint8Array[] = [];
        for await (const chunk of response.body ?? []) {
          clearTimeout(quiet);
          quiet = setTimeout(stalled, stallMs());
          chunks.push(chunk);
        }
        return { ok: true, bytes: Buffer.concat(chunks) };
      }
      const { status } = response;
      if (status < 500 && status !== 408 && status !== 429) return { ok: false, status };
      why = `HTTP ${status}`;
    } catch (error) {
      why = error instanceof Error ? error.message : String(error);
    } finally {
      clearTimeout(quiet);
    }
  }
  throw new UpgradeError(`could not download ${url} (${why}); nothing was installed`);
}

/** The newest release that is not a draft. */
export async function latestRelease(options: {
  fetch?: FetchLike;
  releases?: string;
}): Promise<Release> {
  const url = `${options.releases ?? RELEASES}/latest`;
  const answer = await download(url, {
    ...(options.fetch ? { fetch: options.fetch } : {}),
    headers: { accept: "application/vnd.github+json" },
  });
  if (!answer.ok) {
    throw new UpgradeError(`could not ask ${url} what the latest release is (${answer.status})`);
  }
  return toRelease(JSON.parse(new TextDecoder().decode(answer.bytes)));
}

/** `…/repos/owner/repo/releases` → `owner/repo`, which is who the signature must name. */
export function repoFrom(releases: string): string {
  const match = /\/repos\/([^/]+\/[^/]+)\/releases/.exec(releases);
  return match?.[1] ?? "12burb/perch";
}

/** `<sha256>  <name>` per line, the way `sha256sum` writes it. */
export function checksumsFrom(text: string): Record<string, string> {
  const sums: Record<string, string> = {};
  for (const line of text.split("\n")) {
    const match = /^([0-9a-f]{64})\s+\*?(.+?)\s*$/i.exec(line.trim());
    if (match?.[1] && match[2]) sums[match[2]] = match[1].toLowerCase();
  }
  return sums;
}

export function sha256(bytes: Uint8Array): string {
  return new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
}

/** Whether these bytes are the ones the release says they are. */
export function matches(bytes: Uint8Array, sums: Record<string, string>, name: string): boolean {
  const expected = sums[name];
  return expected !== undefined && expected === sha256(bytes);
}

/** The version this binary was built as; `dev` when it was not built at all. */
export function currentVersion(): string {
  return process.env.PERCH_VERSION ?? "dev";
}

/**
 * Whether this process is a downloaded `perch` binary — the only thing `perch upgrade` may
 * replace. Run from the npm package (`npx perch-dev`) or from a checkout, `process.execPath` is
 * Bun itself, and replacing that with a Perch binary would break every Bun on the machine.
 */
export function isDownloadedBinary(execPath: string = process.execPath): boolean {
  const name = basename(execPath).toLowerCase();
  return !(name === "bun" || name === "bun.exe" || name.startsWith("bun-"));
}

/** `v0.2.0` and `0.2.0` are the same version, said two ways. */
export function sameVersion(tag: string, version: string): boolean {
  return tag.replace(/^v/, "") === version.replace(/^v/, "");
}

/**
 * Whether a release is older than the version here: a pre-release (`0.4.0-rc.1`) is newer than the
 * newest full release, which is what the releases API answers with. A build that is not a version
 * (`dev`) is older than nothing.
 */
export function olderThan(tag: string, version: string): boolean {
  const [release, here] = [tag.replace(/^v/, ""), version.replace(/^v/, "")];
  const parses = (one: string) => /^\d+\.\d+\.\d+/.test(one);
  return parses(release) && parses(here) && Bun.semver.order(release, here) < 0;
}

/** What came of checking who signed the checksums. */
export type SignatureCheck = "verified" | "no-cosign" | "unsigned";

/**
 * Checks the release's signature over `SHA256SUMS` with cosign.
 *
 * Sigstore verification is a lot of cryptography to reimplement badly, so this shells out to the
 * cosign the machine already has and says plainly when it has none. The identity is pinned: only
 * this repository's release workflow, through GitHub's OIDC issuer, counts as a signature.
 */
export function verifySums(options: {
  /** The files, already downloaded. */
  sums: string;
  signature: string;
  certificate: string;
  repo: string;
  /** The cosign to use; looked up on PATH when this is not given. */
  cosign?: string | undefined;
}): SignatureCheck {
  const cosign = options.cosign ?? Bun.which("cosign");
  if (!cosign) return "no-cosign";
  const identity = `^https://github\\.com/${options.repo.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/\\.github/workflows/release\\.yml@`;
  const proc = Bun.spawnSync(
    [
      cosign,
      "verify-blob",
      "--signature",
      options.signature,
      "--certificate",
      options.certificate,
      "--certificate-identity-regexp",
      identity,
      "--certificate-oidc-issuer",
      OIDC_ISSUER,
      options.sums,
    ],
    { stdout: "pipe", stderr: "pipe" },
  );
  if (proc.exitCode !== 0) {
    throw new UpgradeError(
      `the signature over SHA256SUMS is not ${options.repo}'s release workflow; nothing was installed: ${proc.stderr.toString().trim() || `cosign exited with ${proc.exitCode}`}`,
    );
  }
  return "verified";
}

/**
 * What a downloaded binary says its version is. One that does not start here says nothing, and is
 * not what the running one is replaced with.
 */
export function versionSaid(path: string): string {
  try {
    const proc = Bun.spawnSync([path, "--version"], {
      cwd: dirname(path),
      stdout: "pipe",
      stderr: "pipe",
    });
    if (proc.exitCode === 0) return proc.stdout.toString().trim();
    throw new Error(proc.stderr.toString().trim() || `exit ${proc.exitCode ?? proc.signalCode}`);
  } catch (error) {
    throw new UpgradeError(
      `the new binary does not run on this machine; nothing was installed: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

export type UpgradeResult = {
  /** What it was, and what it is now. */
  from: string;
  to: string;
  /** Where the binary ended up. */
  path: string;
  /** True when there was nothing to do. */
  already: boolean;
  /** How far the release could be checked. */
  signature: SignatureCheck;
};

/**
 * Downloads the release's binary for this machine, checks it against the release's own checksums
 * (and their signature, where cosign can), asks it its version, and puts it where the running binary
 * is: in one step, a rename. On Windows a running executable cannot be replaced but *can* be renamed,
 * so there the old one is moved aside first, and put back if the second step fails.
 */
export async function upgrade(options: {
  /** The binary to replace. Defaults to the one running this. */
  target?: string;
  platform?: string;
  arch?: string;
  fetch?: FetchLike;
  releases?: string;
  /** Install the release even when it is the version already here, or an older one. */
  force?: boolean;
  /** Refuse an upgrade whose checksums carry no signature this machine can check. */
  requireSignature?: boolean;
  /** With cosign here, still take a release that published no signature. */
  allowUnsigned?: boolean;
  /** Asks the new binary its version before it replaces anything. */
  versionOf?: (path: string) => string;
  /** The cosign to check the signature with; PATH's, when this is not given. */
  cosign?: string;
  version?: string;
  log?: (line: string) => void;
}): Promise<UpgradeResult> {
  const say = options.log ?? (() => {});
  const via = options.fetch ? { fetch: options.fetch } : {};
  const image = process.env.PERCH_CONTAINER_IMAGE;
  if (options.target === undefined && image) {
    throw new UpgradeError(
      `this Perch is the ${image} container image, which is replaced rather than upgraded: ` +
        `\`docker pull ${image}\`, remove this container, and run it again with the same volume. ` +
        "Everything in /data stays (docs/docker.md).",
    );
  }
  if (options.target === undefined && !isDownloadedBinary()) {
    throw new UpgradeError(
      "perch upgrade replaces a downloaded perch binary; this is Perch running on Bun. " +
        "Upgrade the way it was installed: `npm install -g perch-dev@latest` for the npm package, " +
        "or `git pull` for a checkout.",
    );
  }
  const target = options.target ?? process.execPath;
  const from = options.version ?? currentVersion();
  const releases = options.releases ?? RELEASES;

  const release = await latestRelease({ ...via, releases });
  // Never back to an older one unasked: its data directory may already be at a newer schema.
  if (!options.force && (sameVersion(release.tag, from) || olderThan(release.tag, from))) {
    return { from, to: release.tag, path: target, already: true, signature: "unsigned" };
  }

  const name = assetFor(options.platform ?? process.platform, options.arch ?? process.arch);
  const url = release.assets[name];
  const sumsUrl = release.assets.SHA256SUMS;
  if (!url) throw new UpgradeError(`${release.tag} has no ${name}`);
  if (!sumsUrl) throw new UpgradeError(`${release.tag} has no SHA256SUMS to check ${name} against`);

  say(`downloading ${name} from ${release.tag}`);
  const [binary, sums] = await Promise.all([download(url, via), download(sumsUrl, via)]);
  if (!binary.ok) throw new UpgradeError(`could not download ${name} (${binary.status})`);
  if (!sums.ok) throw new UpgradeError(`could not download SHA256SUMS (${sums.status})`);
  const { bytes } = binary;
  const sumsText = new TextDecoder().decode(sums.bytes);
  const expected = checksumsFrom(sumsText);
  if (!matches(bytes, expected, name)) {
    // The one thing this must never do is install what it cannot vouch for.
    throw new UpgradeError(
      `${name} does not match the checksum ${release.tag} published for it; nothing was installed`,
    );
  }

  const signature = await checkSignature({
    release,
    sumsText,
    via,
    repo: repoFrom(releases),
    ...(options.cosign === undefined ? {} : { cosign: options.cosign }),
  });
  if (signature === "no-cosign" && options.requireSignature) {
    throw new UpgradeError(
      "--require-signature needs cosign on this machine (https://docs.sigstore.dev); nothing was installed",
    );
  }
  // A signature that is not there is no better than one that does not hold: whoever can change a
  // file can leave one out.
  if (signature === "unsigned" && (options.requireSignature || !options.allowUnsigned)) {
    throw new UpgradeError(
      `${release.tag} published no signature over its SHA256SUMS; nothing was installed` +
        (options.requireSignature
          ? ""
          : ". --allow-unsigned takes a release from before they were signed"),
    );
  }
  say(
    signature === "verified"
      ? "the checksums are signed by the release workflow"
      : signature === "no-cosign"
        ? "the checksum matched; install cosign to check the signature too"
        : "the checksum matched; this release published no signature",
  );

  const staged = join(dirname(target), `.new.${process.pid}.${name}`);
  const previous = `${target}.old`;
  try {
    writeFileSync(staged, bytes);
    chmodSync(staged, 0o755);
    const said = (options.versionOf ?? versionSaid)(staged);
    if (!sameVersion(release.tag, said)) {
      throw new UpgradeError(
        `what ${release.tag} published as ${name} says it is ${said}; nothing was installed`,
      );
    }
    if (process.platform === "win32") {
      rmSync(previous, { force: true });
      renameSync(target, previous);
    }
    try {
      renameSync(staged, target);
    } catch (error) {
      if (process.platform === "win32") renameSync(previous, target);
      throw error;
    }
    if (process.platform === "win32") {
      // Windows will not delete a running image; leaving it is tidier than failing over it.
      try {
        rmSync(previous, { force: true });
      } catch {
        say(`the old binary is at ${previous} and can be deleted once this process exits`);
      }
    }
  } catch (error) {
    rmSync(staged, { force: true });
    if (error instanceof UpgradeError) throw error;
    throw new UpgradeError(
      `could not put the new binary in place: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  say(`perch is now ${release.tag}`);
  return { from, to: release.tag, path: target, already: false, signature };
}

/** Checks the release's signature over SHA256SUMS, on a machine that has a cosign to check it with. */
async function checkSignature(options: {
  release: Release;
  sumsText: string;
  via: { fetch?: FetchLike };
  repo: string;
  cosign?: string;
}): Promise<SignatureCheck> {
  if (!(options.cosign ?? Bun.which("cosign"))) return "no-cosign";
  const sigUrl = options.release.assets["SHA256SUMS.sig"];
  const pemUrl = options.release.assets["SHA256SUMS.pem"];
  if (!sigUrl || !pemUrl) return "unsigned";
  const part = async (url: string): Promise<Uint8Array | null> => {
    const one = await download(url, options.via);
    if (one.ok) return one.bytes;
    if (one.status === 404) return null;
    throw new UpgradeError(
      `could not download the signature over SHA256SUMS (HTTP ${one.status}); nothing was installed`,
    );
  };
  const [sig, pem] = await Promise.all([part(sigUrl), part(pemUrl)]);
  if (!sig || !pem) return "unsigned";
  const dir = mkdtempSync(join(tmpdir(), "perch-upgrade-"));
  try {
    writeFileSync(join(dir, "SHA256SUMS"), options.sumsText);
    writeFileSync(join(dir, "SHA256SUMS.sig"), sig);
    writeFileSync(join(dir, "SHA256SUMS.pem"), pem);
    return verifySums({
      sums: join(dir, "SHA256SUMS"),
      signature: join(dir, "SHA256SUMS.sig"),
      certificate: join(dir, "SHA256SUMS.pem"),
      repo: options.repo,
      cosign: options.cosign,
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

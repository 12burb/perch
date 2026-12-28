#!/usr/bin/env bun
/**
 * What the release workflow does that cannot be taken back, or that decides whether it may go on
 * (ADR-0226; .github/workflows/release.yml calls these, in this order):
 *
 *   check     is this version free? Refused when it is tagged elsewhere, released, or an image's name
 *   join      one image of the two architectures, pushed by digest: nobody can pull it by a name yet
 *   draft     the GitHub release with every file, as a draft that nobody else sees
 *   name      the images' tags, once everything there is to publish is there
 *   publish   the draft becomes the release, and its tag exists
 *   npm       the packages, each unless the registry has it already
 *   summary   what of all that happened, from the jobs' own results
 *
 * Each can be run again after a failure further on, which is what "Re-run failed jobs" does. Everything
 * goes through `git`, `gh`, `docker` and `npm`, so scripts/release.test.ts puts stand-ins on the PATH.
 */
import { appendFileSync, existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { parseArgs } from "node:util";

export type Version = { version: string; majorMinor: string; prerelease: boolean };

/** `v1.2.3-rc.1` or `1.2.3-rc.1`, or an error: a tag is made of it, and image names. */
export function parseVersion(asked: string): Version {
  const match = /^v?((\d+\.\d+)\.\d+(-[0-9A-Za-z.]+)?)$/.exec(asked);
  if (!match?.[1] || !match[2]) throw new Error(`not a version: ${asked}`);
  return { version: match[1], majorMinor: match[2], prerelease: match[3] !== undefined };
}

type Ran = { ok: boolean; out: string; err: string };

function attempt(command: string[]): Ran {
  // The environment is named so that a command is looked for on the PATH as it is now: that is how the
  // tests put their stand-ins in front of the real `gh` and `npm`, which must never run there.
  const proc = Bun.spawnSync(command, { env: process.env, stdout: "pipe", stderr: "pipe" });
  return { ok: proc.exitCode === 0, out: proc.stdout.toString(), err: proc.stderr.toString() };
}

function run(...command: string[]): string {
  const ran = attempt(command);
  if (!ran.ok) throw new Error(`${command.slice(0, 4).join(" ")} failed: ${ran.err.trim()}`);
  return ran.out;
}

/** The commit a tag names on the remote, through an annotated one; null when there is no such tag. */
function tagged(tag: string, remote = "origin"): string | null {
  const lines = run("git", "ls-remote", "--tags", remote, `refs/tags/${tag}`, `refs/tags/${tag}^{}`)
    .trim()
    .split("\n")
    .filter(Boolean);
  return lines.at(-1)?.split("\t")[0] ?? null;
}

const NOWHERE = /not found|manifest unknown|name unknown|denied/i;

/** The digest an image's name stands for; null when the registry has no such name. */
function digestOf(ref: string): string | null {
  const ran = attempt([
    "docker",
    "buildx",
    "imagetools",
    "inspect",
    ref,
    "--format",
    "{{.Manifest.Digest}}",
  ]);
  if (ran.ok) return ran.out.trim();
  if (NOWHERE.test(ran.err)) return null;
  throw new Error(`could not ask for ${ref}: ${ran.err.trim()}`);
}

/**
 * A version is one build of one commit. Building it a second time would put other files under the
 * names people have pinned, so only a version nobody has can be released.
 */
export function check(options: {
  asked: string;
  sha: string;
  repo: string;
  images: string[];
}): Version {
  const version = parseVersion(options.asked);
  const tag = `v${version.version}`;
  const next =
    "Release another version; to finish a run that failed, use its “Re-run failed jobs”.";
  const at = tagged(tag);
  if (at && at !== options.sha) {
    throw new Error(`${tag} is already tagged, at ${at}, and this is ${options.sha}. ${next}`);
  }
  const released = attempt(["gh", "api", `repos/${options.repo}/releases/tags/${tag}`]);
  if (released.ok) throw new Error(`${tag} is already released. ${next}`);
  if (!/HTTP 404/.test(released.err)) {
    throw new Error(`could not ask whether ${tag} is released: ${released.err.trim()}`);
  }
  for (const image of options.images) {
    if (digestOf(`${image}:${version.version}`)) {
      throw new Error(`${image}:${version.version} is already published. ${next}`);
    }
  }
  return version;
}

const PLATFORMS = ["linux/amd64", "linux/arm64"];

type Index = {
  digest?: string;
  manifests?: { platform?: { os?: string; architecture?: string } }[];
};

/**
 * One index over the images built for each architecture. It is pushed by its own digest, which is
 * the hash of what buildx would push, so it has no name until `name` gives it one.
 */
export function joinImage(image: string, digests: string[]): string {
  const parts = digests.map((digest) => `${image}@${digest}`);
  const index = run("docker", "buildx", "imagetools", "create", "--dry-run", ...parts);
  const hash = new Bun.CryptoHasher("sha256").update(index.replace(/\n$/, "")).digest("hex");
  const digest = `sha256:${hash}`;
  run("docker", "buildx", "imagetools", "create", "--tag", `${image}@${digest}`, ...parts);
  const pushed = JSON.parse(
    run(
      "docker",
      "buildx",
      "imagetools",
      "inspect",
      `${image}@${digest}`,
      "--format",
      "{{json .Manifest}}",
    ),
  ) as Index;
  const has = (pushed.manifests ?? []).map(
    (one) => `${one.platform?.os}/${one.platform?.architecture}`,
  );
  if (pushed.digest !== digest || !PLATFORMS.every((one) => has.includes(one))) {
    throw new Error(`${image}@${digest} is not an image for ${PLATFORMS.join(" and ")}: ${has}`);
  }
  return digest;
}

/**
 * Gives the images, as `name@sha256:…`, the tags people pull: the version on all of them, and only
 * then what moves (`0.5`, `latest`), for a full release. Nothing is named unless all of it can be, and
 * a version's tag that is there already is left, or refused when it is another image.
 */
export function nameImages(asked: string, images: string[]): string[] {
  const { version, majorMinor, prerelease } = parseVersion(asked);
  const all = images.map((one) => {
    const [name = "", digest = ""] = one.split("@");
    if (digestOf(one) !== digest) throw new Error(`${one} is not in the registry`);
    const taken = digestOf(`${name}:${version}`);
    if (taken && taken !== digest) {
      throw new Error(`${name}:${version} is already another image, ${taken}, and stays that`);
    }
    return { name, digest };
  });
  const named: string[] = [];
  for (const tags of [[version], prerelease ? [] : [majorMinor, "latest"]]) {
    for (const { name, digest } of all) {
      const refs = tags.map((tag) => `${name}:${tag}`);
      if (refs.length === 0) continue;
      const flags = refs.flatMap((ref) => ["--tag", ref]);
      run("docker", "buildx", "imagetools", "create", ...flags, `${name}@${digest}`);
      // The digest is what was signed, scanned and tried: a name for anything else is a failure.
      for (const ref of refs) {
        if (digestOf(ref) !== digest) throw new Error(`${ref} is not ${digest}`);
      }
      named.push(...refs);
    }
  }
  return named;
}

type GitHubRelease = {
  id: number;
  tag_name: string;
  draft: boolean;
  html_url: string;
  assets: { name: string; size: number; digest?: string | null }[];
};

/** The releases with this tag; a draft is only in the list, never at its tag. */
function releasesFor(repo: string, tag: string): GitHubRelease[] {
  const all = JSON.parse(
    run("gh", "api", `repos/${repo}/releases?per_page=100`),
  ) as GitHubRelease[];
  return all.filter((one) => one.tag_name === tag);
}

/**
 * What somebody wrote about a version, as `<version>.md`: what is new, and what to do. It comes before the
 * pull requests GitHub lists, which say nothing of what landed on `main` without one (ADR-0065).
 */
const NOTES = join(import.meta.dir, "..", ".github", "release-notes");

/** The draft, made anew each time, holding exactly the files of a directory. */
export function draft(options: {
  asked: string;
  sha: string;
  repo: string;
  dir: string;
  notes?: string;
}): string {
  const { version, prerelease } = parseVersion(options.asked);
  const { repo, sha, dir, notes = NOTES } = options;
  const tag = `v${version}`;
  for (const old of releasesFor(repo, tag)) {
    if (!old.draft) throw new Error(`${tag} is already released: ${old.html_url}`);
    run("gh", "api", "-X", "DELETE", `repos/${repo}/releases/${old.id}`);
  }
  const names = readdirSync(dir).sort();
  const written = join(notes, `${version.replace(/-.*/, "")}.md`);
  run(
    ...["gh", "release", "create", tag, "--repo", repo, "--draft", "--target", sha],
    ...["--title", tag, ...(existsSync(written) ? ["--notes-file", written] : [])],
    ...["--generate-notes", ...(prerelease ? ["--prerelease"] : [])],
    ...names.map((name) => join(dir, name)),
  );
  const [made] = releasesFor(repo, tag);
  for (const name of names) {
    const there = made?.assets.find((one) => one.name === name);
    const bytes = readFileSync(join(dir, name));
    const digest = `sha256:${new Bun.CryptoHasher("sha256").update(bytes).digest("hex")}`;
    if (
      !there ||
      there.size !== statSync(join(dir, name)).size ||
      (there.digest ?? digest) !== digest
    ) {
      throw new Error(`the draft does not have ${name} as it is here`);
    }
  }
  return made?.html_url ?? "";
}

/** The draft becomes the release: GitHub makes the tag, at the commit everything was built from. */
export function publish(options: { asked: string; sha: string; repo: string }): string {
  const { version, prerelease } = parseVersion(options.asked);
  const tag = `v${version}`;
  const [release] = releasesFor(options.repo, tag);
  if (!release) throw new Error(`there is no draft of ${tag}`);
  if (release.draft) {
    run(
      ...["gh", "api", "-X", "PATCH", `repos/${options.repo}/releases/${release.id}`],
      ...["-F", "draft=false", "-f", `make_latest=${!prerelease}`],
    );
  }
  const at = tagged(tag);
  if (at !== options.sha) throw new Error(`${tag} is at ${at}, and this release is ${options.sha}`);
  return tag;
}

/**
 * Publishes the packages in a directory (`<name>-<version>.tgz`). npm takes a version once, so one the
 * registry already has is left, which lets a run that failed after the first of them be finished; a
 * registry that does not answer is an error and not a package that is missing.
 */
export async function publishNpm(options: {
  asked: string;
  dir: string;
  registry?: string;
}): Promise<string[]> {
  const { version, prerelease } = parseVersion(options.asked);
  const registry = (options.registry ?? "https://registry.npmjs.org").replace(/\/$/, "");
  const ending = `-${version}.tgz`;
  const said: string[] = [];
  for (const file of readdirSync(options.dir).sort()) {
    if (!file.endsWith(ending)) throw new Error(`${file} is not a package of ${version}`);
    const name = file.slice(0, -ending.length);
    const tarball = join(options.dir, file);
    const answer = await fetch(`${registry}/${name}/${version}`);
    if (answer.ok) {
      const { dist } = (await answer.json()) as { dist?: { integrity?: string } };
      const hash = new Bun.CryptoHasher("sha512").update(readFileSync(tarball)).digest("base64");
      if (dist?.integrity !== `sha512-${hash}`) {
        throw new Error(`${name}@${version} is on npm already, and is not this package`);
      }
      said.push(`${name}@${version} is on npm already`);
      continue;
    }
    if (answer.status !== 404) {
      throw new Error(`npm did not say whether it has ${name}@${version} (${answer.status})`);
    }
    run(
      ...["npm", "publish", tarball, "--registry", registry, "--provenance", "--access", "public"],
      ...["--tag", prerelease ? "next" : "latest"],
    );
    said.push(`published ${name}@${version}`);
  }
  return said;
}

/** What GitHub calls the end of a job. */
export type Result = "success" | "failure" | "cancelled" | "skipped";

/** What the run published, by what its jobs did rather than by what they were for. */
export function summary(options: {
  asked: string;
  owner: string;
  results: Record<string, Result | undefined>;
}): string {
  const { version, prerelease } = parseVersion(options.asked);
  const { results, owner } = options;
  const line = (job: string, what: string, done: string, skipped: string): string => {
    const result = results[job];
    if (result === "success") return `- ${what}: ${done}`;
    // A job is skipped too when one it waits for has failed.
    const chosen = result === "skipped" && results.publish === "success";
    return `- ${what}: **${chosen ? skipped : `not done (${result ?? "never started"})`}**`;
  };
  const moving = prerelease ? "" : `, \`${parseVersion(version).majorMinor}\` and \`latest\``;
  const rest = prerelease ? "left as they are for a pre-release" : "skipped";
  return `${[
    `### What v${version} published`,
    "",
    line(
      "names",
      "Images",
      `\`ghcr.io/${owner}/perch\` and \`perch-{api,runner,caddy}\` at \`${version}\`${moving}`,
      rest,
    ),
    line(
      "publish",
      "GitHub release",
      "binaries, desktop apps, SBOMs, all under one signed `SHA256SUMS`",
      rest,
    ),
    line(
      "npm",
      "npm",
      "`perch-dev`, `perch-bot-sdk`",
      "off: it needs the `NPM_TOKEN` secret and the `NPM_PUBLISH=on` variable",
    ),
    line(
      "manifests",
      "nix and Homebrew",
      "`flake.nix` and `Formula/perch.rb` on the default branch name this release",
      rest,
    ),
    line("docs", "Docs site", "its deploy was started", rest),
    "- winget, AUR: their manifests are on the release, and are not published",
    "",
    results.publish === "success"
      ? "See `docs/install.md` for which lanes work today."
      : "The version is not released. What failed can be run again with “Re-run failed jobs”.",
  ].join("\n")}\n`;
}

/** The digests a directory's files are called by, which is how one job hands them to another. */
const digestsIn = (dir: string) => readdirSync(dir).map((name) => `sha256:${name}`);

const linesIn = (dir: string) =>
  readdirSync(dir)
    .sort()
    .flatMap((name) => readFileSync(join(dir, name), "utf8").trim().split("\n"));

function output(name: string, value: string | boolean): void {
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `${name}=${value}\n`);
  console.log(`${name}: ${value}`);
}

if (import.meta.main) {
  const { values, positionals } = parseArgs({
    args: process.argv.slice(2),
    allowPositionals: true,
    options: {
      version: { type: "string", default: "" },
      sha: { type: "string", default: "" },
      repo: { type: "string", default: "" },
      dir: { type: "string", default: "" },
      image: { type: "string", multiple: true, default: [] },
      registry: { type: "string" },
    },
  });
  const [command] = positionals;
  const { version: asked, sha, repo, dir, image: images, registry } = values;
  try {
    switch (command) {
      case "check": {
        const found = check({ asked, sha, repo, images });
        output("version", found.version);
        output("prerelease", found.prerelease);
        break;
      }
      case "join":
        output("digest", joinImage(images[0] ?? "", digestsIn(dir)));
        break;
      case "draft":
        console.log(`drafted: ${draft({ asked, sha, repo, dir })}`);
        break;
      case "name":
        console.log(nameImages(asked, linesIn(dir)).join("\n"));
        break;
      case "publish":
        console.log(`${publish({ asked, sha, repo })} is released`);
        break;
      case "npm":
        console.log(
          (await publishNpm({ asked, dir, ...(registry ? { registry } : {}) })).join("\n"),
        );
        break;
      case "summary": {
        const needs = JSON.parse(process.env.NEEDS ?? "{}") as Record<string, { result: Result }>;
        const results = Object.fromEntries(
          Object.entries(needs).map(([job, { result }]) => [job, result]),
        );
        const said = summary({ asked, owner: repo.split("/")[0] ?? "", results });
        console.log(said);
        if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, said);
        break;
      }
      default:
        throw new Error(`${basename(import.meta.path)}: no such command: ${command ?? ""}`);
    }
  } catch (error) {
    console.log(`::error::${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}

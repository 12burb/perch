import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parse } from "yaml";
import {
  check,
  draft,
  joinImage,
  nameImages,
  parseVersion,
  publish,
  publishNpm,
  type Result,
  summary,
} from "./release.ts";

/**
 * The release's own steps, against a git remote on this disk and stand-ins for `gh`, `docker` and `npm`
 * that keep what they were told in a file. What matters is the order of things: nothing gets a name
 * people use before all of it is there, and what has a name keeps what it stands for.
 */

const work = mkdtempSync(join(tmpdir(), "perch-release-"));
const bin = join(work, "bin");
const state = join(work, "state.json");
const { PATH } = process.env;
const cwd = process.cwd();
const IMAGE = "registry.test/o/perch";
const REPO = "o/perch";

type State = {
  /** `name@digest` and `name:tag` → the digest. */
  refs: Record<string, string>;
  /** digest → the manifest's JSON. */
  blobs: Record<string, string>;
  releases: {
    id: number;
    tag_name: string;
    draft: boolean;
    sha: string;
    html_url: string;
    latest?: boolean;
    prerelease: boolean;
    assets: { name: string; size: number; digest: string }[];
  }[];
  calls: string[];
  /** Commands that fail, by the words they contain, and what they say. */
  broken: Record<string, string>;
};

const read = () => JSON.parse(readFileSync(state, "utf8")) as State;
const change = (how: (now: State) => void) => {
  const now = read();
  how(now);
  writeFileSync(state, JSON.stringify(now));
};

/** The start every stand-in shares: it writes down its call, and fails when it was told to. */
const START = `#!/usr/bin/env bun
import { readFileSync, writeFileSync } from "node:fs";
import { basename } from "node:path";
const file = ${JSON.stringify(state)};
const s = JSON.parse(readFileSync(file, "utf8"));
const args = process.argv.slice(2);
const save = () => writeFileSync(file, JSON.stringify(s));
const fail = (why) => { save(); console.error(why); process.exit(1); };
const sha = (text) => "sha256:" + new Bun.CryptoHasher("sha256").update(text).digest("hex");
const after = (flag) => args[args.indexOf(flag) + 1];
s.calls.push([basename(process.argv[1]), ...args].join(" "));
for (const [words, why] of Object.entries(s.broken)) if (s.calls.at(-1).includes(words)) fail(why);
`;

const DOCKER = `${START}
const what = args[2];
const known = (ref) => s.refs[ref] ?? fail("ERROR: " + ref + ": not found");
if (what === "inspect") {
  const digest = known(args[3]);
  const platforms = JSON.parse(s.blobs[digest]).manifests ?? [];
  console.log(after("--format").includes("json") ? JSON.stringify({ digest, manifests: platforms }) : digest);
} else {
  const tags = args.flatMap((one, at) => (args[at - 1] === "--tag" ? [one] : []));
  const from = args.slice(3).filter((one, at, all) => !one.startsWith("--") && all[at - 1] !== "--tag");
  const parts = from.map((ref) => ({ digest: known(ref), ...JSON.parse(s.blobs[known(ref)]) }));
  const index = parts.length === 1 ? s.blobs[parts[0].digest] : JSON.stringify({ manifests: parts });
  if (args.includes("--dry-run")) console.log(index);
  for (const tag of tags) {
    const [name, digest] = tag.split("@");
    if (digest && digest !== sha(index)) fail("DIGEST_INVALID");
    s.blobs[sha(index)] = index;
    s.refs[tag] = sha(index);
    s.refs[name.replace(/:[^:/]*$/, "") + "@" + sha(index)] = sha(index);
  }
}
save();
`;

const GH = `${START}
import { execFileSync } from "node:child_process";
if (args[0] === "release") {
  const files = args.slice(args.findLastIndex((one) => one.startsWith("--")) + 1);
  const assets = files.map((path) => {
    const bytes = readFileSync(path);
    return { name: basename(path), size: bytes.length, digest: sha(bytes) };
  });
  s.releases.push({
    id: s.releases.length + 1, tag_name: args[2], draft: args.includes("--draft"), sha: after("--target"),
    html_url: "https://github.test/" + args[2], prerelease: args.includes("--prerelease"), assets,
    generated: args.includes("--generate-notes"),
    notes: args.includes("--notes-file") ? readFileSync(after("--notes-file"), "utf8") : "",
  });
} else if (args.includes("DELETE")) {
  s.releases = s.releases.filter((one) => !args.at(-1).endsWith("/" + one.id));
} else if (args.includes("PATCH")) {
  const one = s.releases.find((one) => args[3].endsWith("/" + one.id));
  one.draft = false;
  one.latest = args.includes("make_latest=true");
  execFileSync("git", ["push", "-q", "origin", one.sha + ":refs/tags/" + one.tag_name]);
} else if (args[1].includes("/releases/tags/")) {
  const one = s.releases.find((one) => !one.draft && args[1].endsWith("/" + one.tag_name));
  if (!one) fail("gh: Not Found (HTTP 404)");
} else {
  console.log(JSON.stringify(s.releases));
}
save();
`;

function git(...args: string[]): string {
  const proc = Bun.spawnSync(["git", ...args], {
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "A",
      GIT_AUTHOR_EMAIL: "a@example.test",
      GIT_COMMITTER_NAME: "A",
      GIT_COMMITTER_EMAIL: "a@example.test",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_SYSTEM: "/dev/null",
    },
  });
  if (proc.exitCode !== 0) throw new Error(proc.stderr.toString());
  return proc.stdout.toString().trim();
}

let sha = "";
let older = "";
const servers: { stop: (now?: boolean) => void }[] = [];

beforeEach(() => {
  rmSync(work, { recursive: true, force: true });
  mkdirSync(bin, { recursive: true });
  for (const [name, body] of [
    ["docker", DOCKER],
    ["gh", GH],
    ["npm", `${START}save();`],
  ] as const) {
    writeFileSync(join(bin, name), body);
    chmodSync(join(bin, name), 0o755);
  }
  const start: State = { refs: {}, blobs: {}, releases: [], calls: [], broken: {} };
  writeFileSync(state, JSON.stringify(start));
  process.env.PATH = `${bin}:${PATH}`;

  git("init", "-q", "--bare", join(work, "remote.git"));
  mkdirSync(join(work, "checkout"));
  process.chdir(join(work, "checkout"));
  git("init", "-q", "-b", "main");
  git("remote", "add", "origin", join(work, "remote.git"));
  git("commit", "-q", "--allow-empty", "-m", "one");
  older = git("rev-parse", "HEAD");
  git("commit", "-q", "--allow-empty", "-m", "two");
  sha = git("rev-parse", "HEAD");
  git("push", "-q", "origin", "main");
});

afterEach(() => {
  process.chdir(cwd);
  process.env.PATH = PATH;
  while (servers.length > 0) servers.pop()?.stop(true);
});

afterAll(() => rmSync(work, { recursive: true, force: true }));

/** An image for one architecture in the registry, without a name, and its digest. */
function pushed(architecture: string, content = "1"): string {
  const blob = JSON.stringify({ platform: { os: "linux", architecture }, content });
  const digest = `sha256:${new Bun.CryptoHasher("sha256").update(blob).digest("hex")}`;
  change((s) => {
    s.blobs[digest] = blob;
    s.refs[`${IMAGE}@${digest}`] = digest;
  });
  return digest;
}

describe("which version", () => {
  test("a version is three numbers and perhaps a suffix, with or without the v", () => {
    expect(parseVersion("v1.20.3")).toEqual({
      version: "1.20.3",
      majorMinor: "1.20",
      prerelease: false,
    });
    expect(parseVersion("0.5.0-rc.1")).toEqual({
      version: "0.5.0-rc.1",
      majorMinor: "0.5",
      prerelease: true,
    });
    for (const wrong of ["", "1.2", "latest", "1.2.3 --draft", "1.2.3\nx=1", "vv1.2.3"]) {
      expect(() => parseVersion(wrong), wrong).toThrow("not a version");
    }
  });

  const options = (asked = "0.5.0") => ({ asked, sha, repo: REPO, images: [IMAGE] });

  test("one nobody has can be released, and one that is tagged at this very commit", () => {
    expect(check(options()).version).toBe("0.5.0");
    // A tag was pushed: that is what started the run.
    git("tag", "-a", "v0.5.0", "-m", "v0.5.0");
    git("push", "-q", "origin", "v0.5.0");
    expect(check(options("v0.5.0")).version).toBe("0.5.0");
  });

  test("one that is tagged at another commit, released, or an image's name is refused", () => {
    git("tag", "v0.4.0", older);
    git("push", "-q", "origin", "v0.4.0");
    expect(() => check(options("0.4.0"))).toThrow(`already tagged, at ${older}`);

    change((s) => {
      s.releases.push({
        ...{ id: 9, tag_name: "v0.4.1", draft: false, sha, html_url: "" },
        ...{ prerelease: false, assets: [] },
      });
    });
    expect(() => check(options("0.4.1"))).toThrow("v0.4.1 is already released");

    const digest = pushed("amd64");
    change((s) => {
      s.refs[`${IMAGE}:0.4.2`] = digest;
    });
    expect(() => check(options("0.4.2"))).toThrow(`${IMAGE}:0.4.2 is already published`);
  });

  test("no answer is not a yes", () => {
    change((s) => {
      s.broken["/releases/tags/"] = "gh: Bad Gateway (HTTP 502)";
    });
    expect(() => check(options())).toThrow("could not ask whether v0.5.0 is released");
    change((s) => {
      s.broken = { imagetools: "ERROR: dial tcp: i/o timeout" };
    });
    expect(() => check(options())).toThrow("could not ask for");
  });
});

describe("the images", () => {
  test("two architectures become one image that has a digest and no name", () => {
    const digest = joinImage(IMAGE, [pushed("amd64"), pushed("arm64")]);
    expect(read().refs[`${IMAGE}@${digest}`]).toBe(digest);
    expect(Object.keys(read().refs).filter((ref) => !ref.includes("@"))).toEqual([]);
    expect(() => joinImage(IMAGE, [pushed("amd64"), pushed("amd64", "2")])).toThrow(
      "is not an image for linux/amd64 and linux/arm64",
    );
  });

  test("the version is on every image before anything that moves is on one", () => {
    const one = `${IMAGE}@${joinImage(IMAGE, [pushed("amd64"), pushed("arm64")])}`;
    const two = `${IMAGE}@${joinImage(IMAGE, [pushed("amd64", "2"), pushed("arm64", "2")])}`;
    const other = two.replace("/perch@", "/perch-api@");
    change((s) => {
      s.refs[other] = other.split("@")[1] ?? "";
    });
    expect(nameImages("0.5.0", [one, other])).toEqual([
      `${IMAGE}:0.5.0`,
      `${IMAGE}-api:0.5.0`,
      `${IMAGE}:0.5`,
      `${IMAGE}:latest`,
      `${IMAGE}-api:0.5`,
      `${IMAGE}-api:latest`,
    ]);
    // Finished again after a failure further on: the same names, and nothing to refuse.
    expect(nameImages("0.5.0", [one, other])).toHaveLength(6);
    // A pre-release has its own name and moves nothing.
    expect(nameImages("0.6.0-rc.1", [other, one])).toEqual([
      `${IMAGE}-api:0.6.0-rc.1`,
      `${IMAGE}:0.6.0-rc.1`,
    ]);
  });

  test("one image that is missing, or a version that is another image, and none is named", () => {
    const one = `${IMAGE}@${joinImage(IMAGE, [pushed("amd64"), pushed("arm64")])}`;
    const missing = `${IMAGE}-api@sha256:${"0".repeat(64)}`;
    expect(() => nameImages("0.5.0", [one, missing])).toThrow("is not in the registry");
    const before = pushed("amd64", "last year's");
    change((s) => {
      s.refs[`${IMAGE}:0.5.0`] = before;
    });
    expect(() => nameImages("0.5.0", [one])).toThrow("is already another image");
    expect(read().refs[`${IMAGE}:0.5.0`]).toBe(before);
    expect(read().refs[`${IMAGE}:latest`]).toBeUndefined();
  });
});

describe("the GitHub release", () => {
  const files = () => {
    const dir = join(work, "assets");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "perch-linux-x64"), "a perch");
    writeFileSync(join(dir, "SHA256SUMS"), "sums");
    return dir;
  };

  test("is a draft with every file until it is published, and then it is the tag", () => {
    const options = { asked: "0.5.0", sha, repo: REPO, dir: files() };
    draft(options);
    expect(read().releases).toMatchObject([{ tag_name: "v0.5.0", draft: true, prerelease: false }]);
    expect(git("ls-remote", "--tags", "origin")).toBe("");
    // A second try replaces what the first left, rather than adding to it.
    draft(options);
    expect(read().releases).toHaveLength(1);
    expect(
      read()
        .releases[0]?.assets.map((one) => one.name)
        .sort(),
    ).toEqual(["SHA256SUMS", "perch-linux-x64"]);

    expect(publish(options)).toBe("v0.5.0");
    expect(read().releases).toMatchObject([{ draft: false, latest: true }]);
    expect(git("ls-remote", "--tags", "origin")).toContain(sha);
    // Finished again: it is there, and stays as it is.
    expect(publish(options)).toBe("v0.5.0");
    expect(() => draft(options)).toThrow("v0.5.0 is already released");
    expect(read().releases).toHaveLength(1);
  });

  test("a pre-release is one, and does not become the latest", () => {
    const options = { asked: "0.6.0-rc.1", sha, repo: REPO, dir: files() };
    draft(options);
    publish(options);
    expect(read().releases).toMatchObject([{ prerelease: true, latest: false }]);
  });

  test("says first what was written about the version, and a pre-release says its version's", () => {
    const notes = join(work, "notes");
    mkdirSync(notes, { recursive: true });
    writeFileSync(join(notes, "0.5.0.md"), "Back up first.");
    const options = { sha, repo: REPO, dir: files(), notes };
    for (const asked of ["0.5.0-rc.1", "0.5.0", "0.5.1"]) draft({ ...options, asked });
    expect(read().releases).toMatchObject([
      { tag_name: "v0.5.0-rc.1", notes: "Back up first.", generated: true },
      { tag_name: "v0.5.0", notes: "Back up first.", generated: true },
      { tag_name: "v0.5.1", notes: "", generated: true },
    ]);
    expect(read().releases[2]?.assets).toHaveLength(2);
  });

  test("a file that did not arrive whole fails the draft", () => {
    const options = { asked: "0.5.0", sha, repo: REPO, dir: files() };
    writeFileSync(join(bin, "gh"), GH.replace("size: bytes.length", "size: bytes.length - 1"));
    expect(() => draft(options)).toThrow("the draft does not have SHA256SUMS as it is here");
  });
});

describe("the npm packages", () => {
  /** A registry that knows these, as `name/version` → the tarball's integrity, or a status. */
  function registry(has: Record<string, string | number>): string {
    const server = Bun.serve({
      port: 0,
      fetch(request) {
        const known = has[new URL(request.url).pathname.slice(1)];
        if (typeof known === "number") return new Response("", { status: known });
        if (!known) return new Response("{}", { status: 404 });
        return Response.json({ dist: { integrity: known } });
      },
    });
    servers.push(server);
    return `http://127.0.0.1:${server.port}`;
  }
  const integrity = (text: string) =>
    `sha512-${new Bun.CryptoHasher("sha512").update(text).digest("base64")}`;
  const packages = () => {
    const dir = join(work, "npm");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "perch-bot-sdk-0.5.0.tgz"), "the sdk");
    writeFileSync(join(dir, "perch-dev-0.5.0.tgz"), "perch");
    return dir;
  };
  const published = () => read().calls.filter((one) => one.startsWith("npm publish"));

  test("one the registry has is left, and the rest are published", async () => {
    const dir = packages();
    const url = registry({ "perch-bot-sdk/0.5.0": integrity("the sdk") });
    expect(await publishNpm({ asked: "0.5.0", dir, registry: url })).toEqual([
      "perch-bot-sdk@0.5.0 is on npm already",
      "published perch-dev@0.5.0",
    ]);
    expect(published()).toHaveLength(1);
    expect(published()[0]).toContain("perch-dev-0.5.0.tgz");
    expect(published()[0]).toContain("--tag latest");
  });

  test("other contents under this version, or a registry that is down, is an error", async () => {
    const dir = packages();
    const other = registry({ "perch-bot-sdk/0.5.0": integrity("something else") });
    await expect(publishNpm({ asked: "0.5.0", dir, registry: other })).rejects.toThrow(
      "is on npm already, and is not this package",
    );
    const down = registry({ "perch-bot-sdk/0.5.0": 503 });
    await expect(publishNpm({ asked: "0.5.0", dir, registry: down })).rejects.toThrow(
      "npm did not say whether it has perch-bot-sdk@0.5.0 (503)",
    );
    expect(published()).toEqual([]);
  });
});

describe("the summary", () => {
  const say = (results: Record<string, Result>, asked = "0.5.0") =>
    summary({ asked, owner: "o", results });
  const ALL = {
    names: "success",
    publish: "success",
    npm: "success",
    manifests: "success",
    docs: "success",
  } as const;

  test("says what happened", () => {
    const whole = say(ALL);
    expect(whole).toContain("name this release");
    expect(whole).toContain("`latest`");
    expect(whole).not.toContain("**");
    expect(say({ ...ALL, npm: "skipped" })).toContain("npm: **off: it needs the `NPM_TOKEN`");
  });

  test("a pre-release moves neither nix nor `latest`", () => {
    const early = say({ ...ALL, manifests: "skipped", docs: "skipped" }, "0.5.0-rc.1");
    expect(early).toContain("nix and Homebrew: **left as they are for a pre-release**");
    expect(early).not.toContain("name this release");
    expect(early).not.toContain("`latest`");
  });

  test("what failed, and what waited for it, is not said to be there", () => {
    const failed = say({ ...ALL, manifests: "failure" });
    expect(failed).toContain("nix and Homebrew: **not done (failure)**");
    expect(failed).toContain("GitHub release: binaries");
    const early = say({
      ...{ names: "failure", publish: "skipped", npm: "skipped" },
      ...{ manifests: "skipped", docs: "skipped" },
    });
    expect(early).toContain("GitHub release: **not done (skipped)**");
    expect(early).toContain("npm: **not done (skipped)**");
    expect(early).toContain("The version is not released.");
  });
});

/**
 * release.yml itself. GitHub is the only place it runs, so what is held here is its shape: what waits for
 * what, and who is given which key.
 */
describe("the release workflow (ADR-0226)", () => {
  type Step = {
    name?: string;
    uses?: string;
    run?: string;
    with?: Record<string, string | boolean>;
    env?: Record<string, string>;
  };
  type Job = {
    needs?: string | string[];
    if?: string;
    env?: Record<string, string>;
    permissions?: Record<string, string>;
    strategy?: { matrix: { include?: Record<string, string>[] } };
    steps: Step[];
  };
  const root = resolve(import.meta.dir, "..");
  const workflow = (name: string) =>
    parse(readFileSync(join(root, ".github", "workflows", name), "utf8")) as {
      on: { workflow_dispatch?: { inputs?: Record<string, unknown> } };
      env?: Record<string, string>;
      concurrency?: { group: string; "cancel-in-progress": boolean };
      jobs: Record<string, Job>;
    };
  const release = workflow("release.yml");
  const { jobs } = release;
  const steps = Object.entries(jobs).flatMap(([job, { steps }]) =>
    steps.map((step) => ({ job, ...step })),
  );

  /** Every job that has ended well before this one starts. */
  const before = (job: string): Set<string> => {
    const direct = [jobs[job]?.needs ?? []].flat();
    return new Set(direct.flatMap((one) => [one, ...before(one)]));
  };
  const jobOf = (words: string): string => {
    const found = steps.filter((one) => one.run?.includes(words)).map((one) => one.job);
    expect(found, words).toHaveLength(1);
    return found[0] ?? "";
  };
  const position = (job: string, is: (step: Step) => boolean): number => {
    const at = jobs[job]?.steps.findIndex(is) ?? -1;
    expect(at, job).toBeGreaterThan(-1);
    return at;
  };

  test("nothing is built before the version is known to be free, and one release runs at a time", () => {
    const check = jobOf("release.ts check");
    for (const job of Object.keys(jobs)) {
      if (job !== check) expect([...before(job)], job).toContain(check);
    }
    expect(release.concurrency).toEqual({ group: "release", "cancel-in-progress": false });
  });

  test("everything is built, tried, scanned and signed before anything has a name people use", () => {
    const names = jobOf("release.ts name");
    const made = [
      "artifacts",
      "try",
      "desktop",
      "image-builds",
      "images",
      jobOf("release.ts draft"),
    ];
    for (const job of made) expect([...before(names)], job).toContain(job);
    // In this order: the images a new perch asks for, the release, and what points at it.
    const publish = jobOf("release.ts publish");
    expect([...before(publish)]).toContain(names);
    for (const words of ["release.ts npm", "git push origin", "gh workflow run"]) {
      expect([...before(jobOf(words))], words).toContain(publish);
    }
    // No other step names an image or makes a release.
    for (const { run = "", uses = "", job } of steps) {
      expect(run, job).not.toMatch(/imagetools create|docker push|gh release/);
      expect(uses, job).not.toContain("gh-release");
    }
  });

  test("an image is built without a cache, pushed without a name, started and scanned", () => {
    const build = position(
      "image-builds",
      (one) => one.uses?.includes("build-push-action") === true,
    );
    const given = jobs["image-builds"]?.steps[build]?.with ?? {};
    expect(given.outputs).toContain("push-by-digest=true");
    expect(Object.keys(given)).not.toContain("tags");
    expect(Object.keys(given)).not.toContain("cache-from");
    expect(given["no-cache"]).toBe(true);
    const digest = "steps.build.outputs.digest";
    const tried = position("image-builds", (one) =>
      /try-release\.ts .*--image/.test(one.run ?? ""),
    );
    const scanned = position(
      "image-builds",
      (one) =>
        one.uses?.includes("trivy-action") === true &&
        String(one.with?.["image-ref"]).includes(digest),
    );
    const handedOver = position(
      "image-builds",
      (one) => one.env?.DIGEST?.includes(digest) === true,
    );
    expect(tried).toBeGreaterThan(build);
    expect(scanned).toBeGreaterThan(build);
    expect(handedOver).toBeGreaterThan(Math.max(tried, scanned));
  });

  test("each binary build-cli.ts makes is run on a machine of its own kind, and so are the npm packages", () => {
    const list = /export const TARGETS = \[([^\]]*)\]/.exec(
      readFileSync(join(root, "scripts", "build-cli.ts"), "utf8"),
    )?.[1];
    const targets = [...(list ?? "").matchAll(/"bun-([^"]+)"/g)].map((one) => one[1] ?? "");
    expect(targets).toHaveLength(5);
    const tried = jobs.try?.strategy?.matrix.include ?? [];
    expect(tried.map((one) => one.binary?.replace(/^perch-|\.exe$/g, "")).sort()).toEqual(
      targets.sort(),
    );
    const machines = tried.map((one) => one.os ?? "");
    expect(new Set(machines).size).toBe(tried.length);
    expect(steps.filter((one) => one.run?.includes("--npm release/npm"))).toHaveLength(1);
    expect([...before(jobOf("release.ts npm"))]).toContain("try");
  });

  test("a secret is given to the step that uses it, and to no other", () => {
    // A yes or no about one is not the secret.
    const reads = (env: Record<string, string> = {}) =>
      Object.values(env).filter((one) => /secrets\./.test(one) && !/secrets\.\w+ != ''/.test(one));
    expect(reads(release.env)).toEqual([]);
    for (const [name, job] of Object.entries(jobs)) expect(reads(job.env), name).toEqual([]);
    const npm = steps.filter((one) => JSON.stringify(one).includes("secrets.NPM_TOKEN }}"));
    expect(npm.map((one) => one.run?.split(" --")[0])).toEqual(["bun scripts/release.ts npm"]);
    // Whoever can write to the repository's packages or contents runs no action from outside
    // GitHub's, Docker's, Bun's and Sigstore's, once there is something to publish.
    for (const job of ["draft", "names", "publish", "npm", "manifests", "docs"]) {
      for (const { uses } of jobs[job]?.steps ?? []) {
        if (uses) expect(uses, job).toMatch(/^(actions|docker|oven-sh|sigstore)\//);
      }
    }
  });

  test("the summary goes by how every job after the draft ended", () => {
    const last = jobOf("release.ts summary");
    expect([...before(last)]).toEqual(
      expect.arrayContaining(["draft", "names", "publish", "npm", "manifests", "docs"]),
    );
    expect(jobs[last]?.if).toContain("always()");
    expect(JSON.stringify(jobs[last]?.steps)).toContain("toJSON(needs)");
  });

  test("the docs are deployed from the default branch, and are told which release they are for", () => {
    const start = steps.find((one) => one.run?.includes("gh workflow run docs.yml"))?.run ?? "";
    expect(start).toMatch(/--ref \$\{\{ github\.event\.repository\.default_branch \}\}/);
    expect(start).toMatch(/-f version=v\$\{\{ needs\.check\.outputs\.version \}\}/);
    const docs = workflow("docs.yml");
    expect(Object.keys(docs.on.workflow_dispatch?.inputs ?? {})).toContain("version");
    const build = docs.jobs.deploy?.steps.find((one) => one.env?.PERCH_DOCS_VERSION !== undefined);
    expect(build?.env?.PERCH_DOCS_VERSION).toMatch(/^\$\{\{ inputs\.version \}\}$/);
  });

  test("the Python SDK is generated and is one of the files (ADR-0022)", () => {
    expect(jobOf("build-python-sdk.ts")).toBe("artifacts");
    expect(steps.find((one) => one.run?.includes("build-python-sdk.ts"))?.run).toContain(
      "--out dist/assets",
    );
  });
});

/**
 * A stand-in GitHub (tasks 1.16, 1.20, 1.22): git's smart HTTP protocol over `git http-backend`,
 * plus the three REST endpoints Perch asks for — who a token speaks as, an installation token for
 * an app, and opening a pull request.
 *
 * Nothing here is a mock of Perch's own code: the clone, the push and the pull request all really
 * happen, against a repository on disk and credentials the caller can read back out of `seen`.
 * That is the point — a test can prove which credential went out, and that the one Perch keeps
 * never did.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export type StandInGitHub = {
  /** The API base: `/user`, `/repos/{owner}/{repo}/pulls`, and `/git/...` all live here. */
  url: string;
  /** The clone URL, shaped so the pull-request route can read an owner and a repo off it. */
  repoUrl: string;
  /** The personal access token this stand-in accepts, and the one an app installation mints. */
  token: string;
  installationToken: string;
  /** The account a token speaks as. */
  login: string;
  /** The bare repository behind `repoUrl`, to read what a push landed. */
  bare: string;
  /** Every request it saw, so a test can prove what went out and what did not. */
  seen: { path: string; auth: string | null; method: string }[];
  /** The pull requests it will answer with, and the review comments on each (task 3.20). */
  pulls: Map<number, StandInPull>;
  /** The reviews a test submitted, in order. */
  reviews: { number: number; event: string; body: string }[];
  stop(): void;
};

/** One pull request, as much of one as the Pull Requests page reads. */
export type StandInPull = {
  number: number;
  title: string;
  branch: string;
  sha: string;
  /** Where the branch is, when that is a fork; null for a fork that is gone. */
  from?: string | null;
  /** The repository it is for, when that is known by another name than the one it was asked by. */
  into?: string;
  base?: string;
  author?: string;
  body?: string;
  comments?: { id: number; path: string; line: number; body: string; author?: string }[];
  reviews?: { id: number; state: string; body: string; author?: string }[];
  checks?: { name: string; status: string; conclusion: string | null }[];
};

export type StandInGitHubOptions = {
  /** The files the repository starts with (default: a README). */
  files?: Record<string, string>;
  /** The branch they are committed on (default: main). */
  branch?: string;
  token?: string;
  login?: string;
  /** A fixed port, when something outside this process has to be told where it is. */
  port?: number;
};

/** A page of a list, as GitHub pages: 30 unless asked for more, and 100 at most. */
function pageOf<T>(url: URL, rows: T[]): { rows: T[]; more: boolean; page: number } {
  const size = Math.min(Number(url.searchParams.get("per_page") ?? 30), 100);
  const page = Number(url.searchParams.get("page") ?? 1);
  const upTo = page * size;
  return { rows: rows.slice(upTo - size, upTo), more: rows.length > upTo, page };
}

/** The same as an answer, with the `Link` that names the next one. */
function paged(url: URL, all: unknown[]): Response {
  const { rows, more, page } = pageOf(url, all);
  const next = new URL(url);
  next.searchParams.set("page", String(page + 1));
  return Response.json(rows, more ? { headers: { link: `<${next}>; rel="next"` } } : undefined);
}

function indexOfDoubleCrlf(bytes: Uint8Array): number {
  for (let i = 0; i + 3 < bytes.length; i++) {
    if (bytes[i] === 13 && bytes[i + 1] === 10 && bytes[i + 2] === 13 && bytes[i + 3] === 10) {
      return i;
    }
  }
  return -1;
}

/**
 * `git http-backend` as CGI, which is how a real git host serves the smart protocol. Served under
 * /git/{owner}/{repo} so the pull-request route can read an owner and a repo off the URL.
 */
async function gitHttpBackend(
  request: Request,
  url: URL,
  root: string,
  prefix: string,
): Promise<Response> {
  const body = request.method === "POST" ? new Uint8Array(await request.arrayBuffer()) : undefined;
  const proc = Bun.spawn(["git", "http-backend"], {
    env: {
      ...process.env,
      GIT_PROJECT_ROOT: root,
      GIT_HTTP_EXPORT_ALL: "1",
      REQUEST_METHOD: request.method,
      PATH_INFO: `/origin.git${url.pathname.slice(prefix.length)}`,
      QUERY_STRING: url.search.slice(1),
      CONTENT_TYPE: request.headers.get("content-type") ?? "",
      REMOTE_USER: "perch",
      HTTP_CONTENT_ENCODING: request.headers.get("content-encoding") ?? "",
    },
    stdin: body ? "pipe" : "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  if (body && proc.stdin) {
    proc.stdin.write(body);
    await proc.stdin.end();
  }
  const out = new Uint8Array(await new Response(proc.stdout).arrayBuffer());
  await proc.exited;
  // CGI: headers, a blank line, then the body.
  const separator = indexOfDoubleCrlf(out);
  if (separator < 0) return new Response(out, { status: 200 });
  const headers = new Headers();
  let status = 200;
  for (const line of new TextDecoder().decode(out.subarray(0, separator)).split("\r\n")) {
    const colon = line.indexOf(":");
    if (colon < 0) continue;
    const name = line.slice(0, colon).trim();
    const value = line.slice(colon + 1).trim();
    if (name.toLowerCase() === "status") status = Number.parseInt(value, 10) || 200;
    else headers.set(name, value);
  }
  return new Response(out.subarray(separator + 4), { status, headers });
}

const PREFIX = "/git/o/r";

/** Starts the stand-in, with a repository already committed on its default branch. */
export async function startStandInGitHub(
  options: StandInGitHubOptions = {},
): Promise<StandInGitHub> {
  const token = options.token ?? "github_pat_11ABCDE0000secret0000wxyz";
  const installationToken = "ghs_minted_for_this_call";
  const login = options.login ?? "octocat";
  const branch = options.branch ?? "main";
  const files = options.files ?? { "README.md": "# origin\n" };

  const root = mkdtempSync(join(tmpdir(), "perch-origin-"));
  const work = join(root, "work");
  const bare = join(root, "origin.git");
  const run = (cwd: string, ...args: string[]) => {
    const out = Bun.spawnSync(["git", ...args], { cwd });
    if (out.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${out.stderr.toString()}`);
  };
  Bun.spawnSync(["git", "init", "--bare", "-b", branch, bare]);
  Bun.spawnSync(["git", "init", "-b", branch, work]);
  for (const [path, content] of Object.entries(files)) {
    await Bun.write(join(work, path), content);
  }
  run(work, "config", "user.email", "origin@perch.test");
  run(work, "config", "user.name", "Origin");
  run(work, "add", "-A");
  run(work, "commit", "-m", "first");
  run(work, "remote", "add", "origin", bare);
  run(work, "push", "-u", "origin", branch);
  // A push over HTTP needs this on the receiving end, the way a real host is configured.
  run(bare, "config", "http.receivepack", "true");

  const seen: StandInGitHub["seen"] = [];
  const pulls = new Map<number, StandInPull>();
  const reviews: { number: number; event: string; body: string }[] = [];
  const server = Bun.serve({
    port: options.port ?? 0,
    hostname: "127.0.0.1",
    // Async because opening a pull request reads its body: everything else answers immediately.
    async fetch(request) {
      const url = new URL(request.url);
      const auth = request.headers.get("authorization");
      seen.push({ path: url.pathname, auth, method: request.method });
      // The repository itself, behind the same credentials — so both the clone and the push really
      // happen, with whatever git was handed.
      if (url.pathname.startsWith("/git/")) {
        const basic = auth?.startsWith("Basic ") ? atob(auth.slice(6)) : "";
        const password = basic.slice(basic.indexOf(":") + 1);
        if (password !== installationToken && password !== token) {
          return new Response("no", {
            status: 401,
            headers: { "www-authenticate": 'Basic realm="git"' },
          });
        }
        return gitHttpBackend(request, url, root, PREFIX);
      }
      // The app lane: a JWT signed by the app's key buys an installation token.
      if (url.pathname.endsWith("/access_tokens")) {
        if (!auth?.startsWith("Bearer ey")) {
          return Response.json({ message: "no jwt" }, { status: 401 });
        }
        return Response.json({
          token: installationToken,
          expires_at: new Date(Date.now() + 3_600_000).toISOString(),
          repository_selection: "selected",
        });
      }
      // The Pull Requests page (task 3.20): the list, one of them, its inline comments, its
      // reviews, the checks on its head commit, and a review being submitted.
      const authorized = auth === `Bearer ${installationToken}` || auth === `Bearer ${token}`;
      const pull = /\/pulls\/(\d+)(\/(comments|reviews))?$/.exec(url.pathname);
      if (pull && request.method === "GET") {
        if (!authorized) return Response.json({ message: "Bad credentials" }, { status: 401 });
        const row = pulls.get(Number(pull[1]));
        if (!row) return Response.json({ message: "Not Found" }, { status: 404 });
        if (pull[3] === "comments") {
          const newest = url.searchParams.get("direction") === "desc";
          const said = [...(row.comments ?? [])].sort((a, b) =>
            newest ? b.id - a.id : a.id - b.id,
          );
          return paged(
            url,
            said.map((one) => ({
              id: one.id,
              path: one.path,
              line: one.line,
              body: one.body,
              user: { login: one.author ?? "reviewer" },
              diff_hunk: `@@ -${one.line},1 +${one.line},1 @@`,
            })),
          );
        }
        if (pull[3] === "reviews") {
          return paged(
            url,
            (row.reviews ?? []).map((one) => ({
              id: one.id,
              state: one.state,
              body: one.body,
              user: { login: one.author ?? "reviewer" },
            })),
          );
        }
        return Response.json(wirePull(row));
      }
      if (pull && pull[3] === "reviews" && request.method === "POST") {
        if (!authorized) return Response.json({ message: "Bad credentials" }, { status: 401 });
        return request.json().then((raw) => {
          const said = raw as { event?: string; body?: string };
          reviews.push({
            number: Number(pull[1]),
            event: said.event ?? "",
            body: said.body ?? "",
          });
          return Response.json(
            { id: 900 + reviews.length, state: said.event ?? "" },
            { status: 200 },
          );
        });
      }
      const checks = /\/commits\/([^/]+)\/check-runs$/.exec(url.pathname);
      if (checks && request.method === "GET") {
        if (!authorized) return Response.json({ message: "Bad credentials" }, { status: 401 });
        const row = [...pulls.values()].find((one) => one.sha === checks[1]);
        const runs = (row?.checks ?? []).map((one) => ({
          name: one.name,
          status: one.status,
          conclusion: one.conclusion,
          html_url: `https://github.test/o/r/runs/${one.name}`,
        }));
        return Response.json({ total_count: runs.length, check_runs: pageOf(url, runs).rows });
      }
      if (url.pathname.endsWith("/pulls") && request.method === "GET") {
        if (!authorized) return Response.json({ message: "Bad credentials" }, { status: 401 });
        // GitHub's own default: descending, except that naming a sort makes it ascending.
        const query = url.searchParams;
        const down = (query.get("direction") ?? (query.has("sort") ? "asc" : "desc")) === "desc";
        // `head=owner:branch` is the pull requests of that one branch, and `base` those onto one.
        const head = query.get("head")?.split(":").at(-1);
        const onto = query.get("base");
        const rows = [...pulls.values()]
          .filter((one) => head === undefined || one.branch === head)
          .filter((one) => onto === null || (one.base ?? "main") === onto)
          .sort((a, b) => a.number - b.number);
        return paged(url, (down ? rows.reverse() : rows).map(wirePull));
      }
      if (url.pathname.endsWith("/pulls") && request.method === "POST") {
        if (auth !== `Bearer ${installationToken}` && auth !== `Bearer ${token}`) {
          return Response.json({ message: "Bad credentials" }, { status: 401 });
        }
        // A pull request somebody opened is one the same stand-in can list afterwards, which is
        // the only reason the Pull Requests page has anything to show in an end-to-end run.
        const body = (await request.json().catch(() => ({}))) as {
          title?: string;
          head?: string;
          base?: string;
          body?: string;
        };
        // GitHub says what is wrong with one in `errors`, not in `message`.
        const wrong =
          body.head === (body.base ?? "main")
            ? `No commits between ${body.head} and ${body.head}`
            : [...pulls.values()].some(
                  (one) =>
                    one.branch === body.head && (one.base ?? "main") === (body.base ?? "main"),
                )
              ? `A pull request already exists for o:${body.head}.`
              : null;
        if (wrong) {
          return Response.json(
            {
              message: "Validation Failed",
              errors: [{ resource: "PullRequest", code: "custom", message: wrong }],
            },
            { status: 422 },
          );
        }
        const number = pulls.size === 0 ? 7 : Math.max(...pulls.keys()) + 1;
        pulls.set(number, {
          number,
          title: body.title ?? `Pull request ${number}`,
          branch: body.head ?? "perch/work",
          sha: `sha${number}`,
          ...(body.base ? { base: body.base } : {}),
          ...(body.body ? { body: body.body } : {}),
          author: login,
        });
        return Response.json(
          { number, html_url: `https://github.test/o/r/pull/${number}` },
          { status: 201 },
        );
      }
      if (/^\/app\/installations\/[^/]+$/.test(url.pathname)) {
        if (!auth?.startsWith("Bearer ey")) {
          return Response.json({ message: "no jwt" }, { status: 401 });
        }
        return Response.json({ id: 77, account: { login } });
      }
      // An installation token speaks as no user, so GitHub has no user to answer with.
      if (url.pathname === "/user" && auth === `Bearer ${installationToken}`) {
        return Response.json(
          { message: "Resource not accessible by integration" },
          { status: 403 },
        );
      }
      if (url.pathname === "/user") {
        if (auth !== `Bearer ${token}`) {
          return Response.json({ message: "Bad credentials" }, { status: 401 });
        }
        return new Response(JSON.stringify({ login }), {
          headers: { "content-type": "application/json", "x-oauth-scopes": "repo, read:org" },
        });
      }
      return Response.json({ message: "Not Found" }, { status: 404 });
    },
  });
  const url = `http://127.0.0.1:${server.port}`;
  return {
    url,
    repoUrl: `${url}${PREFIX}`,
    token,
    installationToken,
    login,
    bare,
    seen,
    pulls,
    reviews,
    stop() {
      server.stop(true);
      rmSync(root, { recursive: true, force: true });
    },
  };
}

/** A stand-in pull request in the shape the provider answers with. */
function wirePull(row: StandInPull) {
  return {
    number: row.number,
    title: row.title,
    html_url: `https://github.test/o/r/pull/${row.number}`,
    state: "open",
    draft: false,
    body: row.body ?? "",
    head: {
      ref: row.branch,
      sha: row.sha,
      repo: row.from === null ? null : { full_name: row.from ?? "o/r" },
    },
    base: { ref: row.base ?? "main", repo: { full_name: row.into ?? "o/r" } },
    user: { login: row.author ?? "robin" },
    updated_at: new Date().toISOString(),
  };
}

/** A GitHub App's private key, in the PEM a connection is configured with. */
export async function generateAppKey(): Promise<string> {
  const pair = await crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    },
    true,
    ["sign", "verify"],
  );
  const pkcs8 = await crypto.subtle.exportKey("pkcs8", pair.privateKey);
  const body = btoa(String.fromCharCode(...new Uint8Array(pkcs8))).replace(/(.{64})/g, "$1\n");
  return `-----BEGIN PRIVATE KEY-----\n${body}\n-----END PRIVATE KEY-----\n`;
}

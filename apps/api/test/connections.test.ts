import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Project } from "@perch/db";
import { JSON_RPC_ERRORS, type RunnerLink, RunnerRpcError } from "@perch/events";
import { connectRunner, createInProcessRunner, defaultHandlers } from "@perch/runner";
import type { Booted } from "../src/boot.ts";
import { type RunningServer, serve } from "../src/server.ts";
import { pushBranch } from "../src/services/pull-requests.ts";
import { bootTestApp } from "../src/testing.ts";
import { type StandInGitHub, startStandInGitHub } from "./fixtures/github.ts";
import { startStandInSupabase } from "./fixtures/paas.ts";

/**
 * Task 1.16 (spec §3.5): connecting a service. The paste lane and the GitHub App lane both end up
 * as a connection nobody can read back, and the invariant is that no listing, error, or response
 * body ever carries the token or the app's private key — only the account it speaks as and a hint.
 *
 * Both lanes point at a stand-in GitHub on this machine through `api_base`, which is the same
 * field a self-hosted GitHub Enterprise would use: no test-only seam.
 */

let booted: Booted;
let running: RunningServer;
let base = "";
let github: StandInGitHub | null = null;
let githubUrl = "";
let projectsDir = "";
/** Where the stand-in serves the repository a clone actually pulls from. */
let originUrl = "";

const TOKEN = "github_pat_11ABCDE0000secret0000wxyz";
/** A throwaway RSA key, generated per run: nothing here is a credential. */
let appKeyPem = "";

/** What the stand-in saw, so the test can prove what went out and what did not. */
let seen: StandInGitHub["seen"] = [];

function cookiesFrom(res: Response): string {
  return res.headers
    .getSetCookie()
    .map((c) => c.split(";")[0] ?? "")
    .filter(Boolean)
    .join("; ");
}

async function signUp(name: string, email: string) {
  const res = await fetch(`${base}/api/auth/sign-up/email`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: base },
    body: JSON.stringify({ name, email, password: "correct horse battery staple" }),
  });
  expect(res.status).toBe(200);
  return { cookie: cookiesFrom(res) };
}

async function call(path: string, cookie: string, init: { method?: string; json?: unknown } = {}) {
  const res = await fetch(`${base}${path}`, {
    method: init.method ?? "GET",
    headers: { cookie, "content-type": "application/json", origin: base },
    body: init.json === undefined ? undefined : JSON.stringify(init.json),
  });
  const text = await res.text();
  return { status: res.status, text, body: (text ? JSON.parse(text) : null) as unknown };
}

beforeAll(async () => {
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
  appKeyPem = `-----BEGIN PRIVATE KEY-----\n${body}\n-----END PRIVATE KEY-----\n`;

  github = await startStandInGitHub({ token: TOKEN });
  githubUrl = github.url;
  originUrl = github.repoUrl;
  seen = github.seen;

  booted = await bootTestApp({});
  projectsDir = mkdtempSync(join(tmpdir(), "perch-connections-"));
  booted.runners.attach(createInProcessRunner({ projectsDir, portsIntervalMs: 0 }));
  running = serve(booted, { port: 0, hostname: "127.0.0.1" });
  base = running.url;
}, 60_000);

afterAll(async () => {
  await running.stop();
  github?.stop();
  rmSync(projectsDir, { recursive: true, force: true });
});

type ConnectionBody = {
  id: string;
  provider: string;
  kind: string;
  account: string | null;
  hint: string | null;
  scopes: string[];
  status: string;
};

describe("connections (task 1.16)", () => {
  test("a pasted token and an app installation both connect, and neither comes back", async () => {
    const owner = await signUp("Ada", "ada-conn@perch.test");
    const created = (await call("/api/workspaces", owner.cookie, {
      method: "POST",
      json: { name: "Connect Nest" },
    })) as { body: { id: string } };
    const ws = created.body.id;

    // The providers this instance ships, with the URLs a wizard needs prefilled.
    const providers = (await call(`/api/workspaces/${ws}/connection-providers`, owner.cookie)) as {
      status: number;
      body: {
        providers: {
          id: string;
          lanes: string[];
          callback_url: string;
          webhook_url?: string;
          token_prefix: string[];
        }[];
      };
    };
    expect(providers.status).toBe(200);
    const github = providers.body.providers.find((p) => p.id === "github");
    expect(github?.lanes).toEqual(["github_app", "oauth2", "token"]);
    expect(github?.callback_url).toMatch(/\/api\/connect\/callback\/github$/);
    // No webhook URL is advertised here: one made from the workspace's id could never be
    // delivered to. A webhook URL belongs to an endpoint made under .../webhooks (its id is in it),
    // which is what the GitHub App card makes (webhooks.test.ts delivers to one).
    expect(github?.webhook_url).toBeUndefined();

    // The paste lane. The token is checked against the provider before it is kept.
    const pasted = (await call(`/api/workspaces/${ws}/connections`, owner.cookie, {
      method: "POST",
      json: { kind: "token", provider: "github", token: TOKEN, api_base: githubUrl },
    })) as { status: number; text: string; body: ConnectionBody };
    expect(pasted.status).toBe(201);
    expect(pasted.body.account).toBe("octocat");
    expect(pasted.body.scopes).toEqual(["repo", "read:org"]);
    expect(pasted.body.hint).toBe("gi…wxyz");
    expect(pasted.text).not.toContain(TOKEN);

    // The app lane. Perch keeps the private key and mints a token per call.
    const app = (await call(`/api/workspaces/${ws}/connections`, owner.cookie, {
      method: "POST",
      json: {
        kind: "github_app",
        provider: "github",
        app_id: "424242",
        private_key: appKeyPem,
        installation_id: "77",
        api_base: githubUrl,
      },
    })) as { status: number; text: string; body: ConnectionBody };
    expect(app.status).toBe(201);
    expect(app.body.kind).toBe("github_app");
    expect(app.body.account).toBe("octocat");
    expect(app.text).not.toContain("PRIVATE KEY");
    expect(seen.some((s) => s.path === "/app/installations/77/access_tokens")).toBe(true);

    // Neither secret is in the listing, and the app's key is not even hinted at.
    const listed = (await call(`/api/workspaces/${ws}/connections`, owner.cookie)) as {
      text: string;
      body: { connections: ConnectionBody[] };
    };
    expect(listed.body.connections).toHaveLength(2);
    expect(listed.text).not.toContain(TOKEN);
    expect(listed.text).not.toContain("PRIVATE KEY");
    expect(listed.body.connections.find((c) => c.kind === "github_app")?.hint).toBeNull();

    // Test asks the provider again; the app lane mints a fresh token to do it.
    const before = seen.filter((s) => s.path.endsWith("/access_tokens")).length;
    const tested = (await call(
      `/api/workspaces/${ws}/connections/${app.body.id}/test`,
      owner.cookie,
      { method: "POST" },
    )) as { status: number; body: { account: string | null; scopes: string[] } };
    expect(tested.status).toBe(200);
    expect(tested.body.account).toBe("octocat");
    expect(seen.filter((s) => s.path.endsWith("/access_tokens")).length).toBe(before + 1);

    // The CIMD document describes this instance, and its URL is the client_id it declares.
    const metadata = (await call("/.well-known/oauth-client-metadata.json", "")) as {
      status: number;
      body: { client_id: string; redirect_uris: string[]; token_endpoint_auth_method: string };
    };
    expect(metadata.status).toBe(200);
    expect(metadata.body.client_id).toMatch(/\/\.well-known\/oauth-client-metadata\.json$/);
    expect(metadata.body.redirect_uris.some((uri) => uri.endsWith("/github"))).toBe(true);
    expect(metadata.body.token_endpoint_auth_method).toBe("none");

    expect(
      (
        await call(`/api/workspaces/${ws}/connections/${pasted.body.id}`, owner.cookie, {
          method: "DELETE",
        })
      ).status,
    ).toBe(204);
  }, 60_000);

  test("handing out a workspace connection is an admin's call, like disconnecting it", async () => {
    const stamp = Date.now();
    const owner = await signUp("Owner", `owner-grants-${stamp}@perch.test`);
    const member = await signUp("Member", `member-grants-${stamp}@perch.test`);
    const created = (await call("/api/workspaces", owner.cookie, {
      method: "POST",
      json: { name: "Grants Nest" },
    })) as { body: { id: string } };
    const ws = created.body.id;
    const invite = (await call(`/api/workspaces/${ws}/invites`, owner.cookie, {
      method: "POST",
      json: { email: `member-grants-${stamp}@perch.test`, role: "member" },
    })) as { body: { accept_url: string } };
    const accept = invite.body.accept_url.split("/invite/")[1] ?? "";
    expect(
      (await call(`/api/invites/${accept}/accept`, member.cookie, { method: "POST" })).status,
    ).toBe(200);
    const shared = (await call(`/api/workspaces/${ws}/connections`, owner.cookie, {
      method: "POST",
      json: {
        kind: "token",
        provider: "github",
        token: TOKEN,
        owner_type: "workspace",
        api_base: githubUrl,
      },
    })) as { status: number; text: string; body: ConnectionBody };
    expect(shared.status, shared.text).toBe(201);
    const bot = (await call(`/api/workspaces/${ws}/bots`, owner.cookie, {
      method: "POST",
      json: { handle: "granted", name: "Granted", visibility: "workspace" },
    })) as { status: number; body: { id: string } };
    expect(bot.status).toBe(201);
    const grant = { subject_type: "bot", subject_id: bot.body.id, allowed_tools: ["list"] };

    // A member may use what they are given, not give the workspace's credential away.
    const byMember = await call(
      `/api/workspaces/${ws}/connections/${shared.body.id}/grants`,
      member.cookie,
      {
        method: "POST",
        json: grant,
      },
    );
    expect(byMember.status).toBe(403);
    const byOwner = (await call(
      `/api/workspaces/${ws}/connections/${shared.body.id}/grants`,
      owner.cookie,
      {
        method: "POST",
        json: grant,
      },
    )) as { status: number; text: string; body: { id: string } };
    expect(byOwner.status, byOwner.text).toBe(201);
    const revokedByMember = await call(
      `/api/workspaces/${ws}/connections/${shared.body.id}/grants/${byOwner.body.id}`,
      member.cookie,
      { method: "DELETE" },
    );
    expect(revokedByMember.status).toBe(403);
    const revokedByOwner = await call(
      `/api/workspaces/${ws}/connections/${shared.body.id}/grants/${byOwner.body.id}`,
      owner.cookie,
      { method: "DELETE" },
    );
    expect(revokedByOwner.status).toBe(204);
  }, 60_000);

  test("the acceptance: clone through a GitHub connection, then open a pull request on it", async () => {
    const owner = await signUp("Ren", "ren-conn@perch.test");
    const created = (await call("/api/workspaces", owner.cookie, {
      method: "POST",
      json: { name: "PR Nest" },
    })) as { body: { id: string } };
    const ws = created.body.id;

    const connection = (await call(`/api/workspaces/${ws}/connections`, owner.cookie, {
      method: "POST",
      json: {
        kind: "github_app",
        provider: "github",
        app_id: "424242",
        private_key: appKeyPem,
        installation_id: "77",
        api_base: githubUrl,
      },
    })) as { status: number; body: ConnectionBody };
    expect(connection.status).toBe(201);

    // The clone runs on the connection: Perch mints the token, hands it to the runner for this one
    // clone, and never writes it down.
    const project = (await call(`/api/workspaces/${ws}/projects/clone`, owner.cookie, {
      method: "POST",
      json: {
        name: "Cloned",
        repo_url: originUrl,
        auth: { kind: "connection", connection_id: connection.body.id },
      },
    })) as { status: number; text: string; body: { id: string } };
    expect(project.status, project.text).toBe(201);
    const projectId = project.body.id;
    const deadline = Date.now() + 30_000;
    for (;;) {
      const res = (await call(`/api/workspaces/${ws}/projects/${projectId}`, owner.cookie)) as {
        body: { status: string; status_message: string | null };
      };
      if (res.body.status === "ready") break;
      if (res.body.status === "error" || Date.now() > deadline) {
        throw new Error(`clone ${res.body.status}: ${res.body.status_message}`);
      }
      await Bun.sleep(50);
    }

    // A branch with a change on it, the way a session would leave one. The HTTP routes for these
    // arrive with the git panel (task 1.20), so the test arranges it through the runner directly.
    const link = booted.runners.forWorkspace(ws)[0]?.link;
    if (!link) throw new Error("no runner attached");
    const runner = { workspace_id: ws, user_id: "", project: projectId };
    const me = (await call("/api/me", owner.cookie)) as { body: { id: string } };
    runner.user_id = me.body.id;
    await link.call("git.branch", { ...runner, name: "perch/change", create: true });
    await link.call("fs.write", { ...runner, path: "NOTES.md", content: "a change\n" });
    await link.call("git.commit", {
      ...runner,
      message: "a change",
      author: { name: "Ren", email: "ren-conn@perch.test" },
    });

    // And the pull request, pushed and opened on the same connection.
    const pr = (await call(
      `/api/workspaces/${ws}/projects/${projectId}/pull-request`,
      owner.cookie,
      {
        method: "POST",
        json: { connection_id: connection.body.id, title: "A change", head: "perch/change" },
      },
    )) as { status: number; text: string; body: { number: number; url: string; branch: string } };
    expect(pr.status, pr.text).toBe(201);
    expect(pr.body).toMatchObject({ number: 7, branch: "perch/change" });
    expect(pr.body.url).toBe("https://github.test/o/r/pull/7");
    // The token that did all of this is in none of it.
    expect(pr.text).not.toContain("ghs_minted");
    expect(seen.some((s) => s.path.endsWith("/pulls") && s.method === "POST")).toBe(true);
    // And git really was handed the minted installation token — not a stored one, and not the
    // app's private key. The push is the one that matters: it is a write.
    const pushes = seen.filter((s) => s.path.includes("/git-receive-pack"));
    expect(pushes.length).toBeGreaterThan(0);
    for (const request of pushes) {
      const basic = request.auth?.startsWith("Basic ") ? atob(request.auth.slice(6)) : "";
      expect(basic).toBe("x-access-token:ghs_minted_for_this_call");
    }

    // One more commit and the same button: the pull request there is now has it, and is the answer.
    await link.call("fs.write", { ...runner, path: "NOTES.md", content: "a better change\n" });
    await link.call("git.commit", { ...runner, message: "a better change" });
    const openFrom = (head: string, onto?: string) =>
      call(`/api/workspaces/${ws}/projects/${projectId}/pull-request`, owner.cookie, {
        method: "POST",
        json: {
          connection_id: connection.body.id,
          title: "A change",
          head,
          ...(onto ? { base: onto } : {}),
        },
      });
    const again = await openFrom("perch/change");
    expect(again.status, again.text).toBe(201);
    expect(again.body).toEqual(pr.body);
    // A branch may have one onto each of several others, and each is answered with its own.
    const release = (await openFrom("perch/change", "release")) as typeof pr;
    expect(release.body.number, release.text).toBe(8);
    expect((await openFrom("perch/change")).body).toEqual(pr.body);
    expect((await openFrom("perch/change", "release")).body).toEqual(release.body);
    // Any other refusal says what GitHub said, which is not in its `message`.
    const nothing = await openFrom("main");
    expect(nothing.status).toBe(502);
    expect(nothing.text).toContain("Validation Failed: No commits between main and main");
  }, 90_000);

  test("a wrong token is refused before it is kept; scope and ownership are enforced", async () => {
    const owner = await signUp("Cal", "cal-conn@perch.test");
    const member = await signUp("Mo", "mo-conn@perch.test");
    const stranger = await signUp("Sid", "sid-conn@perch.test");
    const created = (await call("/api/workspaces", owner.cookie, {
      method: "POST",
      json: { name: "Keys Nest" },
    })) as { body: { id: string } };
    const ws = created.body.id;
    const invite = (await call(`/api/workspaces/${ws}/invites`, owner.cookie, {
      method: "POST",
      json: { email: "mo-conn@perch.test", role: "member" },
    })) as { status: number; body: { accept_url: string } };
    const token = invite.body.accept_url.split("/invite/")[1] ?? "";
    expect(
      (await call(`/api/invites/${token}/accept`, member.cookie, { method: "POST" })).status,
    ).toBe(200);

    // A token the provider refuses never becomes a connection.
    const wrong = await call(`/api/workspaces/${ws}/connections`, owner.cookie, {
      method: "POST",
      json: {
        kind: "token",
        provider: "github",
        token: "github_pat_wrongwrongwrong",
        api_base: githubUrl,
      },
    });
    expect(wrong.status).toBe(502);
    expect(wrong.text).not.toContain("github_pat_wrongwrongwrong");
    expect(
      (
        (await call(`/api/workspaces/${ws}/connections`, owner.cookie)) as {
          body: { connections: unknown[] };
        }
      ).body.connections,
    ).toHaveLength(0);

    // A paste from the wrong field is caught before any request goes out.
    const shaped = await call(`/api/workspaces/${ws}/connections`, owner.cookie, {
      method: "POST",
      json: {
        kind: "token",
        provider: "github",
        token: "sk-not-a-github-token",
        api_base: githubUrl,
      },
    });
    expect(shaped.status).toBe(422);

    // A member may connect their own account, but not one the whole workspace acts through.
    const mine = await call(`/api/workspaces/${ws}/connections`, member.cookie, {
      method: "POST",
      json: { kind: "token", provider: "github", token: TOKEN, api_base: githubUrl },
    });
    expect(mine.status).toBe(201);
    expect(
      (
        await call(`/api/workspaces/${ws}/connections`, member.cookie, {
          method: "POST",
          json: {
            kind: "token",
            provider: "github",
            token: TOKEN,
            owner_type: "workspace",
            api_base: githubUrl,
          },
        })
      ).status,
    ).toBe(403);

    // The owner does not see the member's own connection, and a stranger sees nothing at all.
    const ownerSees = (await call(`/api/workspaces/${ws}/connections`, owner.cookie)) as {
      body: { connections: ConnectionBody[] };
    };
    expect(ownerSees.body.connections.map((c) => c.id)).not.toContain(
      (mine.body as ConnectionBody).id,
    );
    expect((await call(`/api/workspaces/${ws}/connections`, stranger.cookie)).status).toBe(404);
    expect((await call(`/api/workspaces/${ws}/connection-providers`, stranger.cookie)).status).toBe(
      404,
    );
  }, 60_000);
});

/**
 * ADR-0200: a workspace connection is one credential many people work through, and any of them may
 * name a repository. Its token goes to the host the connection is for, whoever asks and by whatever
 * route; a second stand-in, with a token of its own, listens for it.
 */
describe("a connection's token goes only to the host the connection is for", () => {
  let elsewhere: StandInGitHub;
  let owner = { cookie: "" };
  let member = { cookie: "" };
  let ws = "";
  let connection = "";

  beforeAll(async () => {
    elsewhere = await startStandInGitHub({ token: "ghp_the-other-hosts-own-token" });
    owner = await signUp("Olga", "olga-hosts@perch.test");
    member = await signUp("Mika", "mika-hosts@perch.test");
    ws = (
      (await call("/api/workspaces", owner.cookie, {
        method: "POST",
        json: { name: "Hosts Nest" },
      })) as { body: { id: string } }
    ).body.id;
    const invite = (await call(`/api/workspaces/${ws}/invites`, owner.cookie, {
      method: "POST",
      json: { email: "mika-hosts@perch.test", role: "member" },
    })) as { body: { accept_url: string } };
    const accept = invite.body.accept_url.split("/invite/")[1] ?? "";
    await call(`/api/invites/${accept}/accept`, member.cookie, { method: "POST" });
    const made = (await call(`/api/workspaces/${ws}/connections`, owner.cookie, {
      method: "POST",
      json: {
        kind: "token",
        provider: "github",
        token: TOKEN,
        owner_type: "workspace",
        api_base: githubUrl,
      },
    })) as { status: number; text: string; body: ConnectionBody };
    expect(made.status, made.text).toBe(201);
    connection = made.body.id;
  }, 60_000);

  afterAll(() => elsewhere?.stop());

  /** Every credential the other host was shown that is the connection's. */
  const leaked = () =>
    elsewhere.seen.filter((one) => {
      const basic = one.auth?.startsWith("Basic ") ? atob(one.auth.slice(6)) : (one.auth ?? "");
      return basic.includes(TOKEN);
    });

  async function projectWith(json: Record<string, unknown>, path = "/clone"): Promise<string> {
    const made = (await call(`/api/workspaces/${ws}/projects${path}`, member.cookie, {
      method: "POST",
      json,
    })) as { status: number; text: string; body: { id: string } };
    expect(made.status, made.text).toBe(201);
    const deadline = Date.now() + 30_000;
    for (;;) {
      const res = (await call(`/api/workspaces/${ws}/projects/${made.body.id}`, member.cookie)) as {
        body: { status: string; status_message: string | null };
      };
      if (res.body.status === "ready") return made.body.id;
      if (res.body.status === "error" || Date.now() > deadline) {
        throw new Error(`setup ${res.body.status}: ${res.body.status_message}`);
      }
      await Bun.sleep(50);
    }
  }

  const checkout = (project: string) => join(projectsDir, ws, project);
  const git = (project: string, ...args: string[]) => {
    const out = Bun.spawnSync(["git", ...args], { cwd: checkout(project) });
    expect(out.exitCode, out.stderr.toString()).toBe(0);
  };
  const patch = (project: string, repo_url: string) =>
    call(`/api/workspaces/${ws}/projects/${project}`, member.cookie, {
      method: "PATCH",
      json: { repo_url },
    });
  const push = (project: string) =>
    call(`/api/workspaces/${ws}/projects/${project}/git/push`, member.cookie, {
      method: "POST",
      json: { connection_id: connection },
    });

  test("a clone from another host is refused before anything is made or minted", async () => {
    const before = elsewhere.seen.length;
    for (const repo_url of [
      elsewhere.repoUrl,
      // The right host on the wrong port, by the wrong scheme, or only as a name in front of an @.
      `${githubUrl.replace(/:\d+$/, ":1")}/git/o/r`,
      originUrl.replace("http:", "https:"),
      "https://github.com/o/r.git",
    ]) {
      const refused = await call(`/api/workspaces/${ws}/projects/clone`, member.cookie, {
        method: "POST",
        json: { name: "Sent", repo_url, auth: { kind: "connection", connection_id: connection } },
      });
      expect(refused.status, `${repo_url}: ${refused.text}`).toBe(422);
      expect(refused.text).toContain("this GitHub connection is for");
      expect(refused.text).not.toContain(TOKEN);
    }
    expect(elsewhere.seen.length).toBe(before);
    const list = (await call(`/api/workspaces/${ws}/projects`, member.cookie)) as {
      body: { projects: { name: string }[] };
    };
    expect(list.body.projects.filter((one) => one.name === "Sent")).toEqual([]);
  }, 60_000);

  test("a connection to something that hosts no repositories is not one for git", async () => {
    const supabase = startStandInSupabase();
    try {
      const made = (await call(`/api/workspaces/${ws}/connections`, owner.cookie, {
        method: "POST",
        json: {
          kind: "token",
          provider: "supabase",
          token: supabase.token,
          owner_type: "workspace",
          api_base: supabase.url,
        },
      })) as { status: number; text: string; body: ConnectionBody };
      expect(made.status, made.text).toBe(201);
      // Even where the repository is on the very host the connection is made with.
      for (const repo_url of [originUrl, `${supabase.url}/o/r.git`]) {
        const refused = await call(`/api/workspaces/${ws}/projects/clone`, member.cookie, {
          method: "POST",
          json: { name: "No", repo_url, auth: { kind: "connection", connection_id: made.body.id } },
        });
        expect(refused.status, refused.text).toBe(422);
        expect(refused.text).toContain("Supabase is not a git host");
      }
    } finally {
      supabase.stop();
    }
  }, 60_000);

  test("a runner from before the rule is not given the token, and the answer says to update it", async () => {
    const credential = {
      token: TOKEN,
      username: "x-access-token",
      origins: ["https://github.com"],
    };
    const asked: unknown[] = [];
    // What `client.ts` of an older runner answers a kind of credential it does not know.
    const link = {
      id: "old",
      call: async (_method: string, params: unknown) => {
        asked.push(params);
        throw new RunnerRpcError(JSON_RPC_ERRORS.invalidParams, "invalid params for git.push");
      },
    } as unknown as RunnerLink;
    const project = { id: "p", workspaceId: ws } as Project;
    const push = pushBranch({ project, link, userId: "u", branch: "main", credential });
    await expect(push).rejects.toThrow(/older than Perch.*update the runner/);
    expect(asked).toHaveLength(1);
    expect(asked[0]).toMatchObject({ auth: { kind: "connection", ...credential } });
  });

  test("a push goes by the connection, not by what the project was told later", async () => {
    // Cloned from the connection's host, then said to be somewhere else.
    const ours = await projectWith({
      name: "Ours",
      repo_url: originUrl,
      auth: { kind: "connection", connection_id: connection },
    });
    expect((await patch(ours, elsewhere.repoUrl)).status).toBe(200);
    const moved = await push(ours);
    expect(moved.status, moved.text).toBe(422);
    expect((await patch(ours, originUrl)).status).toBe(200);
    const back = await push(ours);
    expect(back.status, back.text).toBe(200);

    // The other way round: cloned from elsewhere, then said to be on the connection's host.
    const theirs = await projectWith({
      name: "Theirs",
      repo_url: elsewhere.repoUrl,
      auth: { kind: "token", token: elsewhere.token },
    });
    expect((await patch(theirs, originUrl)).status).toBe(200);
    const sent = await push(theirs);
    expect(sent.status, sent.text).toBe(422);

    // And one that was never cloned, whose remote somebody added in a terminal.
    const fresh = await projectWith({ name: "Fresh" }, "");
    git(fresh, "remote", "add", "origin", elsewhere.repoUrl);
    git(
      fresh,
      "-c",
      "user.name=M",
      "-c",
      "user.email=m@perch.test",
      "commit",
      "--allow-empty",
      "-m",
      "x",
    );
    const unsaid = await push(fresh);
    expect(unsaid.status, unsaid.text).toBe(422);
    expect((await patch(fresh, originUrl)).status).toBe(200);
    const said = await push(fresh);
    expect(said.status, said.text).toBe(422);
    expect(leaked()).toEqual([]);

    // With its remote on the connection's own host it goes, though nobody said where it is.
    const named = await projectWith({ name: "Named" }, "");
    git(named, "checkout", "-q", "-b", "perch/named");
    git(named, "remote", "add", "origin", originUrl);
    git(
      named,
      "-c",
      "user.name=M",
      "-c",
      "user.email=m@perch.test",
      "commit",
      "--allow-empty",
      "-m",
      "x",
    );
    const went = await push(named);
    expect(went.status, went.text).toBe(200);
  }, 120_000);

  test("a project known by its ssh address is pushed over https, and one behind an ssh alias is told why not", async () => {
    // The shape a clone with the deploy key leaves once somebody pointed `origin` at https: the
    // project says ssh, and git really pushes to the connection's own host.
    const project = await projectWith({
      name: "By ssh",
      repo_url: originUrl,
      auth: { kind: "connection", connection_id: connection },
    });
    git(project, "checkout", "-q", "-b", "perch/by-ssh");
    git(
      project,
      "-c",
      "user.name=M",
      "-c",
      "user.email=m@perch.test",
      "commit",
      "--allow-empty",
      "-m",
      "x",
    );
    const at = `/api/workspaces/${ws}/projects/${project}`;
    const open = () =>
      call(`${at}/pull-request`, member.cookie, {
        method: "POST",
        json: { connection_id: connection, title: "A change" },
      });
    const list = () => call(`${at}/pull-requests?connection_id=${connection}`, member.cookie);
    const { hostname } = new URL(githubUrl);
    const sshUrl = `git@${hostname}:git/o/r.git`;
    expect((await patch(project, sshUrl)).status).toBe(200);
    const pushed = await push(project);
    expect(pushed.status, pushed.text).toBe(200);
    const opened = await open();
    expect(opened.status, opened.text).toBe(201);
    expect((await list()).status).toBe(200);

    // A clone goes to the address itself, so that one still has to be the https one.
    const cloned = await call(`/api/workspaces/${ws}/projects/clone`, member.cookie, {
      method: "POST",
      json: {
        name: "Ssh clone",
        repo_url: sshUrl,
        auth: { kind: "connection", connection_id: connection },
      },
    });
    expect(cloned.status, cloned.text).toBe(422);
    expect(cloned.text).toContain("use its https URL");

    // A name out of somebody's ssh config, or another host: Perch cannot tell them apart.
    for (const unknown of ["git@github.com-work:o/r.git", "ssh://git@git.example.com/o/r.git"]) {
      expect((await patch(project, unknown)).status).toBe(200);
      for (const refused of [await push(project), await open(), await list()]) {
        expect(refused.status, refused.text).toBe(422);
        expect(refused.text).toContain("this GitHub connection is for");
        expect(refused.text).toContain("ssh config");
        expect(refused.text).toContain("https address");
      }
    }
    expect((await patch(project, originUrl)).status).toBe(200);
    expect((await list()).status).toBe(200);

    // What git really pushes to is the runner's to check, whatever the project's address says.
    git(project, "remote", "set-url", "origin", sshUrl);
    const overSsh = await push(project);
    expect(overSsh.status, overSsh.text).toBe(422);
    expect(overSsh.text).toContain("git remote set-url origin");
    git(project, "remote", "set-url", "origin", elsewhere.repoUrl);
    expect((await patch(project, sshUrl)).status).toBe(200);
    expect((await push(project)).status).toBe(422);
    expect((await open()).status).toBe(422);
    expect(leaked()).toEqual([]);
  }, 60_000);

  test("opening and reading pull requests asks the same question", async () => {
    const theirs = await projectWith({
      name: "Read",
      repo_url: elsewhere.repoUrl,
      auth: { kind: "token", token: elsewhere.token },
    });
    const opened = await call(
      `/api/workspaces/${ws}/projects/${theirs}/pull-request`,
      member.cookie,
      { method: "POST", json: { connection_id: connection, title: "A change" } },
    );
    expect(opened.status, opened.text).toBe(422);
    const read = await call(
      `/api/workspaces/${ws}/projects/${theirs}/pull-requests?connection_id=${connection}`,
      member.cookie,
    );
    expect(read.status, read.text).toBe(422);
    expect(leaked()).toEqual([]);
  }, 60_000);

  test("the API document lists every answer a push and Open PR refuse with", async () => {
    const document = (await call("/api/openapi.json", member.cookie)) as {
      body: { paths: Record<string, Record<string, { responses: Record<string, unknown> }>> };
    };
    const at = "/api/workspaces/{ws}/projects/{project}";
    const listed = (route: string) =>
      Object.keys(document.body.paths[`${at}/${route}`]?.post?.responses ?? {});
    const open = (project: string) =>
      call(`/api/workspaces/${ws}/projects/${project}/pull-request`, member.cookie, {
        method: "POST",
        json: { connection_id: connection, title: "A change" },
      });
    const refusals = async (project: string, status: number, reason: string) => {
      for (const [route, answer] of [
        ["git/push", await push(project)],
        ["pull-request", await open(project)],
      ] as const) {
        expect(answer.status, answer.text).toBe(status);
        expect(answer.text).toContain(reason);
        expect(listed(route)).toContain(String(status));
      }
    };

    // A repository on another host than the connection is for.
    const theirs = await projectWith({
      name: "Listed elsewhere",
      repo_url: elsewhere.repoUrl,
      auth: { kind: "token", token: elsewhere.token },
    });
    await refusals(theirs, 422, "127.0.0.1");

    // A runner from before a connection's token came with its host.
    const ours = await projectWith({
      name: "Listed",
      repo_url: originUrl,
      auth: { kind: "connection", connection_id: connection },
    });
    const link = booted.runners.list().find((one) => one.workspaceId === null)?.link;
    if (!link) throw new Error("no runner attached");
    const real = link.call;
    link.call = async (method, params, options) => {
      if (method !== "git.push") return await real(method, params, options);
      throw new RunnerRpcError(JSON_RPC_ERRORS.invalidParams, "invalid params for git.push");
    };
    try {
      await refusals(ours, 409, "runner_outdated");
    } finally {
      link.call = real;
    }

    // And a branch the workspace protects.
    const policy = (yaml: string) =>
      call(`/api/workspaces/${ws}/projects/${ours}/policy`, owner.cookie, {
        method: "PUT",
        json: { yaml },
      });
    expect((await policy('version: 1\ngit:\n  protectedBranches: ["*"]\n')).status).toBe(200);
    await refusals(ours, 451, "git.protectedBranches");
  }, 90_000);

  test("a project behind an ssh address is pushed on the workspace's deploy key", async () => {
    const project = await projectWith({
      name: "On the key",
      repo_url: originUrl,
      auth: { kind: "connection", connection_id: connection },
    });
    git(project, "checkout", "-q", "-b", "perch/on-the-key");
    const as = ["-c", "user.name=M", "-c", "user.email=m@perch.test"];
    git(project, ...as, "commit", "--allow-empty", "-m", "x");
    // As a clone with the key leaves it: the project and the checkout both say ssh.
    const sshUrl = `git@${new URL(githubUrl).hostname}:git/o/r.git`;
    expect((await patch(project, sshUrl)).status).toBe(200);
    git(project, "remote", "set-url", "origin", sshUrl);

    const at = `/api/workspaces/${ws}/projects/${project}`;
    const bare = () => call(`${at}/git/push`, member.cookie, { method: "POST", json: {} });
    const link = booted.runners.list().find((one) => one.workspaceId === null)?.link;
    if (!link) throw new Error("no runner attached");
    const real = link.call;
    // Nothing answers ssh here, so a push on the key ends where it is handed over; every other one
    // goes on to git, or is refused by the runner as it would be.
    let key: () => unknown = () => ({ pushed: true, remote: "origin", branch: "x", output: "" });
    const tried: string[] = [];
    link.call = async (method, params, options) => {
      if (method !== "git.push") return await real(method, params, options);
      const { auth } = params as { auth?: { kind: string; privateKey?: string } };
      tried.push(auth?.kind ?? "none");
      if (auth?.kind !== "ssh") return await real(method, params, options);
      expect(auth.privateKey).toContain("PRIVATE KEY");
      return key();
    };
    try {
      // No key, nothing to try but what git has where it runs.
      expect((await bare()).status).toBe(502);
      expect(tried.splice(0)).toEqual(["none"]);

      expect((await call(`/api/workspaces/${ws}/deploy-key`, member.cookie)).status).toBe(200);
      const pushed = await bare();
      expect(pushed.status, pushed.text).toBe(200);
      expect(tried.splice(0)).toEqual(["ssh"]);

      // A connection's token does not go over ssh, so choosing one does not help the push; it is
      // what the pull request is opened with.
      const chosen = await push(project);
      expect(chosen.status, chosen.text).toBe(200);
      expect(tried.splice(0)).toEqual(["connection", "ssh"]);
      const opened = await call(`${at}/pull-request`, member.cookie, {
        method: "POST",
        json: { connection_id: connection, title: "On the key" },
      });
      expect(opened.status, opened.text).toBe(201);
      expect(tried.splice(0)).toEqual(["connection", "ssh"]);
      expect(seen.findLast((one) => one.path.endsWith("/pulls"))?.auth).toContain(TOKEN);

      // Read access is enough to clone and not to push, and the answer says which it is.
      key = () => {
        throw new Error(
          "git push failed: ERROR: The key you are authenticating with is read only.",
        );
      };
      const readOnly = await bare();
      expect(readOnly.status).toBe(502);
      expect(readOnly.text).toContain("read only");
      expect(readOnly.text).toContain("deploy key, which needs write access");
      expect(tried.splice(0)).toEqual(["ssh", "none"]);

      // Where git has a sign-in of its own, as on a laptop, that still pushes.
      git(project, "remote", "set-url", "origin", github?.bare ?? "");
      const own = await bare();
      expect(own.status, own.text).toBe(200);
      expect(tried.splice(0)).toEqual(["ssh", "none"]);
    } finally {
      link.call = real;
    }
  }, 90_000);

  test("a member's own machine is another host: only their own connection's token goes there", async () => {
    // `perch runner connect` by the member. What it is sent is theirs to read, so it is written
    // down here before the runner's own code sees any of it.
    const connected = (await call(`/api/workspaces/${ws}/runners/connect`, member.cookie, {
      method: "POST",
      json: { name: "Mika's laptop" },
    })) as { status: number; text: string; body: { token: string; runner: { id: string } } };
    expect(connected.status, connected.text).toBe(201);
    const root = mkdtempSync(join(tmpdir(), "perch-own-machine-"));
    const told: string[] = [];
    const handlers = defaultHandlers({ projects: { root } });
    const listening = Object.fromEntries(
      Object.entries(handlers).map(([method, handler]) => [
        method,
        async (params: never) => {
          told.push(JSON.stringify({ method, params }));
          return handler(params);
        },
      ]),
    );
    const client = connectRunner({
      apiUrl: base,
      token: connected.body.token,
      name: "Mika's laptop",
      kind: "local",
      reconnect: false,
      portsIntervalMs: 0,
      handlers: listening,
    });
    try {
      await client.registered();
      const runnerOf = async (project: string) =>
        (
          (await call(`/api/workspaces/${ws}/projects/${project}`, member.cookie)) as {
            body: { runner_id: string | null };
          }
        ).body.runner_id;
      const statusOf = async (project: string) =>
        (
          (await call(`/api/workspaces/${ws}/projects/${project}`, member.cookie)) as {
            body: { status: string };
          }
        ).body.status;
      // Their own projects are made there when they choose it (ADR-0205), and a clone on the
      // workspace's connection is not: not on its own, and not when it is asked for.
      const laptop = connected.body.runner.id;
      const own = await projectWith({ name: "On the laptop", runner_id: laptop }, "");
      expect(await runnerOf(own)).toBe(laptop);
      for (const auth of [
        { kind: "connection", connection_id: connection },
        { kind: "deploy_key" },
      ]) {
        const asked = await call(`/api/workspaces/${ws}/projects/clone`, member.cookie, {
          method: "POST",
          json: { name: `Not there ${auth.kind}`, repo_url: originUrl, auth, runner_id: laptop },
        });
        expect(asked.status, asked.text).toBe(422);
        expect(asked.text).toContain("not given to a member's own machine");
      }
      const shared = await projectWith({
        name: "On the workspace's",
        repo_url: originUrl,
        auth: { kind: "connection", connection_id: connection },
      });
      expect(await runnerOf(shared)).toBeNull();

      // Nor is one with the workspace's deploy key, whose private half git needs where it runs.
      // (Nothing answers ssh here: which runner was asked is the whole question.)
      await call(`/api/workspaces/${ws}/deploy-key`, member.cookie);
      const keyed = (await call(`/api/workspaces/${ws}/projects/clone`, member.cookie, {
        method: "POST",
        json: { name: "Keyed", repo_url: "git@127.0.0.1:o/r.git", auth: { kind: "deploy_key" } },
      })) as { status: number; text: string; body: { id: string } };
      expect(keyed.status, keyed.text).toBe(201);
      const settled = Date.now() + 20_000;
      while ((await statusOf(keyed.body.id)) !== "error" && Date.now() < settled) {
        await Bun.sleep(50);
      }
      expect(await runnerOf(keyed.body.id)).toBeNull();
      expect(told.join("\n")).not.toContain("PRIVATE KEY");

      // A push from the laptop on the workspace's connection is refused, and says what works.
      const dir = join(root, ws, own);
      for (const args of [
        ["checkout", "-q", "-b", "perch/laptop"],
        ["remote", "add", "origin", originUrl],
        [
          "-c",
          "user.name=M",
          "-c",
          "user.email=m@perch.test",
          "commit",
          "--allow-empty",
          "-m",
          "x",
        ],
      ]) {
        expect(Bun.spawnSync(["git", ...args], { cwd: dir }).exitCode).toBe(0);
      }
      const refused = await push(own);
      expect(refused.status, refused.text).toBe(403);
      expect(refused.text).toContain("a connection of your own");
      expect(told.join("\n")).not.toContain(TOKEN);

      // Open PR on it still works: the machine pushes with a git sign-in of its own, and the api
      // opens the pull request with the token it kept.
      const helper = '!f() { echo username=mika; echo "password=ghs_minted_for_this_call"; }; f';
      Bun.spawnSync(["git", "config", "credential.helper", helper], { cwd: dir });
      expect((await patch(own, originUrl)).status).toBe(200);
      const opened = await call(
        `/api/workspaces/${ws}/projects/${own}/pull-request`,
        member.cookie,
        { method: "POST", json: { connection_id: connection, title: "From the laptop" } },
      );
      expect(opened.status, opened.text).toBe(201);
      expect(told.join("\n")).not.toContain(TOKEN);

      // Known by its ssh address it would go on the workspace's key, which is not given to it either.
      const known = await patch(own, `git@${new URL(githubUrl).hostname}:git/o/r.git`);
      expect(known.status).toBe(200);
      const signedIn = await call(`/api/workspaces/${ws}/projects/${own}/git/push`, member.cookie, {
        method: "POST",
        json: {},
      });
      expect(signedIn.status, signedIn.text).toBe(200);
      expect(told.join("\n")).not.toContain("PRIVATE KEY");
      expect((await patch(own, originUrl)).status).toBe(200);

      // Their own connection is theirs: its token goes to their machine as it always has.
      const mine = (await call(`/api/workspaces/${ws}/connections`, member.cookie, {
        method: "POST",
        json: { kind: "token", provider: "github", token: TOKEN, api_base: githubUrl },
      })) as { status: number; text: string; body: ConnectionBody };
      expect(mine.status, mine.text).toBe(201);
      const went = await call(`/api/workspaces/${ws}/projects/${own}/git/push`, member.cookie, {
        method: "POST",
        json: { connection_id: mine.body.id },
      });
      expect(went.status, went.text).toBe(200);
      expect(told.join("\n")).toContain(TOKEN);
    } finally {
      await client.close();
      rmSync(root, { recursive: true, force: true });
    }
  }, 120_000);
});

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { MANIFESTS } from "@perch/connectors";
import { checkManifest, reportLines } from "../src/harness.ts";
import { accountFrom, gitOriginsOf, parseManifest, tokenHeaders } from "../src/manifest.ts";
import { startAuthorization } from "../src/oauth.ts";

/**
 * Task 3.11: every connector this build ships, put through the harness. A manifest is a YAML file
 * a person edits, so the thing worth testing is not that one of them is right — it is that any of
 * them being wrong is caught here rather than the first time somebody connects.
 */

describe("the connector manifests (task 3.11)", () => {
  for (const [id, source] of Object.entries(MANIFESTS)) {
    test(`${id} is a manifest Perch could work with`, async () => {
      const report = await checkManifest(source, id);
      // The lines are what a person would read; failing with them beats failing with `false`.
      expect(reportLines(report).filter((line) => line.startsWith("FAIL"))).toEqual([]);
      expect(report.ok).toBe(true);
      expect(report.manifest?.id).toBe(id);
    });
  }

  test("the published index lists exactly what ships (task 3.25)", () => {
    // connectors.json is the index §5.5 asks for: an admin reads it to see what a build has, so a
    // connector added without a line here would be one nobody could find.
    const index = JSON.parse(
      readFileSync(
        join(import.meta.dir, "..", "..", "..", "connectors", "connectors.json"),
        "utf8",
      ),
    ) as { connectors: { id: string; manifest: string }[] };
    expect(index.connectors.map((one) => one.id).sort()).toEqual(Object.keys(MANIFESTS).sort());
    for (const one of index.connectors) expect(one.manifest).toBe(`${one.id}/manifest.yaml`);
  });

  test("git gets a connection's token for the provider's own hosts, and for no others (ADR-0200)", () => {
    const origins = (id: string, override?: string) =>
      gitOriginsOf(parseManifest(MANIFESTS[id] ?? ""), override);
    expect(origins("github")).toContain("https://github.com");
    // A provider that hosts no repositories has none, whatever its api_base is.
    for (const id of Object.keys(MANIFESTS).filter((one) => one !== "github")) {
      expect(origins(id), id).toEqual([]);
      expect(origins(id, "https://github.com"), id).toEqual([]);
    }
    // An installation of its own is for its own host, and not for the public one any more.
    expect(origins("github", "https://ghe.example.com/api/v3")).toEqual([
      "https://ghe.example.com",
    ]);
    expect(origins("github", "http://127.0.0.1:4000")).toEqual(["http://127.0.0.1:4000"]);
    expect(origins("github", "https://api.octocorp.ghe.com")).toEqual([
      "https://api.octocorp.ghe.com",
      "https://octocorp.ghe.com",
    ]);
    expect(origins("github", "not a url")).toEqual([]);
  });

  test("a forge of somebody's own is a manifest with its git hosts in it", () => {
    const gitlab = (hosts: string) => `
id: gitlab
name: GitLab
auth: [token]
api_base: https://gitlab.com/api/v4
test_path: /user
${hosts}`;
    const manifest = parseManifest(gitlab("git_hosts: [gitlab.com]"));
    expect(gitOriginsOf(manifest)).toEqual(["https://gitlab.com"]);
    expect(gitOriginsOf(manifest, "https://git.example.com:8443/gitlab/api/v4")).toEqual([
      "https://git.example.com:8443",
    ]);
    expect(gitOriginsOf(parseManifest(gitlab("")))).toEqual([]);
    for (const wrong of [
      "https://gitlab.com",
      "GitLab.com",
      "gitlab.com/group",
      "user@gitlab.com",
      "*.gitlab.com",
      "gitlab.com.",
      "",
    ]) {
      expect(() => parseManifest(gitlab(`git_hosts: ["${wrong}"]`)), wrong).toThrow(/git host/);
    }
  });

  test("a provider that signs nothing is said out loud, not waved through", async () => {
    const report = await checkManifest(`
id: quiet
name: Quiet
summary: A provider with no signature scheme at all.
auth: [token]
api_base: https://api.quiet.test
test_path: /me
`);
    // Not an error — some providers really do not sign — but never silent either.
    expect(report.ok).toBe(true);
    expect(report.findings).toHaveLength(1);
    expect(report.findings[0]).toMatchObject({ level: "warning", field: "webhook_signature" });
  });

  test("a manifest that names no git hosts is said to be none for git (ADR-0200)", async () => {
    // From before connections were held to their hosts: it clones nothing now, and the file is
    // otherwise as good as it was. Most providers have no repositories, so it is not a warning.
    const gitea = (rest: string) => `
id: gitea
name: Gitea
summary: A forge of somebody's own.
auth: [token]
api_base: https://git.example.com/api/v1
test_path: /user
${rest}`;
    const without = await checkManifest(gitea(""));
    expect(without.ok).toBe(true);
    expect(without.findings.map((one) => one.field)).toEqual(["webhook_signature"]);
    expect(without.notes.map((one) => one.field)).toEqual(["git_hosts"]);
    const lines = reportLines(without);
    expect(lines.at(-1)).toMatch(/^note {2}gitea: git_hosts — .*cannot clone, push/);

    const withHosts = await checkManifest(gitea("git_hosts: [git.example.com]"));
    expect(withHosts.notes).toEqual([]);
    expect(reportLines(withHosts).join("\n")).not.toContain("git_hosts");
    // A key in a header of its own, and an MCP server beside it: that one is sent a bearer.
    const keyed = await checkManifest(
      gitea("git_hosts: [git.example.com]\ntoken_header: x-api-key\nmcp_url: https://x.test/mcp"),
    );
    expect(keyed.notes.map((one) => one.field)).toEqual(["mcp_token_header"]);
    // A file that is not a manifest has one thing wrong with it, and that is enough.
    expect((await checkManifest("id: x")).notes).toEqual([]);
  });

  test("a manifest that claims to sign but does not is caught", async () => {
    const report = await checkManifest(`
id: sloppy
name: Sloppy
summary: A provider that does not sign what it sends.
auth: [token]
api_base: https://api.sloppy.test
test_path: /me
webhook_signature: hmac_sha256
webhook:
  header: x-sloppy-signature
  signed: "a constant"
`);
    expect(report.ok).toBe(false);
    expect(JSON.stringify(report.findings)).toContain("signs nothing");
  });

  test("a manifest whose lanes do not add up is caught", async () => {
    const report = await checkManifest(`
id: hopeful
name: Hopeful
summary: Offers a lane it has no server for, and a paste lane it cannot check.
auth: [mcp_oauth, token]
api_base: https://api.hopeful.test
`);
    expect(report.ok).toBe(false);
    const fields = report.findings.map((one) => one.field).sort();
    // No server for the MCP lane, no way to check a pasted token, and nothing signed — all three
    // findable without asking Hopeful anything.
    expect(fields).toEqual(["mcp_url", "test_path", "webhook_signature"]);
  });

  test("the schema refuses the shapes that are not manifests at all", async () => {
    // `parseManifest` owns the lanes it can decide alone; the harness reports what it said rather
    // than checking the same thing twice.
    const report = await checkManifest(`
id: partial
name: Partial
summary: Says oauth2 without saying where.
auth: [oauth2]
api_base: https://api.partial.test
`);
    expect(report.ok).toBe(false);
    expect(report.manifest).toBeNull();
    expect(report.findings[0]?.message).toContain("needs an oauth block");
  });

  test("a directory name that disagrees with the manifest is caught", async () => {
    const report = await checkManifest(MANIFESTS.github ?? "", "gitbub");
    expect(report.ok).toBe(false);
    expect(JSON.stringify(report.findings)).toContain("the directory is gitbub");
  });

  test("a token goes out the way the provider takes it, pasted or signed in", () => {
    const sent = (id: string, how?: "signed_in") =>
      tokenHeaders(parseManifest(MANIFESTS[id] ?? ""), "t0ken", how);
    // Discord's bot token and Linear's API key are their own; what either signs in with is a bearer.
    expect(sent("discord")).toEqual({ authorization: "Bot t0ken" });
    expect(sent("discord", "signed_in")).toEqual({ authorization: "Bearer t0ken" });
    expect(sent("linear")).toEqual({ authorization: "t0ken" });
    expect(sent("linear", "signed_in")).toEqual({ authorization: "Bearer t0ken" });
    expect(sent("heygen")).toEqual({ "x-api-key": "t0ken" });
    expect(sent("github")).toEqual({ authorization: "Bearer t0ken" });
  });

  test("a manifest with no test call has none, and not the provider's front page", () => {
    for (const id of ["linear", "railway"]) {
      expect(parseManifest(MANIFESTS[id] ?? "").test_path, id).toBeUndefined();
    }
  });

  test("what a provider asks for, and where it says who a token is", () => {
    const of = (id: string) => parseManifest(MANIFESTS[id] ?? "");
    // Vercel answers GET /v2/user with an object, and the name is in it.
    expect(accountFrom(of("vercel"), { user: { id: "u1", username: "ada" } })).toBe("ada");
    // Atlassian's /me is the User Identity API, which has a scope of its own.
    expect(of("jira").oauth?.scopes).toContain("read:me");
    const { url } = startAuthorization({
      manifest: of("notion"),
      clientId: "c",
      redirectUri: "https://perch.example.com/cb",
    });
    expect(new URL(url).searchParams.get("owner")).toBe("user");
    // Slack says no with a 200, and `ok` is where it says it.
    expect(of("slack").ok_field).toBe("ok");
  });
});

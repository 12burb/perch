import { describe, expect, test } from "bun:test";
import { remoteOrigin, sameHost, sameOrigin } from "../src/git-remote.ts";
import { apiToRunnerParams } from "../src/runner-rpc.ts";

/**
 * ADR-0200: the api and the runner read a git URL with one function, and a URL two programs could
 * take for two hosts is read as none.
 */

const at = (url: string) => {
  const origin = remoteOrigin(url);
  return origin ? `${origin.scheme} ${origin.host}` : null;
};

describe("where a git URL goes", () => {
  test("case, the default port and the root dot do not make another host", () => {
    for (const url of [
      "https://github.com/o/r.git",
      "HTTPS://GitHub.COM/o/r",
      "https://github.com:443/o/r",
      "https://github.com./o/r",
      "  https://github.com/o/r  ",
    ]) {
      expect(at(url), url).toBe("https github.com");
    }
    expect(at("http://git.example.com:8080/r")).toBe("http git.example.com:8080");
    expect(at("https://[2001:DB8::1]:8443/r")).toBe("https [2001:db8::1]:8443");
  });

  test("ssh in both of its forms", () => {
    expect(at("git@github.com:o/r.git")).toBe("ssh github.com");
    expect(at("GitHub.com:o/r.git")).toBe("ssh github.com");
    expect(at("ssh://git@github.com:22/o/r.git")).toBe("ssh github.com");
    expect(at("ssh://git@ssh.github.com:443/o/r.git")).toBe("ssh ssh.github.com:443");
    // The host is before the colon, whatever the path looks like, or the host.
    expect(at("https:github.com/o/r")).toBe("ssh https");
    expect(at("git@evil.example:https://github.com/o/r")).toBe("ssh evil.example");
  });

  test("a name in front of an @ is a user, not the host", () => {
    expect(at("https://github.com@evil.example/o/r")).toBe("https evil.example");
    expect(at("https://github.com:x@evil.example/o/r")).toBe("https evil.example");
    expect(at("https://evil.example/@github.com/o/r")).toBe("https evil.example");
    expect(at("https://evil.example?@github.com/o/r")).toBe("https evil.example");
    expect(at("https://evil.example#@github.com/o/r")).toBe("https evil.example");
  });

  test("what two programs could read as two hosts is read as none", () => {
    for (const url of [
      "https://github.com\\@evil.example/o/r",
      "https://evil.example\\.github.com/o/r",
      "https://a@evil.example@github.com/o/r",
      "https://github.com%2f@evil.example%2f/o/r",
      "https://evil%2eexample/o/r",
      "https://git\thub.com/o/r",
      "https://\uff47ithub.com/o/r",
      "https://g\u0131thub.com/o/r",
      "https:///github.com/o/r",
      "file:///srv/r.git",
      "ext::sh -c x",
      "fd::3",
      "C:\\repos\\r",
      "/srv/r.git",
      "",
    ]) {
      expect(at(url), url).toBeNull();
    }
  });

  test("the same place is scheme, host and port; the same host is by any way in", () => {
    const [https, http, ssh, other] = [
      "https://git.example.com/r",
      "http://git.example.com/r",
      "ssh://git@git.example.com:2222/r",
      "https://git.example.com:8443/r",
    ].map((url) => remoteOrigin(url));
    if (!https || !http || !ssh || !other) throw new Error("these are all git URLs");
    expect(sameOrigin(https, https)).toBe(true);
    for (const one of [http, ssh, other]) expect(sameOrigin(https, one)).toBe(false);
    expect(sameHost(https, ssh)).toBe(true);
    expect(sameHost(https, http)).toBe(true);
    // Two ports of one scheme are two servers.
    expect(sameHost(https, other)).toBe(false);
  });
});

test("a push on a connection names the origins its token is for, and an older runner refuses it", () => {
  const id = "0190f2d0-0000-7000-8000-000000000001";
  const params = { workspace_id: id, user_id: id, cap: "c", project: id };
  const auth = { kind: "connection", token: "t", origins: ["https://github.com"] };
  const schema = apiToRunnerParams["git.push"];
  expect(schema.safeParse({ ...params, auth }).success).toBe(true);
  expect(schema.safeParse({ ...params, auth: { ...auth, origins: [] } }).success).toBe(false);
  expect(schema.safeParse({ ...params, auth: { kind: "connection", token: "t" } }).success).toBe(
    false,
  );
  // What makes the older one refuse: a kind it has never heard of is not a credential to it.
  expect(schema.safeParse({ ...params, auth: { ...auth, kind: "later" } }).success).toBe(false);
});

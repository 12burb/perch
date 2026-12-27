import { describe, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseManifest } from "../src/manifest.ts";
import {
  ed25519Keypair,
  openDelivery,
  readProviderSecret,
  signDelivery,
  verifyDelivery,
  webhookSecret,
} from "../src/webhooks.ts";

/**
 * Task 3.4 (spec §3.5): whether a delivery is really from the provider. The signatures here are
 * made the way each provider makes them, against the manifests Perch ships, so a connector that
 * describes its scheme wrongly fails here rather than in production.
 */

const root = join(import.meta.dir, "..", "..", "..", "connectors");

function manifest(id: string) {
  return parseManifest(readFileSync(join(root, id, "manifest.yaml"), "utf8"));
}

async function hmac(secret: string, body: string, encoding: "hex" | "base64"): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(body)));
  return encoding === "base64"
    ? btoa(String.fromCharCode(...mac))
    : [...mac].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

const SECRET = "a-secret-somebody-pasted";
const BODY = JSON.stringify({ ref: "refs/heads/main", commits: [{ id: "abc" }] });

describe("a GitHub delivery", () => {
  test("is taken when it is signed with this instance's secret", async () => {
    const github = manifest("github");
    const verdict = await verifyDelivery({
      manifest: github,
      headers: {
        "X-Hub-Signature-256": `sha256=${await hmac(SECRET, BODY, "hex")}`,
        "X-GitHub-Delivery": "d-1",
        "X-GitHub-Event": "push",
      },
      body: BODY,
      secret: SECRET,
    });
    expect(verdict).toEqual({ ok: true, delivery: { id: "d-1", event: "push" } });
  });

  test("is refused when it is signed with somebody else's, or not at all", async () => {
    const github = manifest("github");
    const wrong = await verifyDelivery({
      manifest: github,
      headers: { "x-hub-signature-256": `sha256=${await hmac("not-it", BODY, "hex")}` },
      body: BODY,
      secret: SECRET,
    });
    expect(wrong).toEqual({ ok: false, reason: "that signature is not this instance's" });

    const bare = await verifyDelivery({
      manifest: github,
      headers: {},
      body: BODY,
      secret: SECRET,
    });
    expect(bare.ok).toBe(false);
  });

  test("is refused when the body is not the one that was signed", async () => {
    const github = manifest("github");
    const verdict = await verifyDelivery({
      manifest: github,
      headers: { "x-hub-signature-256": `sha256=${await hmac(SECRET, BODY, "hex")}` },
      body: `${BODY} `,
      secret: SECRET,
    });
    expect(verdict.ok).toBe(false);
  });
});

describe("a Vercel delivery", () => {
  test("is a bare hex SHA-1 signature over the body, which names the event", async () => {
    const vercel = manifest("vercel");
    const body = JSON.stringify({ id: "evt_1", type: "deployment.succeeded", payload: {} });
    const headers = { "x-vercel-signature": createHmac("sha1", SECRET).update(body).digest("hex") };
    const verdict = await verifyDelivery({ manifest: vercel, headers, body, secret: SECRET });
    expect(verdict).toEqual({ ok: true, delivery: { id: null, event: null } });
    if (!verdict.ok) return;
    const opened = openDelivery({ manifest: vercel, headers, body, delivery: verdict.delivery });
    expect(opened.delivery).toEqual({ id: "evt_1", event: "deployment.succeeded" });
    // The newer hash is not what Vercel sends.
    const other = await verifyDelivery({
      manifest: vercel,
      headers: { "x-vercel-signature": await hmac(SECRET, body, "hex") },
      body,
      secret: SECRET,
    });
    expect(other.ok).toBe(false);
  });
});

/**
 * The examples these providers publish: Svix's, Slack's and GitHub's from their documentation, and
 * Stripe's from the README of its SDK, signed by that SDK. The secret goes in as it is shown.
 */
describe("a provider's own documented example", () => {
  const EXAMPLES: {
    id: string;
    secret: string;
    at: number;
    headers: Record<string, string>;
    body: string;
  }[] = [
    {
      id: "clerk",
      secret: "whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw",
      at: 1_614_265_330,
      headers: {
        "svix-id": "msg_p5jXN8AQM9LWM0D4loKWxJek",
        "svix-timestamp": "1614265330",
        "svix-signature": "v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE=",
      },
      body: '{"test": 2432232314}',
    },
    {
      id: "slack",
      secret: "8f742231b10e8888abcd99yyyzzz85a5",
      at: 1_531_420_618,
      headers: {
        "x-slack-request-timestamp": "1531420618",
        "x-slack-signature": "v0=a2114d57b48eac39b9ad189dd8316235a7b4a8d21a10bd27519666489c69b503",
      },
      body: "token=xyzz0WbapA4vBCDEFasx0q6G&team_id=T1DC2JH3J&team_domain=testteamnow&channel_id=G8PSS9T3V&channel_name=foobar&user_id=U2CERLKJA&user_name=roadrunner&command=%2Fwebhook-collect&text=&response_url=https%3A%2F%2Fhooks.slack.com%2Fcommands%2FT1DC2JH3J%2F397700885554%2F96rGlfmibIGlgcZRskXaIFfN&trigger_id=398738663015.47445629121.803a0bc887a14d10d2c447fce8b6703c",
    },
    {
      id: "stripe",
      secret: "whsec_test_secret",
      at: 1_700_000_000,
      headers: {
        "stripe-signature":
          "t=1700000000,v1=4f1cd7feda9826e746b7d482c4badebb657398df1099e1046364f6196a230150",
      },
      body: '{\n  "id": "evt_test_webhook",\n  "object": "event"\n}',
    },
    {
      id: "github",
      secret: "It's a Secret to Everybody",
      at: 0,
      headers: {
        "x-hub-signature-256":
          "sha256=757107ea0eb2509fc211221cce984b8a37570b6d7586c22c46f4379c8b043e17",
      },
      body: "Hello, World!",
    },
  ];
  for (const { id, secret, at, headers, body } of EXAMPLES) {
    test(`${id}'s verifies, and with one byte changed it does not`, async () => {
      const given = { manifest: manifest(id), headers, secret, now: at * 1000 };
      expect((await verifyDelivery({ ...given, body })).ok).toBe(true);
      expect((await verifyDelivery({ ...given, body: `${body} ` })).ok).toBe(false);
    });
  }

  test("each provider that makes its own secret says where to find it", () => {
    for (const id of ["clerk", "discord", "heygen", "linear", "sentry", "slack", "stripe"]) {
      expect(manifest(id).webhook, id).toMatchObject({ secret_from: "provider" });
      expect(manifest(id).webhook.secret_hint, id).toBeTruthy();
    }
    expect(manifest("github").webhook.secret_from).toBe("perch");
  });

  test("a pasted secret that could never verify is refused, and says what is wanted", () => {
    const clerk = manifest("clerk");
    expect(readProviderSecret(clerk, " whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw\n")).toEqual({
      ok: true,
      secret: "whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw",
    });
    for (const wrong of ["", "   ", "whsec_", "whsec_not base64", "sk_test_***"]) {
      const read = readProviderSecret(clerk, wrong);
      expect(read.ok, wrong).toBe(false);
      if (!read.ok) expect(read.reason).toContain("Signing Secret");
    }
    expect(readProviderSecret(manifest("stripe"), "whsec_test").ok).toBe(true);
    expect(readProviderSecret(manifest("stripe"), "two words").ok).toBe(false);
  });
});

describe("a Clerk delivery", () => {
  const KEY = "whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw";
  const svixSign = (signed: string) =>
    createHmac("sha256", Buffer.from(KEY.slice("whsec_".length), "base64"))
      .update(signed)
      .digest("base64");
  const svix = async (at: number, body = BODY) => {
    const clerk = manifest("clerk");
    const timestamp = String(Math.floor(at / 1000));
    return {
      clerk,
      headers: {
        "svix-id": "msg_1",
        "svix-timestamp": timestamp,
        "svix-signature": `v1,${svixSign(`msg_1.${timestamp}.${body}`)}`,
      },
    };
  };

  test("signs the id, the time and the body together", async () => {
    const now = Date.now();
    const body = JSON.stringify({ type: "user.created", data: { id: "user_1" } });
    const { clerk, headers } = await svix(now, body);
    const verdict = await verifyDelivery({ manifest: clerk, headers, body, secret: KEY, now });
    expect(verdict).toEqual({ ok: true, delivery: { id: "msg_1", event: null } });
    if (!verdict.ok) return;
    const opened = openDelivery({ manifest: clerk, headers, body, delivery: verdict.delivery });
    expect(opened.delivery).toEqual({ id: "msg_1", event: "user.created" });
  });

  test("is refused when it was signed too long ago to be a live delivery", async () => {
    const now = Date.now();
    const { clerk, headers } = await svix(now - 40 * 60 * 1000);
    const verdict = await verifyDelivery({
      manifest: clerk,
      headers,
      body: BODY,
      secret: KEY,
      now,
    });
    expect(verdict).toEqual({ ok: false, reason: "that delivery is too old" });
  });

  test("takes any of the signatures offered, so a secret can be rotated", async () => {
    const now = Date.now();
    const { clerk, headers } = await svix(now);
    const verdict = await verifyDelivery({
      manifest: clerk,
      headers: { ...headers, "svix-signature": `v1,not-it ${headers["svix-signature"].slice(3)}` },
      body: BODY,
      secret: KEY,
      now,
    });
    expect(verdict.ok).toBe(true);
  });

  test("is taken when its body quotes the template's own placeholders", async () => {
    // A commit message or an issue can say `{id}` or `{timestamp}`; the body is signed as sent.
    const now = Date.now();
    const body = JSON.stringify({ text: "fill in {id} at {timestamp} from {body}" });
    const { clerk, headers } = await svix(now, body);
    const verdict = await verifyDelivery({ manifest: clerk, headers, body, secret: KEY, now });
    expect(verdict.ok).toBe(true);
    const signed = await signDelivery({
      manifest: clerk,
      headers: { "svix-id": "msg_1", "svix-timestamp": headers["svix-timestamp"] },
      body,
      secret: KEY,
    });
    expect(signed).toBe(headers["svix-signature"]);
  });
});

describe("a provider that signs nothing", () => {
  test("is taken, because there is nothing to check", async () => {
    const supabase = manifest("supabase");
    const verdict = await verifyDelivery({
      manifest: supabase,
      headers: {},
      body: BODY,
      secret: SECRET,
    });
    expect(verdict.ok).toBe(true);
  });
});

describe("a Discord delivery (task 3.25)", () => {
  /** What Discord does: sign `<timestamp><body>` with the application's own private key. */
  async function sign(privateKey: string, timestamp: string, body: string): Promise<string> {
    return await signDelivery({
      manifest: manifest("discord"),
      headers: { "x-signature-timestamp": timestamp },
      body,
      secret: privateKey,
    });
  }

  test("is taken when it carries this application's Ed25519 signature", async () => {
    const discord = manifest("discord");
    const keys = await ed25519Keypair();
    const timestamp = String(Math.floor(Date.now() / 1000));
    const verdict = await verifyDelivery({
      manifest: discord,
      headers: {
        "x-signature-ed25519": await sign(keys.privateKey, timestamp, BODY),
        "x-signature-timestamp": timestamp,
      },
      body: BODY,
      // The key Perch holds is the public half: it can check a signature and never make one.
      secret: keys.publicKey,
    });
    expect(verdict.ok).toBe(true);
  });

  test("is refused when it is signed by another application, or over another body", async () => {
    const discord = manifest("discord");
    const keys = await ed25519Keypair();
    const somebodyElse = await ed25519Keypair();
    const timestamp = String(Math.floor(Date.now() / 1000));
    const signature = await sign(keys.privateKey, timestamp, BODY);

    const wrongKey = await verifyDelivery({
      manifest: discord,
      headers: { "x-signature-ed25519": signature, "x-signature-timestamp": timestamp },
      body: BODY,
      secret: somebodyElse.publicKey,
    });
    expect(wrongKey).toMatchObject({ ok: false });

    const wrongBody = await verifyDelivery({
      manifest: discord,
      headers: { "x-signature-ed25519": signature, "x-signature-timestamp": timestamp },
      body: `${BODY} `,
      secret: keys.publicKey,
    });
    expect(wrongBody).toMatchObject({ ok: false });

    // The timestamp is signed, so moving it invalidates the signature — and it is checked for age
    // first, which is what stops a delivery being replayed tomorrow.
    const old = String(Math.floor(Date.now() / 1000) - 3_600);
    const replayed = await verifyDelivery({
      manifest: discord,
      headers: { "x-signature-ed25519": signature, "x-signature-timestamp": old },
      body: BODY,
      secret: keys.publicKey,
    });
    expect(replayed).toMatchObject({ ok: false, reason: "that delivery is too old" });
  });

  test("is refused when this endpoint's key is not a key", async () => {
    const verdict = await verifyDelivery({
      manifest: manifest("discord"),
      headers: {
        "x-signature-ed25519": "00".repeat(64),
        "x-signature-timestamp": String(Math.floor(Date.now() / 1000)),
      },
      body: BODY,
      secret: "not-hex-at-all",
    });
    expect(verdict).toMatchObject({ ok: false, reason: "this endpoint has no usable public key" });
  });
});

describe("a provider that sends the secret back (task 3.25)", () => {
  test("is taken when the header carries this endpoint's secret", async () => {
    const verdict = await verifyDelivery({
      manifest: manifest("cloudflare"),
      headers: { "cf-webhook-auth": SECRET },
      body: BODY,
      secret: SECRET,
    });
    expect(verdict.ok).toBe(true);
  });

  test("is refused when it carries somebody else's, or none", async () => {
    const cloudflare = manifest("cloudflare");
    const wrong = await verifyDelivery({
      manifest: cloudflare,
      headers: { "cf-webhook-auth": `${SECRET}-else` },
      body: BODY,
      secret: SECRET,
    });
    expect(wrong).toMatchObject({ ok: false, reason: "that secret is not this endpoint's" });
    const missing = await verifyDelivery({
      manifest: cloudflare,
      headers: {},
      body: BODY,
      secret: SECRET,
    });
    expect(missing).toMatchObject({ ok: false });
  });

  test("says nothing about the body, which is the point of the warning on it", async () => {
    // Not a bug: this is what Cloudflare and Google do. `perch connectors check` says so out loud.
    const verdict = await verifyDelivery({
      manifest: manifest("cloudflare"),
      headers: { "cf-webhook-auth": SECRET },
      body: '{"something":"else entirely"}',
      secret: SECRET,
    });
    expect(verdict.ok).toBe(true);
  });
});

describe("a Netlify delivery (task 3.25)", () => {
  test("is a JWS whose claims carry the body's digest", async () => {
    const netlify = manifest("netlify");
    const signature = await signDelivery({
      manifest: netlify,
      headers: {},
      body: BODY,
      secret: SECRET,
    });
    expect(signature.split(".")).toHaveLength(3);
    const verdict = await verifyDelivery({
      manifest: netlify,
      headers: { "x-webhook-signature": signature },
      body: BODY,
      secret: SECRET,
    });
    expect(verdict.ok).toBe(true);
  });

  test("is refused when the digest is not this body's, or the token is not signed with this secret", async () => {
    const netlify = manifest("netlify");
    const signature = await signDelivery({
      manifest: netlify,
      headers: {},
      body: BODY,
      secret: SECRET,
    });
    const otherBody = await verifyDelivery({
      manifest: netlify,
      headers: { "x-webhook-signature": signature },
      body: `${BODY} `,
      secret: SECRET,
    });
    expect(otherBody).toMatchObject({ ok: false });
    const otherSecret = await verifyDelivery({
      manifest: netlify,
      headers: { "x-webhook-signature": signature },
      body: BODY,
      secret: `${SECRET}-else`,
    });
    expect(otherSecret).toMatchObject({ ok: false });
  });

  test("is refused when the token says nothing about the body at all", async () => {
    // A JWS signed with the right secret but with no `sha256` claim would otherwise let any body
    // through once somebody had seen one real delivery.
    const text = new TextEncoder();
    const b64 = (bytes: Uint8Array) =>
      btoa(String.fromCharCode(...bytes))
        .replace(/\+/g, "-")
        .replace(/\//g, "_")
        .replace(/=+$/, "");
    const head = b64(text.encode(JSON.stringify({ alg: "HS256", typ: "JWT" })));
    const claims = b64(text.encode(JSON.stringify({ iss: "netlify" })));
    const key = await crypto.subtle.importKey(
      "raw",
      text.encode(SECRET),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"],
    );
    const mac = new Uint8Array(
      await crypto.subtle.sign("HMAC", key, text.encode(`${head}.${claims}`)),
    );
    const verdict = await verifyDelivery({
      manifest: manifest("netlify"),
      headers: { "x-webhook-signature": `${head}.${claims}.${b64(mac)}` },
      body: BODY,
      secret: SECRET,
    });
    expect(verdict).toMatchObject({ ok: false });
  });
});

describe("the secret Perch hands out", () => {
  test("is thirty-two bytes of hex, and never the same twice", () => {
    const one = webhookSecret();
    expect(one).toMatch(/^[0-9a-f]{64}$/);
    expect(webhookSecret()).not.toBe(one);
  });
});

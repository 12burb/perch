import { describe, expect, test } from "bun:test";
import {
  allowNonce,
  INSPECTOR_PATH,
  injectInspector,
  isHtml,
  withInspector,
} from "../src/inject.ts";

/**
 * Task 2.16 (spec §5.6): the injection. The rules worth pinning are the ones that keep the
 * inspector out of places it must not be — a share link's page, an asset, a second copy of itself —
 * and the one that keeps a dev server's own CSP intact while letting this one script through.
 */

const options = { nonce: "abc", scriptUrl: INSPECTOR_PATH };

describe("injecting the inspector", () => {
  test("the script goes in before </head>, once", () => {
    const html = "<!doctype html><html><head><title>x</title></head><body>hi</body></html>";
    const once = injectInspector(html, options);
    expect(once).toContain(`<script data-perch-inspector="abc" src="${INSPECTOR_PATH}?nonce=abc"`);
    expect(once.indexOf("<script")).toBeLessThan(once.indexOf("</head>"));
    expect(injectInspector(once, options)).toBe(once);
  });

  test("a document with no head gets it at the top of the body", () => {
    const html = "<body><p>hi</p></body>";
    expect(injectInspector(html, options)).toBe(
      `<body><script data-perch-inspector="abc" src="${INSPECTOR_PATH}?nonce=abc" defer></script><p>hi</p></body>`,
    );
  });

  test("a document with neither is left exactly as it was", () => {
    expect(injectInspector("just text", options)).toBe("just text");
  });

  test("only HTML is rewritten", async () => {
    const script = new Response("console.log(1)", {
      headers: { "content-type": "text/javascript" },
    });
    expect(isHtml(script)).toBe(false);
    expect(await (await withInspector(script, options)).text()).toBe("console.log(1)");

    const page = new Response("<html><head></head><body></body></html>", {
      headers: { "content-type": "text/html; charset=utf-8", "content-length": "39" },
    });
    const injected = await withInspector(page, options);
    expect(await injected.text()).toContain("data-perch-inspector");
    // The length was the dev server's, and it is no longer true.
    expect(injected.headers.get("content-length")).toBeNull();
  });

  test("what has arrived is passed on, before and after the tag", async () => {
    // The shell of a page whose slow part is still being worked on.
    const pieces = ["<!doctype html><html><he", "ad><title>x</head></title></he", "ad><body>wait"];
    let send: (piece: string | null) => void = () => {};
    const page = new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          send = (piece) =>
            piece === null
              ? controller.close()
              : controller.enqueue(new TextEncoder().encode(piece));
        },
      }),
      { headers: { "content-type": "text/html" } },
    );
    const reader = (await withInspector(page, options)).body?.getReader();
    let seen = "";
    const next = async () => {
      seen += new TextDecoder().decode((await reader?.read())?.value);
      return seen;
    };
    send(pieces[0] ?? "");
    expect(await next()).toBe("<!doctype html><html><he");
    send(pieces[1] ?? "");
    // A tag that has begun is the only thing that waits, and a title is no place to end a head.
    expect(await next()).toBe("<!doctype html><html><head><title>x</head></title>");
    send(pieces[2] ?? "");
    expect(await next()).toBe(
      `<!doctype html><html><head><title>x</head></title><script data-perch-inspector="abc" src="${INSPECTOR_PATH}?nonce=abc" defer></script></head><body>wait`,
    );
    send(" no longer</body></html>");
    expect(await next()).toEndWith("<body>wait no longer</body></html>");
    send(null);
    expect((await reader?.read())?.done).toBe(true);
  });

  test("a page is not decoded on the way: its bytes are its own", async () => {
    const latin = Buffer.from("<html><head><title>caf\xe9</title></head><p>\xff\x00</p>", "latin1");
    const page = new Response(latin, {
      headers: { "content-type": "text/html; charset=iso-8859-1" },
    });
    const out = Buffer.from(await (await withInspector(page, options)).arrayBuffer());
    expect(out.toString("latin1")).toBe(
      injectInspector("<html><head><title>*</title></head>", options).replace("*", "caf\xe9") +
        "<p>\xff\x00</p>",
    );
  });

  test("it goes where the head really ends, however the page is cut up", async () => {
    const tag = `<script data-perch-inspector="abc" src="${INSPECTOR_PATH}?nonce=abc" defer></script>`;
    for (const page of [
      `<head><!-- </head> --><script>"</head><body>"</script><style>a{}</style>*</HEAD ><body>`,
      `<html><header>no head</header><body data-x="a>b" class='c'>*<p>1 < 2</p></head>`,
      `<head><title>a</title><script src="/x"></script>*</head>`,
    ]) {
      const html = page.replace("*", "");
      const expected = page.replace("*", tag);
      expect(injectInspector(html, options)).toBe(expected);
      for (const size of [1, 7]) {
        const cut = html.match(new RegExp(`[^]{1,${size}}`, "g")) ?? [];
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            for (const piece of cut) controller.enqueue(new TextEncoder().encode(piece));
            controller.close();
          },
        });
        const response = new Response(stream, { headers: { "content-type": "text/html" } });
        expect(await (await withInspector(response, options)).text()).toBe(expected);
      }
    }
    // Nowhere to put it, and a tag that never ended.
    for (const page of ["<p>one</p> and <bod", "a < b", `<body style="${"x".repeat(100_000)}`]) {
      expect(injectInspector(page, options)).toBe(page);
    }
    const long = `<body style="${"x".repeat(60_000)}">`;
    expect(injectInspector(long, options)).toBe(`${long}${tag}`);
  });

  test("a dev server's CSP keeps its rules and gains one nonce", () => {
    expect(allowNonce("default-src 'self'; script-src 'self'", "abc")).toBe(
      "default-src 'self'; script-src 'self' 'nonce-abc'",
    );
    // No script-src: the nonce goes on one derived from default-src rather than the rule being cut.
    expect(allowNonce("default-src 'self' https:", "abc")).toBe(
      "default-src 'self' https:; script-src 'self' https: 'nonce-abc'",
    );
    // Nothing to attach to: the policy is the dev server's and is left alone.
    expect(allowNonce("img-src *", "abc")).toBe("img-src *");
  });

  test("a response with a CSP comes back with the nonce allowed", async () => {
    const page = new Response("<html><head></head><body></body></html>", {
      headers: {
        "content-type": "text/html",
        "content-security-policy": "script-src 'self'",
      },
    });
    const injected = await withInspector(page, options);
    expect(injected.headers.get("content-security-policy")).toBe("script-src 'self' 'nonce-abc'");
  });
});

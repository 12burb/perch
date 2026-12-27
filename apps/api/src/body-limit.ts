/**
 * Reading a request's body no further than it may be. `await request.text()` holds the whole of it in
 * memory before anything looks at the length, and Bun's own limit is 128 MB a request.
 */
import type { MiddlewareHandler } from "hono";
import type { AppEnv } from "./context.ts";

/** The body as it arrived, or null once it is known to be more than `maxBytes`. */
export async function boundedBody(
  request: Request,
  maxBytes: number,
): Promise<Uint8Array<ArrayBuffer> | null> {
  if (Number(request.headers.get("content-length") ?? 0) > maxBytes) return null;
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of request.body ?? []) {
    size += chunk.byteLength;
    if (size > maxBytes) return null;
    chunks.push(chunk);
  }
  return new Uint8Array(Buffer.concat(chunks));
}

/**
 * Holds what comes after it to `maxBytes`. A body whose length is given is left where it is, since a
 * server gives no more than that; one without is read here and handed on. (Hono's own middleware hands
 * it on as a stream, which a second `new Request` around it, as better-auth's is, never gets out of
 * Bun.)
 */
export function bodyLimit(maxBytes: number, tooLarge: () => Error): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    const { raw } = c.req;
    if (!raw.body) return next();
    const declared = raw.headers.get("content-length");
    if (declared !== null && !raw.headers.has("transfer-encoding")) {
      if (Number(declared) > maxBytes) throw tooLarge();
      return next();
    }
    const body = await boundedBody(raw, maxBytes);
    if (!body) throw tooLarge();
    c.req.raw = new Request(raw.url, {
      method: raw.method,
      headers: raw.headers,
      signal: raw.signal,
      body,
    });
    return next();
  };
}

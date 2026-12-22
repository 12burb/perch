/**
 * Text Postgres will keep. `jsonb` and `text` refuse a NUL, and `jsonb` refuses half of a surrogate
 * pair, which is what an emoji cut by a `slice` leaves behind. Both arrive in what a tool printed (a
 * binary file read as text, a truncated log), and a transcript must not end over one character.
 */
export function storableText(text: string): string {
  // With the `u` flag a whole pair is one character, so only a half on its own is a surrogate.
  return text.replace(/\0|\p{Surrogate}/gu, "\ufffd");
}

/** The same for every string inside a value on its way to a `jsonb` column. */
export function storable<T>(value: T): T {
  // What needs changing is written as an escape by JSON.stringify, so most values stop here.
  if (!/\\u(0000|d[89a-f])/i.test(JSON.stringify(value) ?? "")) return value;
  return clean(value) as T;
}

function clean(value: unknown): unknown {
  if (typeof value === "string") return storableText(value);
  if (Array.isArray(value)) return value.map(clean);
  if (typeof value !== "object" || value === null || value instanceof Date) return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, one]) => [storableText(key), clean(one)]),
  );
}

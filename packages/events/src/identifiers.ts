/**
 * Perch identifiers in a line of text (spec §1, §7.8): `session:8f2c…`, `project:NEST`,
 * `channel:general`, `message:<id>`, `item:NEST-123` or `NEST-123` by itself, and the longhand,
 * `perch://ws/<slug>/<kind>/<id>`, which also says whose workspace it is about. The web app looks for
 * them on screen and the api says what each one is, so both read this one grammar.
 */
export const IDENTIFIER_KINDS = ["session", "project", "channel", "message", "item"] as const;
export type IdentifierKind = (typeof IDENTIFIER_KINDS)[number];

export type Identifier = {
  /** What a card is asked for and found again by: `kind:ref`, or the whole of a link with a slug. */
  identifier: string;
  kind: IdentifierKind;
  ref: string;
  /** The workspace a link names; without one it is the reader's own. */
  workspace?: string;
};

const KIND = IDENTIFIER_KINDS.join("|");
/** Ends in a letter or a digit, so the full stop after it is the sentence's. */
const REF = "[a-zA-Z0-9](?:[a-zA-Z0-9._-]{0,62}[a-zA-Z0-9])?";
const NAMED = new RegExp(`(?:^|[\\s(<])(${KIND}):(${REF})`, "g");
const LINK = new RegExp(`perch://(?:ws/([a-z0-9][a-z0-9-]{0,63})/)?(${KIND})/(${REF})`, "g");
/**
 * An item as people write it: the project's key in capitals, and its number. A key without a letter
 * takes `item:` in front, or every date would be asked about.
 */
const ITEM = /(?:^|[\s(<])((?=[0-9-]*[A-Z])[A-Z0-9](?:[A-Z0-9-]{0,61}[A-Z0-9])?-\d{1,9})(?![\w-])/g;

/** Every identifier in a piece of text, in the order it was written, without repeats. */
export function identifiersIn(text: string): Identifier[] {
  const found: (Identifier & { at: number })[] = [];
  const add = (at: number, kind: string | undefined, ref: string | undefined, link?: string[]) => {
    if (!kind || !ref) return;
    const [identifier = `${kind}:${ref}`, workspace] = link ?? [];
    found.push({
      at,
      identifier,
      kind: kind as IdentifierKind,
      ref,
      ...(workspace ? { workspace } : {}),
    });
  };
  for (const match of text.matchAll(NAMED)) add(match.index, match[1], match[2]);
  for (const match of text.matchAll(ITEM)) add(match.index, "item", match[1]);
  for (const match of text.matchAll(LINK)) {
    add(match.index, match[2], match[3], match[1] ? [match[0], match[1]] : undefined);
  }
  const seen = new Set<string>();
  return found
    .sort((a, b) => a.at - b.at)
    .filter((one) => !seen.has(one.identifier) && seen.add(one.identifier))
    .map(({ at: _at, ...one }) => one);
}

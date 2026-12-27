/**
 * What a bot is shown of something nobody said in words: a card Perch posted, and the delivery that
 * set the bot off (spec §5.3 `webhook`). All of it was written outside, so whatever goes to a model is
 * wrapped as that (ADR-0198).
 */
import { untrusted } from "@perch/bots";
import type { MessageBlock } from "@perch/db";

/** The most a model is shown of one delivery, and of one string in it. */
const DELIVERY = 12_000;
const DELIVERY_STRING = 1_000;
const DELIVERY_LIST = 20;
/** The most a bot that is code is handed of one, which it reads as an object: whole, or not at all. */
const DELIVERY_WHOLE = 256 * 1024;

export function clipped(text: string, most: number): string {
  return text.length <= most ? text : `${text.slice(0, most)}… (cut short)`;
}

/** What a card says: its words, and then everything else it shows. */
function lines(block: MessageBlock): string[] {
  const { type: _type, ...rest } = block;
  const { text, ...shown } = rest as Record<string, unknown>;
  const plain = (value: unknown) => (typeof value === "string" ? value : JSON.stringify(value));
  return [
    ...(typeof text === "string" && text ? [text] : []),
    ...Object.entries(shown).flatMap(([name, value]) => {
      if (value === undefined || value === null || value === "") return [];
      if (name !== "fields" || !Array.isArray(value)) return [`${name}: ${plain(value)}`];
      return value.map(
        (field: { label: string; value: string }) => `${field.label}: ${field.value}`,
      );
    }),
  ];
}

/** A card as a model reads it: words somebody outside may have written. */
export function cardWords(blocks: MessageBlock[]): string {
  return untrusted(blocks[0]?.type ?? "card", blocks.flatMap(lines).join("\n"));
}

export type Delivery = {
  provider: string;
  event: string | null;
  payload?: Record<string, unknown> | undefined;
};

/** What was delivered, cut to what is worth a model's reading: long strings, long lists, the rest. */
export function deliveryWords({ provider, event, payload }: Delivery): string {
  const body = JSON.stringify(payload ?? {}, (_key, value: unknown) => {
    if (typeof value === "string") return clipped(value, DELIVERY_STRING);
    if (!Array.isArray(value) || value.length <= DELIVERY_LIST) return value;
    return [...value.slice(0, DELIVERY_LIST), `… ${value.length - DELIVERY_LIST} more`];
  });
  return untrusted(provider, `${event ?? "delivery"}\n${clipped(body, DELIVERY)}`);
}

/** The same for a bot that is code: what the card says, field by field, and the body as it came. */
export function deliveryFields(
  { provider, event, payload }: Delivery,
  blocks: MessageBlock[],
): Record<string, unknown> {
  const card = blocks.find((block) => block.type === "webhook_card");
  const whole = JSON.stringify(payload ?? {}).length <= DELIVERY_WHOLE;
  return {
    provider,
    event,
    title: card?.title ?? "",
    url: card?.url ?? null,
    fields: card?.fields ?? [],
    payload: whole ? (payload ?? {}) : null,
  };
}

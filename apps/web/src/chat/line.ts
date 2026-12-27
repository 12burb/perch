import "@perch/ui/i18n/chat";
import { t } from "@perch/ui";
import type { MessageRow } from "../lib/queries.ts";
import { plainly } from "./said.tsx";

/** The words of a message, as they were written. */
export function wordsOf(row: Pick<MessageRow, "blocks">): string {
  return row.blocks
    .map((block) => String(block.text ?? block.code ?? ""))
    .filter(Boolean)
    .join("\n");
}

/** A message in the one line a list has for it: what it says, or the files it is. */
export function lineOf(row: Pick<MessageRow, "blocks" | "files">): string {
  return plainly(wordsOf(row)) || row.files.map((file) => file.name).join(", ") || t("chat.aCard");
}

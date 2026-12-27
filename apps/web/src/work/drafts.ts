import { create } from "zustand";

/**
 * Descriptions somebody is writing and has not saved, by item. The panel folds, a phone's sheet closes
 * and another card is opened, and each takes the editor away; what was typed stays here, in this tab's
 * memory, until it is saved (ADR-0211).
 */
export type Draft = {
  doc: object;
  text: string;
  /** The stored description it was begun from: a save over another one is refused. */
  version: string;
};

export const useDrafts = create<{ byItem: Record<string, Draft> }>(() => ({ byItem: {} }));

export function draftOf(itemId: string): Draft | undefined {
  return useDrafts.getState().byItem[itemId];
}

export function keepDraft(itemId: string, draft: Draft | null): void {
  useDrafts.setState(({ byItem }) => {
    const { [itemId]: _was, ...others } = byItem;
    return { byItem: draft ? { ...others, [itemId]: draft } : others };
  });
}

/** `sent` is stored as `version` now. What was typed while it was on its way is still a draft. */
export function draftSaved(itemId: string, sent: Draft, version: string): void {
  const now = draftOf(itemId);
  if (now) keepDraft(itemId, now === sent ? null : { ...now, version });
}

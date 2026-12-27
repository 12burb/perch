/**
 * What a message, a first turn and a work item may be made of. One place, because there are two doors
 * to each of them: the REST routes and Perch's own MCP server, and what one refuses the other has to.
 */
import { z } from "zod";

/**
 * What somebody typed or pasted to look for. A copy out of a terminal or a binary file can hold a zero
 * byte, which neither Postgres nor a program's argument takes; nothing is ever found by one.
 */
export function lookedFor(typed: string): string {
  return typed.replaceAll("\0", " ");
}

/** A message, however it is sent: as `text`, or as blocks with all their text together. */
export const MESSAGE_CHARS = 100_000;
export const messageText = z.string().max(MESSAGE_CHARS);
export const searchQuery = z.string().min(1).max(200);
export const engineId = z.string().min(1).max(64);
export const firstPrompt = z.string().min(1).max(100_000);
export const workTitle = z.string().trim().min(1).max(300);
export const workDescription = z.string().max(100_000);
/** 0 none, 1 urgent … 4 low. */
export const workPriority = z.number().int().min(0).max(4);
/** The board shows it as a link, so it is one a browser opens as a page. */
export const pullRequestUrl = z.url({ protocol: /^https?$/ }).max(500);

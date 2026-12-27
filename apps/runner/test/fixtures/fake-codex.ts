#!/usr/bin/env bun
/**
 * Stands in for `codex exec --json` (task 1.11): prints the documented JSONL stream for a prompt
 * (thread.started, item.*, turn.completed), resumes a thread when asked, and records its argv so
 * the test can check the flags the harness passes. The warnings on the way, and usage that counts
 * the thread rather than the turn, are what codex 0.154.0 prints.
 */
import { appendFileSync, readFileSync, writeFileSync, writeSync } from "node:fs";

const argv = process.argv.slice(2);
const log = process.env.FAKE_CLI_LOG;
if (log) appendFileSync(log, `${JSON.stringify(argv)}\n`);
const resumeAt = argv.indexOf("resume");
const threadId =
  resumeAt >= 0 ? (argv[resumeAt + 1] ?? "thread_x") : `thread_${Date.now().toString(36)}`;
const prompt = argv[argv.length - 1] ?? "";
/**
 * Written straight to the descriptor rather than through `process.stdout`: a script that ends
 * right after its last line can exit with a pipe write still buffered on Windows, and the harness
 * then sees a CLI that said nothing at all.
 */
const say = (event: Record<string, unknown>) => writeSync(1, `${JSON.stringify(event)}\n`);

say({ type: "thread.started", thread_id: threadId });
if (prompt.startsWith("warn")) {
  const message = "Model metadata for `gpt-9` not found. Defaulting to fallback metadata.";
  say({ type: "item.completed", item: { id: "item_w", type: "error", message } });
}
say({ type: "turn.started" });
if (prompt.startsWith("warn") || prompt.startsWith("give up")) {
  for (const n of [2, 3])
    say({ type: "error", message: `Reconnecting... ${n}/5 (no route to host)` });
}
if (prompt.startsWith("give up")) process.exit(1);
if (prompt.startsWith("fail")) {
  say({ type: "turn.failed", error: { message: "the model refused" } });
  // The real CLIs flush and tear down after their last event; the exit arriving after the next
  // turn has started is the race the harness has to survive.
  setTimeout(() => process.exit(1), 250);
}
if (prompt.startsWith("linger")) {
  // Its turn is over and it is still at it, until somebody stops it.
  if (log) writeFileSync(`${log}.lingers`, String(process.pid));
  say({ type: "turn.failed", error: { message: "the model refused" } });
  const timer = setInterval(() => {}, 1_000);
  process.on("SIGTERM", () => {
    clearInterval(timer);
    process.exit(143);
  });
} else if (prompt.startsWith("slow")) {
  const timer = setInterval(() => {
    say({
      type: "item.completed",
      item: { id: `msg_${Date.now()}`, type: "agent_message", text: "tick " },
    });
  }, 40);
  process.on("SIGTERM", () => {
    clearInterval(timer);
    process.exit(143);
  });
} else {
  say({ type: "item.started", item: { id: "item_0", type: "reasoning", text: "thinking" } });
  say({
    type: "item.started",
    item: { id: "item_1", type: "command_execution", command: "ls -la", status: "in_progress" },
  });
  say({
    type: "item.completed",
    item: {
      id: "item_1",
      type: "command_execution",
      command: "ls -la",
      aggregated_output: "README.md\n",
      exit_code: 0,
      status: "completed",
    },
  });
  say({
    type: "item.completed",
    item: {
      id: "item_2",
      type: "file_change",
      status: "completed",
      changes: [{ path: `${process.cwd()}/notes.txt`, kind: "add" }],
    },
  });
  say({
    type: "item.completed",
    item: {
      id: "item_3",
      type: "agent_message",
      text: `Codex says: ${resumeAt >= 0 ? "resumed" : "fresh"} ${prompt}`,
    },
  });
  // The thread's totals: a resumed one goes on counting.
  const book = log ? `${log}.${threadId}` : null;
  let turns = 1;
  try {
    if (book) turns += Number(readFileSync(book, "utf8"));
  } catch {
    // its first turn
  }
  if (book) writeFileSync(book, String(turns));
  say({
    type: "turn.completed",
    usage: { input_tokens: 12 * turns, cached_input_tokens: 0, output_tokens: 5 * turns },
  });
}

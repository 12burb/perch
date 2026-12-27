/**
 * What tells a command that stays up to stop: Ctrl-C, whoever started it, and the terminal it runs in
 * being closed. That last one ends a process that does not listen for it at once, and the agents it has
 * running, which lead process groups of their own, are not told by it at all: they would stay. Without a
 * terminal it is not listened for, so that `nohup` still does what it is for.
 */
export function stopSignals(terminal = process.stdout.isTTY === true): NodeJS.Signals[] {
  return ["SIGINT", "SIGTERM", ...(terminal ? (["SIGHUP"] as const) : [])];
}

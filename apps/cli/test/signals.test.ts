import { expect, test } from "bun:test";
import { stopSignals } from "../src/signals.ts";

/** What a command that stays up stops for: the terminal's end too, where it has a terminal. */
test("a terminal that is closed stops what runs in it, and nohup's is left alone", () => {
  expect(stopSignals(true)).toEqual(["SIGINT", "SIGTERM", "SIGHUP"]);
  expect(stopSignals(false)).toEqual(["SIGINT", "SIGTERM"]);
});

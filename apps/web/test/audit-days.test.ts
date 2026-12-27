import { expect, test } from "bun:test";
import { auditParams } from "../src/lib/queries.ts";

/** The table shows local times, so a day picked beside it is a local day too, summer time included. */
test("a day in the audit log's filters is the day the table shows", () => {
  const before = process.env.TZ;
  const range = (tz: string, day: string) => {
    process.env.TZ = tz;
    const { from, to } = auditParams({ from: day, to: day });
    return [from, to];
  };
  try {
    expect(range("America/Los_Angeles", "2026-12-24")).toEqual([
      "2026-12-24T08:00:00.000Z",
      "2026-12-25T07:59:59.999Z",
    ]);
    expect(range("Asia/Kolkata", "2026-12-24")).toEqual([
      "2026-12-23T18:30:00.000Z",
      "2026-12-24T18:29:59.999Z",
    ]);
    // A day of 23 hours, and one of 25.
    expect(range("Europe/Berlin", "2026-03-29")).toEqual([
      "2026-03-28T23:00:00.000Z",
      "2026-03-29T21:59:59.999Z",
    ]);
    expect(range("Europe/Berlin", "2026-10-25")).toEqual([
      "2026-10-24T22:00:00.000Z",
      "2026-10-25T22:59:59.999Z",
    ]);
  } finally {
    if (before === undefined) delete process.env.TZ;
    else process.env.TZ = before;
  }
});

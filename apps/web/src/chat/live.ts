/**
 * An open channel follows its events without reading itself again for each one (ADR-0208). An event
 * says which message changed and not what it says now, so that message is read, and however many
 * events come at once, what they name is read in one request. A bot rewriting its answer twice a
 * second, or the thousand events a laptop hears on waking, cost a request at a time and never a
 * queue of them.
 */

/** How long asks are gathered for before the work starts: a burst is one ask. */
const GATHER_MS = 40;
/** How long a read that failed waits before it is tried again, doubling up to the last of these. */
const RETRY_MS = 1_000;
const RETRY_AT_MOST_MS = 30_000;

export type Coalesced = { ask: () => void; stop: () => void };

/**
 * Runs `work` a moment after it is asked for, one run at a time. Whatever is asked while one is on
 * its way is a single run after it, so the last ask always has a run that began later than it did.
 */
export function coalesced(work: () => Promise<unknown>, waitMs = GATHER_MS): Coalesced {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let running = false;
  let again = false;
  let stopped = false;
  const run = async () => {
    timer = null;
    running = true;
    await work().catch(() => {});
    running = false;
    if (again) {
      again = false;
      ask();
    }
  };
  const ask = () => {
    if (stopped || timer) return;
    if (running) again = true;
    else timer = setTimeout(run, waitMs);
  };
  return {
    ask,
    stop: () => {
      stopped = true;
      again = false;
      if (timer) clearTimeout(timer);
      timer = null;
    },
  };
}

export type ChangesOptions<Row> = {
  /** The messages behind these ids, as they are now. */
  read: (ids: string[]) => Promise<Row[]>;
  land: (rows: Row[]) => void;
  /** More has changed than is worth naming one by one: read what is on screen again, once. */
  readAll: () => Promise<unknown>;
  /** How many ids one read may name. */
  most: number;
  waitMs?: number;
  retryMs?: number;
};

/** The messages events have named and the page has not read since. */
export class Changes<Row> {
  private waiting = new Set<string>();
  private reading = new Set<string>();
  private failures = 0;
  private retry: ReturnType<typeof setTimeout> | null = null;
  private readonly flow: Coalesced;

  constructor(private readonly options: ChangesOptions<Row>) {
    this.flow = coalesced(() => this.flush(), options.waitMs);
  }

  touch(...ids: string[]): void {
    for (const id of ids) this.waiting.add(id);
    if (ids.length > 0) this.flow.ask();
  }

  /** Whether a message is about to be read, or is being read: a page may not show it yet. */
  expects(id: string): boolean {
    return this.waiting.has(id) || this.reading.has(id);
  }

  stop(): void {
    this.flow.stop();
    if (this.retry) clearTimeout(this.retry);
  }

  private async flush(): Promise<void> {
    if (this.waiting.size === 0) return;
    this.reading = this.waiting;
    this.waiting = new Set();
    try {
      if (this.reading.size > this.options.most) await this.options.readAll();
      else this.options.land(await this.options.read([...this.reading]));
      this.failures = 0;
    } catch {
      for (const id of this.reading) this.waiting.add(id);
      this.later();
    } finally {
      this.reading = new Set();
    }
  }

  private later(): void {
    if (this.retry) clearTimeout(this.retry);
    const wait = (this.options.retryMs ?? RETRY_MS) * 2 ** this.failures++;
    this.retry = setTimeout(() => this.flow.ask(), Math.min(wait, RETRY_AT_MOST_MS));
  }
}

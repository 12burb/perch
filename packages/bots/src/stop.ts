/**
 * Stopping a run (spec §5.4 `/stop`, §5.7 "a kill switch"; ADR-0214). A run is one abort signal from
 * before its first query until its last write, and why it was stopped is the signal's reason: a
 * person, the time a run may take, or Perch itself going down.
 */

/** Why a run was stopped, in the words its row and its message say it in. */
export class RunStopped extends Error {
  constructor(why: string) {
    super(why);
    this.name = "RunStopped";
  }
}

/**
 * What `work` comes to, unless the run is stopped first: then this rejects with the reason at once,
 * and nobody waits for the work any longer. For whatever cannot be told to stop itself.
 */
export function unlessStopped<T>(signal: AbortSignal | undefined, work: Promise<T>): Promise<T> {
  if (!signal) return work;
  return new Promise<T>((resolve, reject) => {
    const stop = () => reject(signal.reason);
    if (signal.aborted) stop();
    else signal.addEventListener("abort", stop, { once: true });
    void work.then(resolve, reject).then(() => signal.removeEventListener("abort", stop));
  });
}

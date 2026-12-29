/**
 * One caller's request keys: which run each key started, so a start sent again gets that run.
 *
 * - A key is held from the moment its start begins, so two starts at the same moment share one run.
 * - A key whose run is still going is never forgotten.
 * - After the run ends, its key is kept for 10 minutes. At most 5000 ended keys are kept: past that, the
 *   one that ended first goes early.
 * - Keys are in memory only. A restart forgets them.
 */
export const KEEP_ENDED_KEY_MS = 10 * 60_000;
export const MAX_ENDED_KEYS = 5000;

export interface StartedRun {
  runId: string;
  /** Settles when the run has ended. Doesn't hold the result, so a kept key stays small. */
  ended: Promise<void>;
}

export interface KeyedStart {
  /** Identifies the request body, to tell a repeat from another request that uses the same key. */
  body: string;
  run: Promise<StartedRun>;
}

export class RequestKeys {
  private going = new Map<string, KeyedStart>();
  /** In the order the runs ended. */
  private ended = new Map<string, KeyedStart & { endedAt: number }>();

  /** Keys held now, those past their 10 minutes included until the next `find` or `hold`. */
  get size(): number {
    return this.going.size + this.ended.size;
  }

  find(key: string): KeyedStart | undefined {
    this.forgetOld();
    return this.going.get(key) ?? this.ended.get(key);
  }

  /** Call in the same tick as the `find` that returned nothing, so no other request gets in between. */
  hold(key: string, start: KeyedStart): void {
    this.forgetOld();
    this.going.set(key, start);
  }

  /** The start was refused or failed: the key is free again. */
  free(key: string): void {
    this.going.delete(key);
  }

  /** The run ended: its 10 minutes begin. */
  end(key: string): void {
    const start = this.going.get(key);
    if (!start) return;
    this.going.delete(key);
    this.ended.set(key, { ...start, endedAt: Date.now() });
    this.forgetOld();
  }

  private forgetOld(): void {
    const now = Date.now();
    for (const [key, { endedAt }] of this.ended) {
      if (this.ended.size <= MAX_ENDED_KEYS && now - endedAt < KEEP_ENDED_KEY_MS) break;
      this.ended.delete(key);
    }
  }
}

/**
 * Rejects stale, future-dated and previously seen inner events.
 *
 * An event is accepted only if created_at is within [now - maxAge, now + maxSkew]
 * and its id has not been seen within that window. Ids are remembered for
 * maxAge + maxSkew, after which the timestamp check alone rejects them.
 */
export class ReplayGuard {
  readonly #seen = new Map<string, number>();
  /**
   * Ids from known senders (users, admins). Kept apart so a flood of events
   * from throwaway keys can't evict them and re-open a replay.
   */
  readonly #pinned = new Map<string, number>();
  readonly #maxAgeSec: number;
  readonly #maxSkewSec: number;
  readonly #maxEntries: number;
  readonly #notBefore: number;

  /**
   * `notBefore` (unix seconds): reject anything created earlier. Set it to the
   * process start time so events captured before a restart (when the seen-id
   * cache was empty) cannot be replayed.
   */
  constructor(opts: { maxAgeSec?: number; maxSkewSec?: number; maxEntries?: number; notBefore?: number } = {}) {
    this.#maxAgeSec = opts.maxAgeSec ?? 180;
    this.#maxSkewSec = opts.maxSkewSec ?? 90;
    this.#maxEntries = opts.maxEntries ?? 100_000;
    this.#notBefore = opts.notBefore ?? 0;
  }

  /**
   * `pinned`: the sender is known (allowlisted user or admin). Its ids go in a
   * separate table that only known senders can fill, so strangers can't push
   * them out.
   */
  check(id: string, createdAt: number, now = Math.floor(Date.now() / 1000), pinned = false): "ok" | "stale" | "future" | "replay" {
    if (createdAt < now - this.#maxAgeSec || createdAt < this.#notBefore) return "stale";
    if (createdAt > now + this.#maxSkewSec) return "future";
    this.#prune(now);
    if (this.#seen.has(id) || this.#pinned.has(id)) return "replay";
    const table = pinned ? this.#pinned : this.#seen;
    if (table.size >= this.#maxEntries) {
      // Bounded memory: evict oldest insertion (Map preserves order).
      const first = table.keys().next().value;
      if (first !== undefined) table.delete(first);
    }
    table.set(id, now + this.#maxAgeSec + this.#maxSkewSec);
    return "ok";
  }

  #lastPrune = 0;
  #prune(now: number): void {
    if (now === this.#lastPrune) return;
    this.#lastPrune = now;
    for (const table of [this.#seen, this.#pinned]) {
      for (const [id, until] of table) if (until < now) table.delete(id);
    }
  }

  get size(): number {
    return this.#seen.size + this.#pinned.size;
  }
}

/** Small LRU set for de-duplicating identical outer events from many relays. */
export class SeenSet {
  readonly #set = new Set<string>();
  constructor(private readonly max = 10_000) {}
  /** Returns true if newly added, false if already present. */
  add(id: string): boolean {
    if (this.#set.has(id)) return false;
    this.#set.add(id);
    if (this.#set.size > this.max) {
      const first = this.#set.values().next().value;
      if (first !== undefined) this.#set.delete(first);
    }
    return true;
  }
}

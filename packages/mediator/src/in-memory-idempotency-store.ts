import type { Transaction } from "@eventfabric/core";
import type { ClaimResult, IdempotencyStore } from "./idempotency-store";

type Slot =
  | { status: "in_flight"; commandId: string; commandType: string; requestHash?: string; principalId?: string }
  | {
      status: "completed";
      result: unknown;
      commandType: string;
      requestHash?: string;
      principalId?: string;
      /** When the slot completed, for `cleanup` and cap eviction. */
      completedAt: number;
    };

/** Slot cap applied when the caller doesn't choose one. */
export const DEFAULT_MAX_SLOTS = 10_000;

export type InMemoryIdempotencyStoreOptions = {
  /**
   * Largest number of slots to keep. Once exceeded, the oldest *completed*
   * slots are dropped until the store is back under the cap. `in_flight`
   * slots are never evicted — dropping one would let a concurrent duplicate
   * through, and they are already bounded by live command concurrency.
   *
   * Dropping a completed slot means a later retry with that key runs the
   * command again instead of replaying the first result. That is the same
   * exposure this store already accepts on process restart, so the cap
   * widens an existing window rather than introducing a new failure mode.
   *
   * Default: `DEFAULT_MAX_SLOTS` (10,000). Pass `Infinity` for the
   * unbounded behaviour, but then prune with `cleanup` on a timer or the
   * map grows for as long as the process runs.
   */
  maxSlots?: number;
};

/**
 * Process-local idempotency store. Suitable for unit tests and
 * single-process deployments where the trade-offs are acceptable: state is
 * lost on restart, and retention is bounded (see `maxSlots`) rather than
 * complete, so a key may outlive its slot.
 *
 * Multi-process production deployments should use the postgres-backed
 * store, which keeps slots durably and prunes them with its own `cleanup`.
 *
 * The map is scoped per-tenant so the same idempotency key in different
 * tenants does not collide.
 *
 * Slots live outside any database transaction, so the store follows the
 * bus's `afterCommit` / `afterRollback` calls: a slot claimed or completed
 * in a transaction that rolls back is removed, like a database row would be.
 *
 * Completed slots are retained until evicted by the `maxSlots` cap or
 * dropped by `cleanup({ olderThan })`. Without one of those the map would
 * grow unboundedly, since a completed slot has no other reason to leave.
 */
export class InMemoryIdempotencyStore implements IdempotencyStore<Transaction> {
  private readonly slots = new Map<string, Slot>();
  /** Slot keys claimed or completed in a transaction that hasn't ended yet. */
  private readonly touched = new WeakMap<object, Set<string>>();
  private readonly maxSlots: number;

  constructor(opts: InMemoryIdempotencyStoreOptions = {}) {
    this.maxSlots = opts.maxSlots ?? DEFAULT_MAX_SLOTS;
  }

  /** Number of slots currently held. Useful in tests and for gauges. */
  get size(): number {
    return this.slots.size;
  }

  private touch(tx: Transaction, slotKey: string): void {
    const set = this.touched.get(tx) ?? new Set<string>();
    set.add(slotKey);
    this.touched.set(tx, set);
  }

  private slotKey(tenantId: string | undefined, key: string): string {
    return `${tenantId ?? "default"}::${key}`;
  }

  /**
   * Drops the oldest completed slots until the store is back under
   * `maxSlots`. Map iteration follows insertion order, and `complete`
   * overwrites a key in place rather than re-inserting it, so the order
   * tracks when each key was first claimed.
   */
  private evictIfNeeded(): void {
    if (this.slots.size <= this.maxSlots) return;
    for (const [key, slot] of this.slots) {
      if (this.slots.size <= this.maxSlots) return;
      // Never evict in_flight: a duplicate would slip past the claim check.
      if (slot.status === "completed") this.slots.delete(key);
    }
  }

  async claim(
    _tx: Transaction,
    params: { key: string; commandType: string; commandId: string; tenantId?: string; requestHash?: string; principalId?: string }
  ): Promise<ClaimResult> {
    const slotKey = this.slotKey(params.tenantId, params.key);
    const existing = this.slots.get(slotKey);
    if (!existing) {
      this.slots.set(slotKey, {
        status: "in_flight",
        commandId: params.commandId,
        commandType: params.commandType,
        requestHash: params.requestHash,
        principalId: params.principalId,
      });
      this.touch(_tx, slotKey);
      this.evictIfNeeded();
      return { state: "claimed" };
    }
    if (existing.status === "completed") {
      return {
        state: "completed",
        result: existing.result,
        commandType: existing.commandType,
        ...(existing.requestHash !== undefined ? { requestHash: existing.requestHash } : {}),
        ...(existing.principalId !== undefined ? { principalId: existing.principalId } : {}),
      };
    }
    return { state: "in_flight" };
  }

  async complete(
    _tx: Transaction,
    params: { key: string; tenantId?: string; result: unknown }
  ): Promise<void> {
    const slotKey = this.slotKey(params.tenantId, params.key);
    const prior = this.slots.get(slotKey);
    this.slots.set(slotKey, {
      status: "completed",
      result: params.result,
      commandType: prior?.commandType ?? "",
      requestHash: prior?.requestHash,
      principalId: prior?.principalId,
      completedAt: Date.now(),
    });
    this.touch(_tx, slotKey);
    this.evictIfNeeded();
  }

  async release(
    _tx: Transaction,
    params: { key: string; tenantId?: string; error: Error }
  ): Promise<void> {
    const slotKey = this.slotKey(params.tenantId, params.key);
    this.slots.delete(slotKey);
  }

  afterCommit(tx: Transaction): void {
    this.touched.delete(tx);
  }

  afterRollback(tx: Transaction): void {
    for (const slotKey of this.touched.get(tx) ?? []) this.slots.delete(slotKey);
    this.touched.delete(tx);
  }

  /**
   * Prunes completed slots that finished before `olderThan`. The in-memory
   * counterpart to `PgIdempotencyStore.cleanup` — call it from a timer if
   * you have raised `maxSlots`, or to bound retention by age rather than
   * by count. Returns the number of slots dropped.
   *
   * Takes no transaction: these slots live outside the database, so there
   * is nothing to roll back. `in_flight` slots are left alone; a crashed
   * handler's slot is cleared by the bus's `afterRollback`, and this store
   * does not outlive the process it leaked in.
   */
  cleanup(params: { olderThan: Date }): number {
    const cutoff = params.olderThan.getTime();
    let dropped = 0;
    for (const [key, slot] of this.slots) {
      if (slot.status === "completed" && slot.completedAt < cutoff) {
        this.slots.delete(key);
        dropped++;
      }
    }
    return dropped;
  }

  /** Test-only helper: drops all slots. */
  clear(): void {
    this.slots.clear();
  }
}

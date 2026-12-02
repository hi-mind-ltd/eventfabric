import { describe, it, expect } from "vitest";
import { InMemoryIdempotencyStore, DEFAULT_MAX_SLOTS } from "../src/in-memory-idempotency-store";

describe("InMemoryIdempotencyStore", () => {
  const tx = {} as const;

  it("first claim wins, returns claimed", async () => {
    const store = new InMemoryIdempotencyStore();
    const result = await store.claim(tx, { key: "k1", commandType: "X", commandId: "c1" });
    expect(result).toEqual({ state: "claimed" });
  });

  it("second claim while in-flight returns in_flight", async () => {
    const store = new InMemoryIdempotencyStore();
    await store.claim(tx, { key: "k1", commandType: "X", commandId: "c1" });
    const second = await store.claim(tx, { key: "k1", commandType: "X", commandId: "c2" });
    expect(second).toEqual({ state: "in_flight" });
  });

  it("after complete, claim returns completed with stored result", async () => {
    const store = new InMemoryIdempotencyStore();
    await store.claim(tx, { key: "k1", commandType: "X", commandId: "c1" });
    await store.complete(tx, { key: "k1", result: { ok: true } });
    const second = await store.claim(tx, { key: "k1", commandType: "X", commandId: "c2" });
    expect(second).toEqual({ state: "completed", result: { ok: true }, commandType: "X" });
  });

  it("release clears the slot, next claim wins", async () => {
    const store = new InMemoryIdempotencyStore();
    await store.claim(tx, { key: "k1", commandType: "X", commandId: "c1" });
    await store.release(tx, { key: "k1", error: new Error("boom") });
    const second = await store.claim(tx, { key: "k1", commandType: "X", commandId: "c2" });
    expect(second).toEqual({ state: "claimed" });
  });

  it("scopes slots per tenant — same key in different tenants does not collide", async () => {
    const store = new InMemoryIdempotencyStore();
    const a = await store.claim(tx, { key: "k1", commandType: "X", commandId: "c1", tenantId: "acme" });
    const b = await store.claim(tx, { key: "k1", commandType: "X", commandId: "c2", tenantId: "contoso" });
    expect(a).toEqual({ state: "claimed" });
    expect(b).toEqual({ state: "claimed" });
  });

  it("clear() drops all slots", async () => {
    const store = new InMemoryIdempotencyStore();
    await store.claim(tx, { key: "k1", commandType: "X", commandId: "c1" });
    store.clear();
    const after = await store.claim(tx, { key: "k1", commandType: "X", commandId: "c2" });
    expect(after).toEqual({ state: "claimed" });
  });

  describe("bounded retention", () => {
    it("evicts the oldest completed slots once maxSlots is exceeded", async () => {
      const store = new InMemoryIdempotencyStore({ maxSlots: 3 });
      for (const k of ["k1", "k2", "k3", "k4", "k5"]) {
        await store.claim(tx, { key: k, commandType: "X", commandId: `c-${k}` });
        await store.complete(tx, { key: k, result: k });
      }
      expect(store.size).toBe(3);
      // k1/k2 are gone, so their keys are claimable again.
      expect(await store.claim(tx, { key: "k1", commandType: "X", commandId: "n1" })).toEqual({ state: "claimed" });
      // The newest survivors still replay their result.
      expect(await store.claim(tx, { key: "k5", commandType: "X", commandId: "n5" })).toMatchObject({
        state: "completed",
        result: "k5",
      });
    });

    it("never evicts in_flight slots, even over the cap", async () => {
      const store = new InMemoryIdempotencyStore({ maxSlots: 2 });
      for (const k of ["a", "b", "c", "d"]) {
        await store.claim(tx, { key: k, commandType: "X", commandId: `c-${k}` });
      }
      // All four are in_flight, so none may be dropped: a duplicate would
      // otherwise slip past the claim check.
      expect(store.size).toBe(4);
      for (const k of ["a", "b", "c", "d"]) {
        expect(await store.claim(tx, { key: k, commandType: "X", commandId: "dup" })).toEqual({ state: "in_flight" });
      }
    });

    it("evicts only completed slots, keeping in_flight ones", async () => {
      const store = new InMemoryIdempotencyStore({ maxSlots: 2 });
      await store.claim(tx, { key: "live", commandType: "X", commandId: "c-live" });
      for (const k of ["d1", "d2", "d3"]) {
        await store.claim(tx, { key: k, commandType: "X", commandId: `c-${k}` });
        await store.complete(tx, { key: k, result: k });
      }
      expect(await store.claim(tx, { key: "live", commandType: "X", commandId: "dup" })).toEqual({ state: "in_flight" });
    });

    it("is unbounded when maxSlots is Infinity", async () => {
      const store = new InMemoryIdempotencyStore({ maxSlots: Infinity });
      for (let i = 0; i < 50; i++) {
        await store.claim(tx, { key: `k${i}`, commandType: "X", commandId: `c${i}` });
        await store.complete(tx, { key: `k${i}`, result: i });
      }
      expect(store.size).toBe(50);
    });

    it("defaults to a finite cap rather than growing without bound", () => {
      const store = new InMemoryIdempotencyStore();
      expect(DEFAULT_MAX_SLOTS).toBe(10_000);
      expect(Number.isFinite(DEFAULT_MAX_SLOTS)).toBe(true);
      expect(store.size).toBe(0);
    });
  });

  describe("cleanup", () => {
    it("drops completed slots older than the cutoff and reports the count", async () => {
      const store = new InMemoryIdempotencyStore();
      await store.claim(tx, { key: "old", commandType: "X", commandId: "c1" });
      await store.complete(tx, { key: "old", result: 1 });

      // Cutoff in the future: the slot completed before it.
      const dropped = store.cleanup({ olderThan: new Date(Date.now() + 1_000) });
      expect(dropped).toBe(1);
      expect(store.size).toBe(0);
      expect(await store.claim(tx, { key: "old", commandType: "X", commandId: "c2" })).toEqual({ state: "claimed" });
    });

    it("keeps completed slots newer than the cutoff", async () => {
      const store = new InMemoryIdempotencyStore();
      await store.claim(tx, { key: "fresh", commandType: "X", commandId: "c1" });
      await store.complete(tx, { key: "fresh", result: 1 });

      const dropped = store.cleanup({ olderThan: new Date(Date.now() - 60_000) });
      expect(dropped).toBe(0);
      expect(await store.claim(tx, { key: "fresh", commandType: "X", commandId: "c2" })).toMatchObject({
        state: "completed",
      });
    });

    it("leaves in_flight slots alone whatever the cutoff", async () => {
      const store = new InMemoryIdempotencyStore();
      await store.claim(tx, { key: "live", commandType: "X", commandId: "c1" });
      expect(store.cleanup({ olderThan: new Date(Date.now() + 60_000) })).toBe(0);
      expect(await store.claim(tx, { key: "live", commandType: "X", commandId: "c2" })).toEqual({ state: "in_flight" });
    });
  });
});

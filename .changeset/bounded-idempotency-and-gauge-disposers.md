---
"@eventfabric/mediator": patch
"@eventfabric/mediator-opentelemetry": patch
"@eventfabric/sagas-opentelemetry": patch
---

`InMemoryIdempotencyStore` bounds its own retention. A completed slot had no reason to leave the map — no TTL, no cap, and the only bulk removal was the test-only `clear()` — so every command carrying an idempotency key leaked a slot holding its full result payload for as long as the process ran. `maxSlots` (default 10,000) now drops the oldest *completed* slots once the cap is exceeded, and `cleanup({ olderThan })` prunes by age, mirroring `PgIdempotencyStore.cleanup`. `in_flight` slots are never evicted, so a concurrent duplicate can't slip past the claim check. Losing a completed slot re-runs a retried command instead of replaying its first result — the exposure this store already accepts on restart. Pass `maxSlots: Infinity` for the previous unbounded behaviour.

`createCommandIdempotencyGauges` and `createSagaQueueGauges` return a disposer that unregisters their observable-gauge callbacks. `addCallback` was never paired with `removeCallback` and both functions returned `void`, so there was no way to tear the gauges down: wiring them more than once — per tenant, or per test — left every earlier callback registered, each holding its closure over the pool or store and still reporting on every collection cycle. Callers that ignore the return value are unaffected.

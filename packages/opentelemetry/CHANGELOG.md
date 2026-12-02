# @eventfabric/opentelemetry

## 0.4.3

### Patch Changes

- @eventfabric/core@0.4.3

## 0.4.2

### Patch Changes

- Updated dependencies [7dc50a3]
  - @eventfabric/core@0.4.2

## 0.4.1

### Patch Changes

- 9ce0828: Fix robustness bugs found in review.

  - **Query builder (postgres):** the fluent builder no longer puts column names, operators, sort direction, JSONB keys, `limit` or `offset` into the SQL text unchecked. JSONB keys, `limit` and `offset` are parameters; column names must be plain identifiers; operators and sort direction must come from a fixed set. Invalid input throws.
  - **Migrations (postgres):** concurrent `migrate()` calls (several app instances starting at once) are serialized with an advisory lock, and `enablePartitioning()` re-checks under the table lock, so a second caller backs off instead of breaking the new partitioned table. New `PgPartitionManager.enablePartitioningOn(client)`.
  - **Saga loops (sagas):** the timer scheduler and command dispatcher keep running after a round throws (e.g. the database is down). They report via the new `onLoopError` observer hook, back off (`errorBackoff` option), and `stop()` interrupts the sleep. `sagas-opentelemetry` counts `eventfabric.saga.loop_error_total`.
  - **Failed saves (core, postgres):** `Repository.save()` and `saveChangesAsync()` change the in-memory aggregate only after the commit. A failed save keeps the pending events and old version, so a retry writes them instead of silently returning `null`. New `AggregateRoot.peekPendingEvents()` and `markCommitted()`.
  - **Backoff (core):** the first retry waits `minMs`, not `minMs * factor`.
  - **OpenTelemetry:** per-event, per-command and per-instance ids (`global_position`, positions, `command_id`, `idempotency_key`, `principal_id`, `correlation_id`, `saga_instance`, `timer_id`) are no longer metric attributes; they stay on spans. Dashboards that grouped metrics by these labels need updating.

- Updated dependencies [9ce0828]
- Updated dependencies [6d1ca13]
- Updated dependencies [9ce0828]
- Updated dependencies [9ce0828]
- Updated dependencies [9ce0828]
- Updated dependencies [9ce0828]
  - @eventfabric/core@0.4.1

## 0.4.0

### Patch Changes

- Updated dependencies [015b888]
- Updated dependencies [015b888]
- Updated dependencies [015b888]
- Updated dependencies [015b888]
- Updated dependencies [015b888]
- Updated dependencies [015b888]
- Updated dependencies [015b888]
  - @eventfabric/core@0.4.0

## 0.3.0

### Patch Changes

- Updated dependencies [073ced2]
  - @eventfabric/core@0.3.0

## 0.2.0

### Patch Changes

- Updated dependencies [b8b08cc]
  - @eventfabric/core@0.2.0

## 0.2.0-beta.0

### Patch Changes

- Updated dependencies
  - @eventfabric/core@0.2.0-beta.0

## 0.1.10

### Patch Changes

- e03f235: **Fix:** export `InlineProjection`, `Snapshot`, `SnapshotPolicy`, `SnapshotStore`, and `AsyncProcessorConfig` from `@eventfabric/core`.

  Previous patch attempted to re-export `InlineProjection` from the barrel, but the bundled `dist/index.d.ts` still omitted it. Root cause: with `treeshake: true` in tsup, `rollup-plugin-dts` inlines an interface as a private `declare` (and drops the public re-export) when its source file is reached via a value-style `import { Foo }` rather than `import type { Foo }`. Switched the offending imports in `inline-projector.ts`, `repository.ts`, and `snapshot-store.ts` to `import type`. Also added the snapshot module to the package barrel — `Snapshot`, `SnapshotPolicy`, and `SnapshotStore` were never re-exported, leaving consumers unable to type a custom `Repository` options object — and exposed `AsyncProcessorConfig` for the same reason.

- Updated dependencies [e03f235]
  - @eventfabric/core@0.1.10

## 0.1.9

### Patch Changes

- e03f235: **Fix:** export `InlineProjection` interface from `@eventfabric/core`.

  The interface was defined but never re-exported from the package barrel, so consumers couldn't import it to type their own inline projections. Also renamed the source file from `inline-protection.ts` to `inline-projection.ts` to fix the typo.

- Updated dependencies [e03f235]
  - @eventfabric/core@0.1.9

## 0.1.8

### Patch Changes

- 7627b12: **Fix:** switch each package's `build` from raw `tsc` to `tsup`, producing a single bundled `dist/index.js` plus a single `dist/index.d.ts`.

  The previous build emitted extensionless re-exports in the published `dist/` (e.g. `export * from './types'`), which are not resolvable by Node's strict ESM loader or by TypeScript consumers using `moduleResolution: "nodenext"`. Affected consumers saw errors like `Cannot find module '.../dist/types' imported from .../dist/index.js` at runtime and `has no exported member 'HandlerMap'` at compile time.

  Bundling with tsup eliminates the internal re-export chain entirely — each package ships one ESM module with one types file — so consumers load it cleanly regardless of their module resolution strategy, and the published artifact is a few KB smaller. Source is unchanged; `typecheck` still runs against `tsc` for full type coverage.

  No API changes.

- Updated dependencies [7627b12]
  - @eventfabric/core@0.1.8

## 0.1.7

### Patch Changes

- 8bb3c69: **Fix:** `loadAggregateAsync` now uses the registered snapshot store instead of always replaying the full event stream. When a snapshot store is registered for the aggregate type, the session loads the latest snapshot, hydrates the aggregate from it, and replays only events after the snapshot's version. Falls back to full replay when no snapshot store is registered or no snapshot has been written yet.
- Updated dependencies [8bb3c69]
  - @eventfabric/core@0.1.7

## 0.1.6

### Patch Changes

- 38db6da: **Fix (contains narrow breaking changes):** Catch-up and async projections are now properly tenant-aware under conjoined multi-tenancy. Before this change, projections silently read and wrote data in the wrong tenant when events were raised under a non-default tenant — a data-loss bug under any real multi-tenant load.

  Released as a patch because `createCatchUpProjector(pool, store)` / `createAsyncProjectionRunner(pool, store, projections, opts)` — the factories used by almost all consumers — have unchanged signatures and require no code updates. The breaking changes affect only users who implement `ProjectionCheckpointStore` / `EventStore` themselves, or who bypass the factories and call the `CatchUpProjector` / `AsyncProjectionRunner` constructors directly.

  ### What changed

  - `ProjectionCheckpointStore.get` / `set` now take a `tenantId` argument. Checkpoints are keyed by `(projection_name, tenant_id)`.
  - `EventStore.loadGlobal` takes an optional `tenantId` filter; a new `EventStore.discoverActiveTenants` method returns the tenants with pending work past a given global position.
  - `CatchUpProjector` now takes a `TenantScopedUnitOfWorkFactory` (instead of `UnitOfWork`). Each round it discovers active tenants, opens one transaction per tenant, and advances a per-tenant checkpoint. Tenants are round-robined for fairness; a handler failure for tenant A isolates to A only. Use `createCatchUpProjector(pool, store)` as before — the pg layer handles the factory wiring.
  - `AsyncProjectionRunner` likewise takes the factory. Outbox claim/ack/dead-letter still run cross-tenant; handler invocations narrow the transaction to the event's tenant.
  - `PgUnitOfWork` implements `TenantScopedUnitOfWorkFactory` with `forTenant(id)` and `narrow(tx, id)`.

  ### Migration

  **Database:** Migration `009_per_tenant_projection_checkpoints` drops the old `projection_checkpoints` PK on `projection_name` and replaces it with composite `(projection_name, tenant_id)`. Run `migrate(pool)` at startup as usual — the new migration is applied automatically.

  **Existing deployments:** Checkpoints written under the old scheme are preserved and associated with `tenant_id = 'default'`. If your deployment had non-default tenants processing events under the old scheme, those tenants will re-process their events from `global_position = 0` after upgrade (handlers must be idempotent — they were supposed to be anyway). Single-tenant deployments see no behavioural change.

  **Projection authors:** `loadStream` / `append` inside a projection handler now filter by the correct tenant automatically — delete any manual `{ client: tx.client, tenantId: env.tenantId }` workarounds.

  **If you implement `ProjectionCheckpointStore` yourself:** update signatures to include `tenantId`. If you implement `EventStore`, add `discoverActiveTenants` and accept `tenantId?` on `loadGlobal`.

- Updated dependencies [38db6da]
  - @eventfabric/core@0.1.6

## 0.1.5

### Patch Changes

- 44f3472: Add conjoined multi-tenancy support with `TenantResolver`. All tables now include a `tenant_id` column (DEFAULT 'default' for backwards compatibility). `SessionFactory` accepts a `Pool` (single-tenant) or a `TenantResolver` (multi-tenant). `PgEventStore` and `PgSnapshotStore` constructors refactored to options bag.

  ### Migration guide

  **PgEventStore** — positional args replaced with options bag:

  ```typescript
  // Before
  new PgEventStore("eventfabric.events", "eventfabric.outbox", myUpcaster);
  // After
  new PgEventStore({ upcaster: myUpcaster });
  // Or with defaults (most common)
  new PgEventStore();
  ```

  **PgSnapshotStore** — positional args replaced with options bag:

  ```typescript
  // Before
  new PgSnapshotStore("eventfabric.snapshots", 2, upcasters);
  // After
  new PgSnapshotStore({ currentSchemaVersion: 2, upcasters });
  // Or with defaults (most common)
  new PgSnapshotStore();
  ```

  **Multi-tenancy** — opt-in, no changes needed for single-tenant:

  ```typescript
  // Single-tenant (unchanged)
  const factory = new SessionFactory(pool, store);
  const session = factory.createSession();

  // Multi-tenant (conjoined)
  const resolver = new ConjoinedTenantResolver(pool);
  const factory = new SessionFactory(resolver, store);
  const session = factory.createSession("tenant-acme");
  ```

- Updated dependencies [44f3472]
  - @eventfabric/core@0.1.5

## 0.1.4

### Patch Changes

- 3ba92d4: Align package versions across all linked packages. Add OpenTelemetry README with usage details for async runner and catch-up observers. Update core README to show Session API instead of deprecated Repository pattern.
- Updated dependencies [3ba92d4]
  - @eventfabric/core@0.1.4

## 0.1.2

### Patch Changes

- f54bce9: Add partitioning, migrator, and performance optimizations
- Updated dependencies [f54bce9]
  - @eventfabric/core@0.1.2

## 0.1.1

### Patch Changes

- 4438c66: Initial release setup with npm Trusted Publishing
- Updated dependencies [4438c66]
  - @eventfabric/core@0.1.1

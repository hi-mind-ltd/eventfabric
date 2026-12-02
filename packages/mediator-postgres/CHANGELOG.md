# @eventfabric/mediator-postgres

## 0.4.3

### Patch Changes

- c974c0c: Values Postgres can't store are refused before the write with `UnstorableValueError`, naming the field, instead of failing inside Postgres partway through a transaction.

  - A null character (U+0000) or a lone UTF-16 surrogate (half an emoji) anywhere in an event's payload, a snapshot's state, an event type, correlation or causation id, outbox topic, dismissal reason or author: Postgres refuses both in jsonb and in text.
  - An indexed key longer than `MAX_KEY_BYTES` (512 UTF-8 bytes): tenant id, aggregate name and id, event type, and `PgIdempotencyStore`'s idempotency key, which often comes from a client header. Postgres limits an index entry to 2704 bytes.

  Nothing is written when a value is refused: not the event, not the stream's version. The value isn't changed either: an event is a fact the aggregate has already applied, so stripping characters belongs where the text enters the application. `assertStorableText`, `assertStorableKey` and `assertStorableJson` are exported for doing that check yourself.

  `append()` and `PgSnapshotStore.save()` serialize each payload once and send that string, as before.

- Updated dependencies [e8faffc]
- Updated dependencies [c974c0c]
  - @eventfabric/postgres@0.4.3
  - @eventfabric/mediator@0.4.3

## 0.4.2

### Patch Changes

- Updated dependencies [8cdda64]
  - @eventfabric/mediator@0.4.2
  - @eventfabric/postgres@0.4.2

## 0.4.1

### Patch Changes

- 6d1ca13: Fix data-loss and false-alarm bugs found in review.

  - **Outbox:** `ack`, `release`, `releaseWithError` and `deadLetter` take an optional `workerId` and only act while that worker still holds the lease. The async runner passes it, so a handler that outlived `leaseMs` can no longer commit twice (a late ack throws `LeaseLostError` and rolls back) or free another worker's lock. In batch mode a failure is charged only to the row that failed, so one poison row no longer sends its whole batch to the dead-letter queue.
  - **Saga timers:** new optional `SagaTimerStore.lockClaimed`. The scheduler re-checks each claimed timer at delivery and skips one that was cancelled or re-scheduled after the claim (round result `skipped`, observer hook `onTimerSkipped`, and `result="skipped"` on `eventfabric.saga.timer_fire_total`). `PgSagaTimerStore.markFired` only changes a claimed row, so a timer that re-schedules its own id keeps running.
  - **Session:** a snapshot written by `saveChangesAsync` now holds the state at the saved version. Before, a direct `append` snapshotted only the events of that save.
  - **Hash chain:** a process that has not registered a tamper-evident aggregate now extends its chained streams instead of breaking them (or refuses, without `hashChain.secret`). Payloads containing a `Date` no longer fail verification.
  - **Idempotency:** reusing an idempotency key for a different command type, or for the same type with a different payload, throws `IdempotencyKeyConflictError` instead of returning the other command's result. `@eventfabric/mediator-postgres` adds migration `018_command_request_hash` (a `request_hash` column), applied by `migrate(pool, { extensions: [commandsMigrations] })`.

- 9ce0828: Tighten tenant and caller checks.

  - **Command bus (mediator):** a command whose `metadata.tenantId` would switch the transaction to another tenant is rejected with `UnvalidatedTenantError` unless the bus has a `tenantValidator` or the new `trustTenantMetadata: true`. The bus used to follow the metadata unchecked. Single-tenant setups are not affected. A multi-tenant bus that a saga dispatcher sends to needs one of the two.
  - **Idempotency (mediator, mediator-postgres):** the principal that first used a key is stored (migration `020_command_principal` adds `command_idempotency.principal_id`). The same key from a different principal throws `IdempotencyKeyConflictError` with `reason: "principal"` instead of returning the first caller's result. Run `migrate()` before the new version handles commands.
  - **`loadGlobal` (core, postgres):** without `tenantId` it returns the transaction's tenant only. Cross-tenant reads need `allTenants: true`.

- Updated dependencies [9ce0828]
- Updated dependencies [6d1ca13]
- Updated dependencies [9ce0828]
- Updated dependencies [9ce0828]
- Updated dependencies [9ce0828]
- Updated dependencies [9ce0828]
  - @eventfabric/postgres@0.4.1
  - @eventfabric/mediator@0.4.1

## 0.4.0

### Patch Changes

- Updated dependencies [015b888]
- Updated dependencies [015b888]
- Updated dependencies [015b888]
- Updated dependencies [015b888]
- Updated dependencies [015b888]
  - @eventfabric/postgres@0.4.0
  - @eventfabric/mediator@0.4.0

## 0.3.0

### Patch Changes

- Updated dependencies [073ced2]
  - @eventfabric/postgres@0.3.0
  - @eventfabric/mediator@0.3.0

## 0.2.0

### Minor Changes

- b8b08cc: Initial beta release.

  Six new packages introducing the mediator (command pipeline) and saga primitive:

  - **`@eventfabric/mediator`** — abstract `Command` envelope, `CommandBus`, idempotency middleware framework, built-in `createLoggingMiddleware`, in-memory `IdempotencyStore`. Tenant safety: `tenantValidator` hook + `requireTenantId` flag run before any transaction opens. In-flight conflict waiting happens OUTSIDE the bus transaction so connections + row locks are released during the poll. Backend-agnostic — pair with `@eventfabric/mediator-postgres` for PG-backed idempotency and `@eventfabric/mediator-opentelemetry` for tracing + metrics. Roadmap: queries and notifications.
  - **`@eventfabric/mediator-postgres`** — Postgres-backed `PgIdempotencyStore` with claim-recovery from `failed` rows, `resetStaleInFlight` watchdog, `cleanup` retention method, migration `010_command_idempotency`.
  - **`@eventfabric/mediator-opentelemetry`** — `createCommandBusObserver` middleware (tracing span per command + sent/duration metrics labelled by command type and result), `createCommandIdempotencyGauges` (observable gauges for `in_flight` count and oldest-`in_flight` age — the watchdog alert), and `createCommandRetentionMetrics` (counter for retention sweep row counts).
  - **`@eventfabric/sagas`** — `Saga<S, E>` interface (pure reducer over events + timers), optional `SagaStateUpcaster` for schema evolution, `applySagaTransition` runner, `sagaAsAsyncProjection` adapter, `SagaCommandDispatcher` (with exponential `retryBackoffMs` and bounded `gracefulShutdownMs`), `SagaTimerScheduler` (with safe-by-default `onOrphanedTimer: "fail"` policy), in-memory stores, vendor-neutral observer hooks. Sagas emit commands via `@eventfabric/mediator` — emitted commands always inherit the saga's tenant (authors cannot pivot tenants) and carry `causationId` from the triggering event.
  - **`@eventfabric/sagas-postgres`** — `PgSagaStateStore` (optimistic CAS on `state_version`, `cleanupTerminal` retention, `reactivate` DLQ requeue), `PgSagaCommandQueue` (FOR UPDATE SKIP LOCKED outbox, optional `claimStrategy: "fair-by-tenant"` to prevent starvation, `cleanupFailed` retention, `requeue` DLQ method, retry backoff via `next_attempt_at`), `PgSagaTimerStore` (`markFailed` for orphan handling, `cleanupTerminal` retention — defaults to fired-only so cancelled rows stay for triage), stuck-claimed watchdogs on all three, migrations `011-014`. Migration `014_saga_pipeline_hardening` adds `causation_event_id`, `next_attempt_at`, `last_error`, the `failed` timer status, and a nullable `source` column on `schema_migrations` for package attribution.
  - **`@eventfabric/sagas-opentelemetry`** — OTel adapter for saga tracing + counters + duration histograms, observable gauges `pending_commands_lag_seconds` and `scheduled_messages_overdue_count` (the alert), plus `createSagaRetentionMetrics` (per-table counter for retention sweep counts).

  Also adds the `TenantAwareUnitOfWork<TTx>` type to `@eventfabric/core` (formalises the `forTenant` extension the mediator + sagas rely on).

  See `examples/banking-api-saga/` for a runnable end-to-end example. See `docs/mediator.md`, `docs/sagas.md`, `docs/schema-reference.md`, and `docs/operational-runbook.md` for full reference.

### Patch Changes

- Updated dependencies [b8b08cc]
  - @eventfabric/mediator@0.2.0
  - @eventfabric/postgres@0.2.0

## 0.2.0-beta.0

### Minor Changes

- Initial beta release.

  Six new packages introducing the command pipeline and saga primitive:

  - **`@eventfabric/mediator`** — abstract `Command` envelope, `CommandBus`, idempotency middleware framework, in-memory `IdempotencyStore`.
  - **`@eventfabric/mediator-postgres`** — Postgres-backed `PgIdempotencyStore` with claim-recovery from `failed` rows, `resetStaleInFlight` watchdog, migration `010_command_idempotency`.
  - **`@eventfabric/mediator-opentelemetry`** — `createCommandBusObserver` middleware (tracing span per command + sent/duration metrics labelled by command type and result), plus `createCommandIdempotencyGauges` (observable gauges for `in_flight` count and oldest-`in_flight` age — the watchdog alert).
  - **`@eventfabric/sagas`** — `Saga<S, E>` interface (pure reducer over events + timers), `applySagaTransition` runner, `sagaAsAsyncProjection` adapter, `SagaCommandDispatcher`, `SagaTimerScheduler`, in-memory stores, vendor-neutral observer hooks.
  - **`@eventfabric/sagas-postgres`** — `PgSagaStateStore` (optimistic CAS on `state_version`), `PgSagaCommandQueue` (FOR UPDATE SKIP LOCKED outbox), `PgSagaTimerStore`, stuck-claimed watchdogs on all three, migrations `011-013`.
  - **`@eventfabric/sagas-opentelemetry`** — OTel adapter for saga tracing + counters + duration histograms, plus observable gauges `pending_commands_lag_seconds` and `scheduled_messages_overdue_count` (the alert).

  See `examples/banking-api-saga/` for a runnable end-to-end example.

### Patch Changes

- Updated dependencies
  - @eventfabric/mediator@0.2.0-beta.0
  - @eventfabric/postgres@0.2.0-beta.0

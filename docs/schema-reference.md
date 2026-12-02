# Schema Reference

All EventFabric tables live in the `eventfabric` PostgreSQL schema. This
document provides a complete column-level reference for every table, index, and
constraint shipped by the framework — including the **extension** migrations
that the `@eventfabric/mediator-postgres` and `@eventfabric/sagas-postgres`
packages contribute on top of the core tables.

## Schema creation

```sql
CREATE SCHEMA IF NOT EXISTS eventfabric;
```

Run this before any migration. Migration `001_init.sql` includes this statement.

## Migration file listing

### Core (shipped by `@eventfabric/postgres`)

| File                            | Creates / Modifies                                             |
| ------------------------------- | -------------------------------------------------------------- |
| `001_init.sql`                  | `eventfabric` schema, `eventfabric.events` table, 2 indexes   |
| `002_projection_checkpoints.sql`| `eventfabric.projection_checkpoints` table                     |
| `003_outbox_and_dlq.sql`        | `eventfabric.outbox` table (3 indexes), `eventfabric.outbox_dead_letters` table (1 index) |
| `004_snapshots.sql`             | `eventfabric.snapshots` table, 1 index                         |
| `005_stream_versions.sql`       | `eventfabric.stream_versions` table (concurrency gatekeeper), backfills from existing events |
| `006_performance.sql`           | Partial index on outbox, aggressive autovacuum on outbox, covering index on events |
| `007_partitioning.sql`          | Drops UNIQUE constraints on events table (required for partitioning) |
| `008_tenant_id.sql`             | Adds `tenant_id` column + composite indexes to event-store + outbox + snapshot tables for multi-tenancy |
| `009_per_tenant_projection_checkpoints.sql` | Replaces `projection_checkpoints.last_global_position` with per-tenant checkpoint rows |
| `015_event_hash_chain.sql`      | Tamper-evidence (opt-in per aggregate): adds `events.event_hash`, `stream_versions.head_hash`, and the `event_chain_anchors` + `event_chain_anchor_members` tables. Dormant unless a `hashChain.secret` is configured. See [Tamper Evidence](./tamper-evidence.md). |
| `016_projection_dead_letters.sql` | `eventfabric.projection_dead_letters` table: events the `ProjectionDaemon` gave up on after `maxAttempts` |
| `019_outbox_dead_letter_reason.sql` | Adds `reason` to `eventfabric.outbox_dead_letters` |
| `021_stream_index_without_payload.sql` | Drops `events_stream_covering_idx`, which copied `payload` into the index and so refused events whose stored payload passed the 2704-byte btree entry limit. The UNIQUE constraint serves stream reads; on a partitioned table (no UNIQUE constraint) a plain `events_stream_idx` is created |

### Mediator extension (shipped by `@eventfabric/mediator-postgres`)

| File                            | Creates / Modifies                                             |
| ------------------------------- | -------------------------------------------------------------- |
| `010_command_idempotency.sql`   | `eventfabric.command_idempotency` table (dedup slot per `(tenant_id, idempotency_key)`) + cleanup index |
| `018_command_request_hash.sql`  | Adds `request_hash` to `eventfabric.command_idempotency` |
| `020_command_principal.sql`     | Adds `principal_id` to `eventfabric.command_idempotency` |

### Sagas extension (shipped by `@eventfabric/sagas-postgres`)

| File                            | Creates / Modifies                                             |
| ------------------------------- | -------------------------------------------------------------- |
| `011_saga_instances.sql`        | `eventfabric.saga_instances` table (per-instance state + optimistic CAS) + partial active-instance index |
| `012_saga_pending_commands.sql` | `eventfabric.saga_pending_commands` outbox table + claim + watchdog indexes |
| `013_saga_scheduled_messages.sql`| `eventfabric.saga_scheduled_messages` timer table + due + watchdog indexes |

All migrations are idempotent. Apply them via `migrate(pool, { extensions })`:

```typescript
import { migrate } from "@eventfabric/postgres";
import { commandsMigrations } from "@eventfabric/mediator-postgres";
import { sagasMigrations } from "@eventfabric/sagas-postgres";

// Core tables only:
await migrate(pool);

// Core + mediator + sagas:
await migrate(pool, { extensions: [commandsMigrations, sagasMigrations] });
```

Each `MigrationSet` carries the source package label, the absolute directory
of `.sql` files, and the migration names. The migrator applies them after
core, before partitioning, records each name in `eventfabric.schema_migrations`,
and skips already-applied entries on re-run.

For the lowest-level manual install (no Node), apply files in numeric order:

```bash
psql "$DATABASE_URL" -f packages/postgres/migrations/001_init.sql
# ... 002 through 009 from packages/postgres/migrations/ ...
psql "$DATABASE_URL" -f packages/mediator-postgres/migrations/010_command_idempotency.sql
psql "$DATABASE_URL" -f packages/mediator-postgres/migrations/018_command_request_hash.sql
psql "$DATABASE_URL" -f packages/mediator-postgres/migrations/020_command_principal.sql
psql "$DATABASE_URL" -f packages/sagas-postgres/migrations/011_saga_instances.sql
psql "$DATABASE_URL" -f packages/sagas-postgres/migrations/012_saga_pending_commands.sql
psql "$DATABASE_URL" -f packages/sagas-postgres/migrations/013_saga_scheduled_messages.sql
```

---

## Table: eventfabric.events

The append-only event log. Every domain event ever recorded lives here.

### Columns

| Column              | Type          | Nullable | Default   | Description                                                       |
| ------------------- | ------------- | -------- | --------- | ----------------------------------------------------------------- |
| `global_position`   | `BIGSERIAL`   | NOT NULL | auto-inc  | **PRIMARY KEY.** Monotonically increasing position across all streams. Used for ordered global reads by catch-up and async projections. |
| `event_id`          | `UUID`        | NOT NULL | --        | Unique identifier for the event, generated by the application (`randomUUID()`). |
| `aggregate_name`    | `TEXT`        | NOT NULL | --        | The static `aggregateName` of the aggregate class (e.g. `"Account"`). Identifies the stream type. |
| `aggregate_id`      | `TEXT`        | NOT NULL | --        | The identity of the aggregate instance (e.g. `"acc-1"`). Together with `aggregate_name`, identifies the stream. |
| `aggregate_version` | `INT`         | NOT NULL | --        | Sequential version within the stream, starting at `1`. Used for optimistic concurrency. |
| `type`              | `TEXT`        | NOT NULL | --        | The event type discriminator (e.g. `"AccountDeposited"`). Matches `payload.type`. |
| `version`           | `INT`         | NOT NULL | --        | The event schema version (e.g. `1`). Matches `payload.version`. Stored as a top-level column for efficient filtering. |
| `payload`           | `JSONB`       | NOT NULL | --        | The full event object serialized as JSON. Contains `type`, `version`, and all domain-specific fields. |
| `occurred_at`       | `TIMESTAMPTZ` | NOT NULL | `now()`   | Timestamp of when the event was appended. Set by the database, except for hash-chained events, where the store sets it from the application clock so the hash can cover it. |
| `dismissed_at`      | `TIMESTAMPTZ` | NULL     | `NULL`    | If non-null, the event has been soft-deleted. Set by `PgEventStore.dismiss()`. |
| `dismissed_reason`  | `TEXT`        | NULL     | `NULL`    | Optional human-readable reason for dismissal (e.g. `"GDPR erasure"`). |
| `dismissed_by`      | `TEXT`        | NULL     | `NULL`    | Optional identifier of the actor who dismissed the event. |
| `correlation_id`    | `TEXT`        | NULL     | `NULL`    | Optional tracing correlation ID. Passed via `meta.correlationId` at append time. |
| `causation_id`      | `TEXT`        | NULL     | `NULL`    | Optional tracing causation ID. Passed via `meta.causationId` at append time. |
| `event_hash`        | `BYTEA`       | NULL     | `NULL`    | Tamper-evidence chain hash (015). `HMAC(secret, prevHash ‖ canonical(event))` for events of chaining-enabled aggregates; `NULL` otherwise. See [Tamper Evidence](./tamper-evidence.md). |

### Constraints

| Constraint                                              | Type       | Description                                                     |
| ------------------------------------------------------- | ---------- | --------------------------------------------------------------- |
| `events_pkey` (implicit)                                | PRIMARY KEY | `(global_position)`. Guarantees global ordering.               |

The following UNIQUE constraints are created by `001_init.sql` but **dropped by `007_partitioning.sql`** when preparing for table partitioning. They are not the concurrency mechanism — the `stream_versions` table handles that (see below).

| Constraint (dropped by 007)                             | Type       | Description                                                     |
| ------------------------------------------------------- | ---------- | --------------------------------------------------------------- |
| `events_event_id_key`                                   | UNIQUE     | `(event_id)`. Defense-in-depth; UUIDs are globally unique.     |
| `events_aggregate_name_aggregate_id_aggregate_version_key` | UNIQUE | `(aggregate_name, aggregate_id, aggregate_version)`. Superseded by `stream_versions` since migration 005. |

### Indexes

| Index name                      | Columns                                                    | Purpose                                                          |
| ------------------------------- | ---------------------------------------------------------- | ---------------------------------------------------------------- |
| `events_tenant_aggregate_version_key` (008) | `(tenant_id, aggregate_name, aggregate_id, aggregate_version)`, UNIQUE | Serves `loadStream` on a plain table (an index scan, then the rows from the table). |
| `events_stream_idx` (021, partitioned tables only) | `(tenant_id, aggregate_name, aggregate_id, aggregate_version)` | Serves `loadStream` once partitioning has dropped the UNIQUE constraint. |
| ~~`events_stream_covering_idx`~~ (006/008, dropped by 021) | key columns INCLUDE `payload` and the other event columns | Was an index-only scan for `loadStream`, but a btree entry is limited to 2704 bytes, so any event whose stored payload passed that was refused (`index row size … exceeds btree version 4 maximum 2704`). |
| `events_global_idx`             | `(global_position)`                                        | Fast global position reads (`loadGlobal`). Covers the query `WHERE global_position > $1 ORDER BY global_position ASC LIMIT $2`. |

---

## Table: eventfabric.stream_versions

The concurrency gatekeeper. One row per aggregate stream, tracking the current
version. Every `append()` call performs an atomic `UPDATE ... WHERE current_version = expected`
on this table before inserting events. Created by `005_stream_versions.sql`.

### Columns

| Column              | Type          | Nullable | Default  | Description                                                       |
| ------------------- | ------------- | -------- | -------- | ----------------------------------------------------------------- |
| `aggregate_name`    | `TEXT`        | NOT NULL | --       | The static `aggregateName` of the aggregate class. Part of the composite primary key. |
| `aggregate_id`      | `TEXT`        | NOT NULL | --       | The identity of the aggregate instance. Part of the composite primary key. |
| `current_version`   | `INT`         | NOT NULL | `0`      | The latest committed `aggregate_version` for this stream. Updated atomically on every append. |
| `created_at`        | `TIMESTAMPTZ` | NOT NULL | `now()`  | Timestamp when the stream was first created.                     |
| `updated_at`        | `TIMESTAMPTZ` | NOT NULL | `now()`  | Timestamp of the last append to this stream.                     |
| `head_hash`         | `BYTEA`       | NULL     | `NULL`   | Tamper-evidence chain head (015): the `event_hash` of this stream's latest chained event, cached so the write path needn't read the events table to extend the chain. `NULL` for unchained streams. |

### Constraints

| Constraint                 | Type        | Description                                                     |
| -------------------------- | ----------- | --------------------------------------------------------------- |
| `stream_versions_pkey`     | PRIMARY KEY | `(aggregate_name, aggregate_id)`. One row per stream. PK violation on INSERT catches duplicate stream creation. |

### Design notes

This table is intentionally **small and unpartitioned** — it holds one row per
aggregate stream, not one row per event. It serves as the single atomic
concurrency gate, replacing the previous `SELECT MAX(version)` + UNIQUE
constraint approach. See [Concurrency](./concurrency.md) for the full
explanation.

This pattern is used by Marten DB (`mt_streams`), SQLStreamStore (`Streams`),
and EventStoreDB (internal stream metadata). Keeping it separate from the events
table enables [Partitioning](./partitioning.md) of the events table.

---

## Table: eventfabric.event_chain_anchors

Per-tenant tamper-evidence anchor chain (opt-in feature, migration 015). Each
row is one async "seal" of the tenant's chained stream heads, chained by an
HMAC so the sealed records are themselves tamper-evident. Written by
`PgChainAnchorSealer.seal()`; verified by `verifyAnchors()`. See
[Tamper Evidence](./tamper-evidence.md).

### Columns

| Column              | Type          | Nullable | Default  | Description                                                       |
| ------------------- | ------------- | -------- | -------- | ----------------------------------------------------------------- |
| `tenant_id`         | `TEXT`        | NOT NULL | --       | Tenant this anchor belongs to. Part of the composite primary key. |
| `anchor_seq`        | `BIGINT`      | NOT NULL | --       | Monotonic per-tenant anchor sequence (1, 2, 3…). Part of the composite primary key. |
| `prev_anchor_hash`  | `BYTEA`       | NOT NULL | --       | The previous anchor's `anchor_hash` (or the tenant anchor genesis for seq 1). |
| `anchor_hash`       | `BYTEA`       | NOT NULL | --       | `HMAC(secret, prev_anchor_hash ‖ canonical(sealed members))`.    |
| `member_count`      | `INT`         | NOT NULL | --       | Number of stream heads sealed in this anchor's delta.            |
| `created_at`        | `TIMESTAMPTZ` | NOT NULL | `now()`  | When the anchor was sealed.                                      |

### Constraints

| Constraint                  | Type        | Description                                                     |
| --------------------------- | ----------- | --------------------------------------------------------------- |
| `event_chain_anchors_pkey`  | PRIMARY KEY | `(tenant_id, anchor_seq)`. Backstops concurrent sealers and serves "latest anchor for tenant" via a backward index scan. |

---

## Table: eventfabric.event_chain_anchor_members

One row per stream sealed by an anchor (the anchor's delta — streams whose head
advanced since the previous anchor). The latest row per `(tenant_id,
aggregate_name, aggregate_id)` is that stream's last sealed `(version, head)`,
which `verifyAnchors()` checks is still present and unchanged in the live log.
Migration 015.

### Columns

| Column              | Type     | Nullable | Default | Description                                                       |
| ------------------- | -------- | -------- | ------- | ----------------------------------------------------------------- |
| `tenant_id`         | `TEXT`   | NOT NULL | --      | Tenant. Part of the composite primary key.                        |
| `anchor_seq`        | `BIGINT` | NOT NULL | --      | The anchor this member belongs to. Part of the composite primary key. |
| `aggregate_name`    | `TEXT`   | NOT NULL | --      | Stream's aggregate name. Part of the composite primary key.       |
| `aggregate_id`      | `TEXT`   | NOT NULL | --      | Stream's aggregate id. Part of the composite primary key.         |
| `sealed_version`    | `INT`    | NOT NULL | --      | The stream's `current_version` at seal time.                      |
| `sealed_head_hash`  | `BYTEA`  | NOT NULL | --      | The stream's `head_hash` at seal time (= the `event_hash` at `sealed_version`). |

### Constraints

| Constraint                          | Type        | Description                                                     |
| ----------------------------------- | ----------- | --------------------------------------------------------------- |
| `event_chain_anchor_members_pkey`   | PRIMARY KEY | `(tenant_id, anchor_seq, aggregate_name, aggregate_id)`.        |

### Indexes

| Index name                                  | Columns                                                  | Purpose                                  |
| ------------------------------------------- | -------------------------------------------------------- | ---------------------------------------- |
| `event_chain_anchor_members_stream_idx`     | `(tenant_id, aggregate_name, aggregate_id, anchor_seq DESC)` | "Latest sealed state for a stream" lookup during verification and delta computation. |

---

## Table: eventfabric.projection_checkpoints

Tracks the last processed `global_position` per catch-up projection and
tenant (catch-up projector and `ProjectionDaemon`). One row per
(projection, tenant). The outbox `AsyncProjectionRunner` does not use it.

### Columns

| Column                  | Type          | Nullable | Default  | Description                                                     |
| ----------------------- | ------------- | -------- | -------- | --------------------------------------------------------------- |
| `projection_name`       | `TEXT`        | NOT NULL | --       | Unique name of the projection (e.g. `"deposit-audit"`). Part of the primary key. |
| `tenant_id`             | `TEXT`        | NOT NULL | `'default'` | Tenant whose events this checkpoint tracks. Part of the primary key. |
| `last_global_position`  | `BIGINT`     | NOT NULL | `0`      | The `global_position` of the last event successfully processed by this projection. The projection reads events with `global_position > last_global_position`. |
| `updated_at`            | `TIMESTAMPTZ` | NOT NULL | `now()`  | Timestamp of the last checkpoint update. Useful for monitoring staleness. |

### Constraints

| Constraint                        | Type        | Description                    |
| --------------------------------- | ----------- | ------------------------------ |
| `projection_checkpoints_pkey`     | PRIMARY KEY | `(projection_name, tenant_id)`. The projector locks the row (`FOR UPDATE SKIP LOCKED`) for each batch. |

---

## Table: eventfabric.projection_dead_letters

Events a `ProjectionDaemon` projection failed to handle `maxAttempts` times.
The daemon records the event here and moves the projection's checkpoint
past it. `ProjectionDaemon.replayDeadLetter(id)` runs it again.

### Columns

| Column             | Type          | Nullable | Default     | Description |
| ------------------ | ------------- | -------- | ----------- | ----------- |
| `id`               | `BIGSERIAL`   | NOT NULL | --          | **PRIMARY KEY.** |
| `projection_name`  | `TEXT`        | NOT NULL | --          | Projection that failed. |
| `tenant_id`        | `TEXT`        | NOT NULL | `'default'` | Tenant of the event. |
| `global_position`  | `BIGINT`      | NOT NULL | --          | Position of the event in `eventfabric.events`. |
| `event_id`         | `UUID`        | NOT NULL | --          | The event's id. |
| `event_type`       | `TEXT`        | NOT NULL | --          | The event's type. |
| `attempts`         | `INT`         | NOT NULL | --          | Handler attempts made. |
| `last_error`       | `TEXT`        | NULL     | --          | Last error (stack trace). |
| `dead_lettered_at` | `TIMESTAMPTZ` | NOT NULL | `now()`     | When it was dead-lettered. |

### Indexes

| Name | Type | Columns / notes |
| ---- | ---- | --------------- |
| `projection_dead_letters_event_key` | UNIQUE | `(projection_name, tenant_id, global_position)`. Re-dead-lettering updates the row. |
| `projection_dead_letters_age_idx` | B-tree | `(dead_lettered_at)` |

---

## Table: eventfabric.outbox

The transactional outbox. When events are appended with `enqueueOutbox: true`,
a row per event is inserted here inside the same transaction. Async projection
runners claim rows, process them, and delete them on success.

### Columns

| Column              | Type          | Nullable | Default  | Description                                                       |
| ------------------- | ------------- | -------- | -------- | ----------------------------------------------------------------- |
| `id`                | `BIGSERIAL`   | NOT NULL | auto-inc | **PRIMARY KEY.** Internal row identity.                           |
| `global_position`   | `BIGINT`      | NOT NULL | --       | **UNIQUE.** References the `global_position` of the event in `eventfabric.events`. Used to load the full event payload when processing. |
| `topic`             | `TEXT`        | NULL     | `NULL`   | Optional topic string for message routing. Async runners can filter by topic when claiming batches. |
| `created_at`        | `TIMESTAMPTZ` | NOT NULL | `now()`  | Timestamp when the outbox row was created (same as the event append). |
| `locked_at`         | `TIMESTAMPTZ` | NULL     | `NULL`   | Set when a worker claims this row. Rows with `locked_at IS NOT NULL` are being processed and are not available for claiming. |
| `locked_by`         | `TEXT`        | NULL     | `NULL`   | Identifier of the worker that claimed this row (the `workerId` from `AsyncRunnerOptions`). |
| `attempts`          | `INT`         | NOT NULL | `0`      | Number of processing attempts. Incremented on each `releaseWithError`. Used to determine when to dead-letter the message. |
| `last_error`        | `TEXT`        | NULL     | `NULL`   | The error message from the most recent failed processing attempt. |
| `dead_lettered_at`  | `TIMESTAMPTZ` | NULL     | `NULL`   | Set when the message is moved to the dead letter queue. Rows with `dead_lettered_at IS NOT NULL` are no longer active. |
| `dead_letter_reason`| `TEXT`        | NULL     | `NULL`   | Reason the message was dead-lettered (e.g. `"Exceeded maxAttempts=5"`). |

### Constraints

| Constraint                     | Type        | Description                         |
| ------------------------------ | ----------- | ----------------------------------- |
| `outbox_pkey` (implicit)       | PRIMARY KEY | `(id)`.                             |
| `outbox_global_position_key`   | UNIQUE      | `(global_position)`. One outbox row per event. |

### Indexes

| Index name                | Columns                                       | Purpose                                                    |
| ------------------------- | --------------------------------------------- | ---------------------------------------------------------- |
| `outbox_claimable_idx` (006) | `(id ASC) WHERE dead_lettered_at IS NULL AND locked_at IS NULL` | **Partial index** for `claimBatch`. Only indexes the "claimable" subset of rows — typically a tiny fraction of the table. Replaces the original `outbox_ready_idx`. |
| `outbox_topic_idx`        | `(topic)`                                      | Filtering by topic when claiming with a topic constraint.  |
| `outbox_global_idx`       | `(global_position)`                            | Looking up the event for a given outbox row.               |

### Performance tuning (006)

The outbox table has aggressive autovacuum settings applied by `006_performance.sql`:

| Setting | Value | Default | Why |
|---------|-------|---------|-----|
| `autovacuum_vacuum_scale_factor` | `0.01` | `0.2` | Trigger vacuum after 1% dead tuples (vs 20%). The outbox has heavy UPDATE/DELETE churn from claim/ack. |
| `autovacuum_analyze_scale_factor` | `0.005` | `0.1` | Re-analyze after 0.5% changes. Keeps the planner's statistics fresh. |
| `autovacuum_vacuum_cost_delay` | `0` | `2ms` | No throttling. The outbox is transient and must stay compact for `FOR UPDATE SKIP LOCKED` performance. |

---

## Table: eventfabric.outbox_dead_letters

Messages that exceeded `maxAttempts` or could not be resolved are moved here
from `eventfabric.outbox`. This table is append-only and serves as an audit
trail for failed processing.

### Columns

| Column              | Type          | Nullable | Default  | Description                                                     |
| ------------------- | ------------- | -------- | -------- | --------------------------------------------------------------- |
| `id`                | `BIGSERIAL`   | NOT NULL | auto-inc | **PRIMARY KEY.** Internal row identity.                         |
| `outbox_id`         | `BIGINT`      | NOT NULL | --       | The `id` of the original row in `eventfabric.outbox`.           |
| `global_position`   | `BIGINT`      | NOT NULL | --       | The `global_position` of the event. Used to look up the original event for reprocessing or investigation. |
| `topic`             | `TEXT`        | NULL     | `NULL`   | The topic of the original outbox row.                           |
| `attempts`          | `INT`         | NOT NULL | --       | Number of processing attempts before dead-lettering.            |
| `last_error`        | `TEXT`        | NULL     | `NULL`   | The error message from the final failed attempt.                |
| `reason`            | `TEXT`        | NULL     | `NULL`   | Why the runner dead-lettered it (e.g. max attempts, event not found). Added by migration 019; NULL for older rows. |
| `dead_lettered_at`  | `TIMESTAMPTZ` | NOT NULL | `now()`  | Timestamp when the message was dead-lettered.                   |

### Constraints

| Constraint                           | Type        | Description           |
| ------------------------------------ | ----------- | --------------------- |
| `outbox_dead_letters_pkey` (implicit)| PRIMARY KEY | `(id)`.               |

### Indexes

| Index name              | Columns              | Purpose                                              |
| ----------------------- | -------------------- | ---------------------------------------------------- |
| `outbox_dlq_global_idx` | `(global_position)`  | Looking up dead-lettered messages by event position.  |

---

## Table: eventfabric.snapshots

Caches aggregate state at a specific stream version to accelerate aggregate
loading. One row per `(aggregate_name, aggregate_id)` pair; newer snapshots
overwrite older ones via the version-gated upsert in `PgSnapshotStore.save()`.

### Columns

| Column                    | Type          | Nullable | Default  | Description                                                     |
| ------------------------- | ------------- | -------- | -------- | --------------------------------------------------------------- |
| `aggregate_name`          | `TEXT`        | NOT NULL | --       | The static `aggregateName` of the aggregate class. Part of the composite primary key. |
| `aggregate_id`            | `TEXT`        | NOT NULL | --       | The identity of the aggregate instance. Part of the composite primary key. |
| `aggregate_version`       | `INT`         | NOT NULL | --       | The stream version at which this snapshot was taken. Only events with `aggregate_version > this` need to be replayed. |
| `created_at`              | `TIMESTAMPTZ` | NOT NULL | `now()`  | Timestamp when the snapshot was saved.                          |
| `snapshot_schema_version` | `INT`         | NOT NULL | --       | Schema version of the serialized state. Used by `PgSnapshotStore` to decide whether to upcast the `state` column on load. |
| `state`                   | `JSONB`       | NOT NULL | --       | The serialized aggregate state at the time of the snapshot.     |

### Constraints

| Constraint                 | Type        | Description                                     |
| -------------------------- | ----------- | ----------------------------------------------- |
| `snapshots_pkey` (implicit)| PRIMARY KEY | `(aggregate_name, aggregate_id)`. One snapshot per aggregate instance. |

### Indexes

| Index name              | Columns                                               | Purpose                                              |
| ----------------------- | ----------------------------------------------------- | ---------------------------------------------------- |
| `snapshots_version_idx` | `(aggregate_name, aggregate_id, aggregate_version)`   | Fast version lookups and the version-gated upsert in `PgSnapshotStore.save()`. |

---

---

## Table: eventfabric.command_idempotency

The mediator's dedup slot. One row per `(tenant_id, idempotency_key)`. The
`CommandBus` inserts a row in `in_flight` state inside the same transaction
as the command handler's effects; on success the row is updated to
`completed` with the handler's stored result, on failure the row vanishes
with the transaction rollback. Created by
`packages/mediator-postgres/migrations/010_command_idempotency.sql`.

### Columns

| Column              | Type          | Nullable | Default     | Description                                                       |
| ------------------- | ------------- | -------- | ----------- | ----------------------------------------------------------------- |
| `tenant_id`         | `TEXT`        | NOT NULL | `'default'` | Tenant scope. Same `idempotency_key` in different tenants never collides. |
| `idempotency_key`   | `TEXT`        | NOT NULL | --          | Caller-supplied key from `cmd.metadata.idempotencyKey`. Composite PK with `tenant_id`. |
| `command_type`      | `TEXT`        | NOT NULL | --          | `cmd.type` — kept for triage / observability, not for routing.    |
| `command_id`        | `TEXT`        | NOT NULL | --          | `cmd.metadata.commandId` of whichever attempt currently owns the slot. |
| `status`            | `TEXT`        | NOT NULL | --          | `'in_flight'`, `'completed'`, or `'failed'`. Enforced by CHECK.   |
| `result`            | `JSONB`       | NULL     | `NULL`      | Stored handler return value, set when `status` transitions to `'completed'`. Returned verbatim on subsequent claim-with-same-key. |
| `error_message`     | `TEXT`        | NULL     | `NULL`      | Reason text written by the watchdog when flipping `'in_flight'` → `'failed'`. Surfaced for ops triage. |
| `created_at`        | `TIMESTAMPTZ` | NOT NULL | `now()`     | When the slot was claimed. Used by both `cleanup` (retention) and `resetStaleInFlight` (watchdog window). |
| `completed_at`      | `TIMESTAMPTZ` | NULL     | `NULL`      | Set by `complete` and by the watchdog when flipping to `'failed'`. |
| `request_hash`      | `TEXT`        | NULL     | `NULL`      | SHA-256 (hex) of the payload the key was first used with. A later command with the same key and a different hash is rejected with `IdempotencyKeyConflictError`. NULL on rows written before migration 018 (check skipped). |
| `principal_id`      | `TEXT`        | NULL     | `NULL`      | The `metadata.principalId` that first used the key (020). A later command with the same key from a different principal is rejected with `IdempotencyKeyConflictError`. `NULL` (older rows, commands without a principal) skips the check. |

### Constraints

| Constraint                          | Type        | Description                                                     |
| ----------------------------------- | ----------- | --------------------------------------------------------------- |
| `command_idempotency_pkey`          | PRIMARY KEY | `(tenant_id, idempotency_key)`. Drives the atomic claim semantics — INSERT ON CONFLICT DO UPDATE WHERE status='failed'. |
| `command_idempotency_status_check`  | CHECK       | `status IN ('in_flight','completed','failed')`.                |

### Indexes

| Index name                                 | Columns         | Purpose                                                              |
| ------------------------------------------ | --------------- | -------------------------------------------------------------------- |
| `command_idempotency_created_at_idx`       | `(created_at)`  | Sweeps the cleanup job (`DELETE WHERE created_at < $threshold`) and the in-flight watchdog (`UPDATE WHERE status='in_flight' AND created_at < $threshold`). |

### Design notes

- The bus's claim is `INSERT ... ON CONFLICT (tenant_id, idempotency_key) DO UPDATE SET status='in_flight' ... WHERE command_idempotency.status='failed' RETURNING ...`. One round-trip handles fresh claims and atomic recovery from watchdog-failed slots.
- The slot lifetime is bound to the bus's transaction — when the handler throws, the rollback removes the `in_flight` row implicitly, so the next retry claims afresh without operator intervention.
- See the [Mediator docs](./mediator.md#idempotency-in-detail) for the full claim-result decision table and the [Operational Runbook](./operational-runbook.md) for cleanup + watchdog cadences.

---

## Table: eventfabric.saga_instances

Per-instance saga state. Each row is one running (or terminated) saga: its
JSONB state, an optimistic-locking `state_version`, lifecycle status, and the
highest `global_position` it has applied. State updates use a CAS on
`state_version` to serialize concurrent advances of the same instance. Created
by `packages/sagas-postgres/migrations/011_saga_instances.sql`.

### Columns

| Column              | Type          | Nullable | Default     | Description                                                       |
| ------------------- | ------------- | -------- | ----------- | ----------------------------------------------------------------- |
| `tenant_id`         | `TEXT`        | NOT NULL | `'default'` | Tenant scope. Same `(saga_name, instance_id)` in different tenants → independent instances. |
| `saga_name`         | `TEXT`        | NOT NULL | --          | The saga's static `name` (e.g. `"FundsTransfer"`). Part of the composite PK. |
| `instance_id`       | `TEXT`        | NOT NULL | --          | Per-saga instance identifier — usually the correlation id returned by `correlate(event)`. |
| `state`             | `JSONB`       | NOT NULL | --          | The saga's current `state` snapshot. Overwritten on every transition. |
| `state_version`     | `INTEGER`     | NOT NULL | --          | Optimistic-concurrency token. Every `update` CAS asserts `WHERE state_version = $expected` and bumps by 1. |
| `status`            | `TEXT`        | NOT NULL | --          | `'active'`, `'completed'` (reaction returned `end:true`), or `'failed'` (operator-flipped after dead-letter). |
| `schema_version`    | `INTEGER`     | NOT NULL | `1`         | Saga state schema version. The runner upcasts on load when this is below the saga's current `version` (via the saga's `upcaster`), and persists the upgraded value on the next CAS update. See [Sagas › Schema evolution](./sagas.md#schema-evolution). |
| `last_event_pos`    | `BIGINT`      | NULL     | `NULL`      | Highest `globalPosition` the runner has applied to this instance. Events with `globalPosition <= last_event_pos` are skipped (idempotent replay). |
| `created_at`        | `TIMESTAMPTZ` | NOT NULL | `now()`     | When the instance was first inserted by the runner. Drives the `instance_age_seconds` metric at completion. |
| `updated_at`        | `TIMESTAMPTZ` | NOT NULL | `now()`     | When the last transition committed. |

### Constraints

| Constraint                          | Type        | Description                                                     |
| ----------------------------------- | ----------- | --------------------------------------------------------------- |
| `saga_instances_pkey`               | PRIMARY KEY | `(tenant_id, saga_name, instance_id)`. PK violation on INSERT catches parallel workers trying to seed the same instance. |
| `saga_instances_status_check`       | CHECK       | `status IN ('active','completed','failed')`.                  |

### Indexes

| Index name                          | Columns                       | Purpose                                                          |
| ----------------------------------- | ----------------------------- | ---------------------------------------------------------------- |
| `saga_instances_active_idx` (partial) | `(saga_name, tenant_id)` WHERE `status = 'active'` | Powers the ops query "show me all running instances of `FundsTransfer` for tenant `acme`" — used by `PgSagaStateStore.listActive()` and dashboards. The partial predicate keeps the index small as completed instances accumulate. |

### Design notes

- Snapshot-only state model. Each row holds the **current** saga state, not a history of transitions. Re-deriving state from events on every tick would dominate runtime cost. Marten and NServiceBus both use the snapshot model for the same reason.
- Two parallel runners trying to advance the same instance race on `UPDATE ... WHERE state_version = $expected`; the loser receives `rowCount = 0`, the runner returns `concurrent`, and the runner releases the message back to the outbox for retry.
- `last_event_pos` makes replay idempotent. The async-projection runner can deliver the same event twice (after a crash) without producing double effects.
- `schema_version` is bumped lazily on the next CAS update after the saga's `upcaster` runs. Long-quiescent instances stay at their old version until they receive their next event. See [Sagas › Schema evolution](./sagas.md#schema-evolution).
- Retention: `PgSagaStateStore.cleanupTerminal({ olderThan, statuses? })` deletes terminal rows. See the [Operational Runbook](./operational-runbook.md#retention) for cadence.
- See [Sagas](./sagas.md) for the full programming model and [Operational Runbook](./operational-runbook.md) for the manual-recovery flow on `status='failed'`.

---

## Table: eventfabric.saga_pending_commands

The outbox for commands emitted by sagas. The saga runner inserts rows here
in the **same transaction** that advances saga state — atomic by construction.
The `SagaCommandDispatcher` worker drains pending rows in batches via
`FOR UPDATE SKIP LOCKED`, dispatches each one through the `CommandBus`, and
deletes the row on success. After `maxAttempts`, rows are flipped to
`status='failed'` for ops triage. Created by
`packages/sagas-postgres/migrations/012_saga_pending_commands.sql`.

### Columns

| Column              | Type          | Nullable | Default     | Description                                                       |
| ------------------- | ------------- | -------- | ----------- | ----------------------------------------------------------------- |
| `id`                | `BIGSERIAL`   | NOT NULL | auto-inc    | **PRIMARY KEY.** Used as the dispatch idempotency key suffix: `saga:<name>:<instance>:<id>` — so a re-dispatch after a watchdog release dedups against the bus's completed slot. |
| `tenant_id`         | `TEXT`        | NOT NULL | --          | Tenant scope. The dispatcher stamps this onto `cmd.metadata.tenantId` so the bus auto-narrows. |
| `saga_name`         | `TEXT`        | NOT NULL | --          | Source saga's static `name`. Used to construct the dispatch idempotency key and surface in OTel labels. |
| `instance_id`       | `TEXT`        | NOT NULL | --          | Source instance id. Used in the dispatch idempotency key. |
| `command`           | `JSONB`       | NOT NULL | --          | The full `Command` envelope the saga returned in its reaction. The dispatcher rewrites `metadata.idempotencyKey` (and `metadata.tenantId` if unset) before sending through the bus. |
| `status`            | `TEXT`        | NOT NULL | `'pending'` | `'pending'` (claimable), `'claimed'` (dispatched, awaiting ack), or `'failed'` (max retries exhausted). |
| `attempts`          | `INTEGER`     | NOT NULL | `0`         | Bumped on every `claimBatch`. The dispatcher compares against `maxAttempts` before deciding to fail vs release. |
| `last_error`        | `TEXT`        | NULL     | `NULL`      | Error message from the last failed dispatch. Set by `releaseWithError`, `markFailed`, and the watchdog. |
| `enqueued_at`       | `TIMESTAMPTZ` | NOT NULL | `now()`     | When the saga emitted the command. Drives the `pending_commands_lag_seconds` gauge. |
| `claimed_at`        | `TIMESTAMPTZ` | NULL     | `NULL`      | Set when status flips to `'claimed'`. Used by the watchdog to detect dispatcher crashes. Reset to `NULL` on release. |

### Constraints

| Constraint                          | Type        | Description                                                     |
| ----------------------------------- | ----------- | --------------------------------------------------------------- |
| `saga_pending_commands_pkey`        | PRIMARY KEY | `(id)`. Drives `ack`/`releaseWithError`/`markFailed` lookups.   |
| `saga_pending_commands_status_check` | CHECK      | `status IN ('pending','claimed','failed')`.                    |

### Indexes

| Index name                                  | Columns                | Purpose                                                          |
| ------------------------------------------- | ---------------------- | ---------------------------------------------------------------- |
| `saga_pending_commands_pending_idx` (partial) | `(id)` WHERE `status='pending'` | Hot path for the dispatcher's `SELECT ... FOR UPDATE SKIP LOCKED ORDER BY id ASC LIMIT $batch`. The partial predicate keeps the index tiny — only the pending rows are visible. |
| `saga_pending_commands_claimed_idx` (partial) | `(claimed_at)` WHERE `status='claimed'` | Powers `resetStaleClaimed({ olderThan })` and the ops query "show me dispatchers that crashed mid-send." |

### Design notes

- No audit table for dispatched commands. The **events** produced by the command's handler are the durable record; the row is `DELETE`d on `ack`. Keeping a permanent history would double-write on the hot path.
- `attempts` is bumped at `claimBatch` time (atomically with the status flip to `'claimed'`), so a dispatcher crash mid-send still counts the attempt — the watchdog releases the row with attempts preserved, and the next claim sees the same count.
- Retention: `PgSagaCommandQueue.cleanupFailed({ olderThan })` deletes `failed` rows. Successful dispatches are already ack-deleted. See the [Operational Runbook](./operational-runbook.md#retention).
- See the [Sagas](./sagas.md#sagacommanddispatcher) docs for the dispatch flow and [Operational Runbook](./operational-runbook.md) for the watchdog cadence + triage of `status='failed'` rows.

---

## Table: eventfabric.saga_scheduled_messages

The timer queue. Each row is a future `TimerMessage` a saga scheduled. The
runner inserts rows in the same transaction as the saga's state advance. The
`SagaTimerScheduler` worker polls due rows (`fire_at <= NOW()`), claims them
via `FOR UPDATE SKIP LOCKED`, delivers them to the saga's `reactToTimer`, and
marks them `fired`. Cancelled rows are retained for ops visibility. Created by
`packages/sagas-postgres/migrations/013_saga_scheduled_messages.sql`.

### Columns

| Column              | Type          | Nullable | Default     | Description                                                       |
| ------------------- | ------------- | -------- | ----------- | ----------------------------------------------------------------- |
| `tenant_id`         | `TEXT`        | NOT NULL | `'default'` | Tenant scope. The scheduler narrows its UoW to this value via `forTenant` before the per-item transaction. |
| `saga_name`         | `TEXT`        | NOT NULL | --          | Owning saga's static `name`. Composite-PK partner. |
| `instance_id`       | `TEXT`        | NOT NULL | --          | Owning instance id. Composite-PK partner. |
| `id`                | `TEXT`        | NOT NULL | --          | Author-supplied stable timer id (e.g. `"withdraw-timeout"`). Composite-PK partner. The saga uses the same id to cancel before the timer fires. |
| `fire_at`           | `TIMESTAMPTZ` | NOT NULL | --          | Absolute time at which the timer should fire. The scheduler picks up rows with `fire_at <= NOW()`. |
| `message`           | `JSONB`       | NOT NULL | --          | The `TimerMessage` payload that gets delivered back to the saga as `reactToTimer(state, message, ctx)`. |
| `status`            | `TEXT`        | NOT NULL | `'pending'` | `'pending'`, `'claimed'`, `'fired'`, or `'cancelled'`. |
| `scheduled_at`      | `TIMESTAMPTZ` | NOT NULL | `now()`     | When the saga scheduled the timer. Reset on re-schedule (same id → ON CONFLICT updates `scheduled_at`). |
| `claimed_at`        | `TIMESTAMPTZ` | NULL     | `NULL`      | Set when status flips to `'claimed'`. Watchdog uses this to detect scheduler crashes. Reset to `NULL` on release. |

### Constraints

| Constraint                          | Type        | Description                                                     |
| ----------------------------------- | ----------- | --------------------------------------------------------------- |
| `saga_scheduled_messages_pkey`      | PRIMARY KEY | `(tenant_id, saga_name, instance_id, id)`. The composite PK lets the saga's `cancel: ["withdraw-timeout"]` directly hit one row. Re-scheduling the same id uses ON CONFLICT to replace the prior pending row. |
| `saga_scheduled_messages_status_check` | CHECK    | `status IN ('pending','claimed','fired','cancelled')`.        |

### Indexes

| Index name                                | Columns                        | Purpose                                                          |
| ----------------------------------------- | ------------------------------ | ---------------------------------------------------------------- |
| `saga_scheduled_due_idx` (partial)        | `(fire_at)` WHERE `status='pending'` | Hot path for the scheduler's `SELECT ... WHERE status='pending' AND fire_at <= $now FOR UPDATE SKIP LOCKED ORDER BY fire_at ASC`. The partial predicate excludes fired + cancelled rows from the index entirely. |
| `saga_scheduled_claimed_idx` (partial)    | `(claimed_at)` WHERE `status='claimed'` | Powers `resetStaleClaimed({ olderThan })` and the ops alert metric for crashed scheduler workers. |

### Design notes

- Sub-second timers are out of scope. The default poll interval is 1 second; `fire_at <= NOW()` semantics mean the scheduler fires at-or-after the requested time, never before.
- Cancelled rows are kept (`status='cancelled'`) for ops visibility — useful when investigating "the timer never fired" reports.
- `ON CONFLICT (tenant_id, saga_name, instance_id, id) DO UPDATE SET ... status='pending', claimed_at=NULL` is how saga authors update a previously-scheduled timer's `fireAt` or payload — re-`schedule` with the same `id` and the runner replaces the pending row.
- Retention: `PgSagaTimerStore.cleanupTerminal({ olderThan, statuses? })` deletes `fired` + `cancelled` rows (filter to `["fired"]` to keep cancelled timers around longer for "why didn't this fire?" triage). See the [Operational Runbook](./operational-runbook.md#retention).
- See [Sagas](./sagas.md#sagatimerscheduler) for the delivery flow and [Operational Runbook](./operational-runbook.md) for the `scheduled_messages_overdue_count` alert (the metric that says "your scheduler is down or starved").

---

## Entity-relationship summary

```
eventfabric.events
  global_position  ──────────────┐
  event_id                       │
  aggregate_name ──┐             │
  aggregate_id   ──┤             │
  aggregate_version│             │
  payload          │             │
  ...              │             │
                   │             │
eventfabric.snapshots            │
  aggregate_name ──┘             │
  aggregate_id                   │
  aggregate_version              │
  state                          │
                                 │
eventfabric.outbox               │
  id                             │
  global_position  ──────────────┤  (references events.global_position by value)
  topic                          │
  ...                            │
                                 │
eventfabric.outbox_dead_letters  │
  id                             │
  outbox_id                      │
  global_position  ──────────────┘  (references events.global_position by value)
  ...

eventfabric.projection_checkpoints
  projection_name
  last_global_position               (stores a global_position value)

──────────────  mediator extension  ──────────────

eventfabric.command_idempotency
  tenant_id        ┐
  idempotency_key  ┘                 (composite PK)
  command_type
  command_id                         (cmd.metadata.commandId, informational)
  status                             ('in_flight' | 'completed' | 'failed')
  result                             (JSONB, returned on completed retries)
  created_at                         (drives cleanup + watchdog windows)

────────────────  sagas extension  ────────────────

eventfabric.saga_instances
  tenant_id     ┐
  saga_name    ─┤
  instance_id  ─┘                    (composite PK)
  state                              (JSONB snapshot)
  state_version                      (CAS token)
  status                             ('active' | 'completed' | 'failed')
  last_event_pos ────────────────┐
                                 │   (stores a global_position value
                                 │    for idempotent event replay)
eventfabric.saga_pending_commands│
  id                             │
  tenant_id  ─────┐              │   (the bus auto-narrows from this when
  saga_name  ─────┤              │    the dispatcher rewrites the cmd)
  instance_id ────┘              │
  command                        │   (JSONB Command envelope)
  status                         │   ('pending' | 'claimed' | 'failed')
  attempts                       │
  enqueued_at + claimed_at       │   (drive queue lag + watchdog metrics)
                                 │
eventfabric.saga_scheduled_messages
  tenant_id    ┐                 │
  saga_name   ─┤                 │
  instance_id ─┤                 │   (composite PK matches owning instance)
  id          ─┘                 │
  fire_at                        │   (drives overdue-timer alert)
  message                        │   (JSONB TimerMessage)
  status                         │   ('pending' | 'claimed' | 'fired' | 'cancelled')
                                 │
                                 │   (events emitted by command handlers
                                 │    feed back into the saga via the
                                 │    projection daemon → sagaAsProjection)
                                 ▼
                      eventfabric.events  ←  the source of truth
```

Notes:
- The foreign key relationships between `outbox.global_position` and `events.global_position` are enforced **by application logic**, not by SQL `REFERENCES` constraints. This is intentional — it avoids lock contention on the events table during outbox operations.
- The mediator and saga tables likewise have no SQL foreign keys to `events` (or to each other). The dispatcher → bus → handler → events flow is enforced by transactions, not constraints.
- The saga's `last_event_pos` makes redelivery idempotent: events with `globalPosition <= last_event_pos` are skipped. This relies on in-order delivery, which the projection daemon (`sagaAsProjection`) guarantees and the outbox runner does not: on the outbox path a late-committing event can be skipped wrongly. Dead-letter replays bypass the check, and `last_event_pos` never moves backwards.

## Related documentation

- [Getting Started](./getting-started.md) — Running migrations
- [Event Store](./event-store.md) — `PgEventStore` API that reads/writes `eventfabric.events`
- [Concurrency](./concurrency.md) — How `stream_versions` ensures consistency
- [Partitioning](./partitioning.md) — Range partitioning the events table
- [Snapshots](./snapshots.md) — `PgSnapshotStore` API for `eventfabric.snapshots`
- [Core Concepts](./core-concepts.md) — Transactional outbox pattern
- [Sessions](./sessions.md) — How the session integrates with these tables
- [Mediator](./mediator.md) — `CommandBus`, idempotency, and the `command_idempotency` table
- [Sagas](./sagas.md) — `Saga<S, E>`, runner, dispatcher, scheduler, and the three saga tables
- [Operational Runbook](./operational-runbook.md) — Cleanup + watchdog cadences for all four extension tables

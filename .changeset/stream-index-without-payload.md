---
"@eventfabric/postgres": patch
---

Events can be any size again, and one `append()` can carry any number of events.

- Migration `021_stream_index_without_payload` drops `events_stream_covering_idx`. It copied each event's `payload` (and the other unbounded text columns) into the index, and a btree entry is limited to 2704 bytes, so any event whose stored payload passed that was refused: `index row size … exceeds btree version 4 maximum 2704 for index "events_stream_covering_idx"`. `loadStream` now uses the UNIQUE constraint on `(tenant_id, aggregate_name, aggregate_id, aggregate_version)`, or, on a partitioned table, a plain `events_stream_idx` on the same columns (also what `enablePartitioning` creates now). Reads by stream become an index scan plus a read of each row instead of an index-only scan.
- `append()` splits its inserts into chunks under Postgres's 65,535 bind-parameter limit, in the same transaction, so appending more than ~5,400 events (with the hash chain on) or ~6,500 in one call no longer fails.

On a plain table, 021 is a `DROP INDEX`. On a table that is already partitioned it also builds `events_stream_idx`, which blocks writes to `events` while it builds.

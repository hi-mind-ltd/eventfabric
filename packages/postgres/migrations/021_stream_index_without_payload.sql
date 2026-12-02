-- The stream index no longer copies the event payload.
--
-- events_stream_covering_idx (006, rebuilt by 008) INCLUDEd payload and the
-- other unbounded text columns so loadStream could be an index-only scan. A
-- btree entry is limited to 2704 bytes, so any event whose stored payload
-- (after TOAST compression) passed that limit was refused:
--   index row size N exceeds btree version 4 maximum 2704 for index
--   "events_stream_covering_idx"
-- which made the event size an accidental, environment-dependent limit.
--
-- loadStream still finds a stream's rows through an index on
-- (tenant_id, aggregate_name, aggregate_id, aggregate_version), then reads
-- each row from the table:
-- - on a plain table, the UNIQUE constraint from 008
--   (events_tenant_aggregate_version_key) is that index, so nothing is added;
-- - on a partitioned table (007 drops the UNIQUE constraint), a plain
--   events_stream_idx is created on the same columns, without INCLUDE.
--
-- On a partitioned table the CREATE INDEX blocks writes to events while it
-- builds; on a plain table this is only a DROP INDEX.

DROP INDEX IF EXISTS eventfabric.events_stream_covering_idx;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conname = 'events_tenant_aggregate_version_key'
      AND conrelid = 'eventfabric.events'::regclass
  ) THEN
    CREATE INDEX IF NOT EXISTS events_stream_idx
      ON eventfabric.events (tenant_id, aggregate_name, aggregate_id, aggregate_version);
  END IF;
END
$$;

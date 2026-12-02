import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { PostgreSqlContainer } from "@testcontainers/postgresql";
import { Pool } from "pg";
import { PgUnitOfWork } from "../src/unitofwork/pg-unit-of-work";
import { PgEventStore } from "../src/pg-event-store";
import { PgPartitionManager } from "../src/partitioning/pg-partition-manager";
import { migrate } from "../src/pg-migrator";
import { endPool } from "./helpers/end-pool";

/**
 * Migration 021 on databases that already ran the earlier migrations: the
 * covering index that copied the payload (and refused any event whose stored
 * payload passed the 2704-byte btree entry limit) is replaced, on a plain
 * table and on one that was partitioned before 021 existed.
 */

type E = { type: string; version: 1; [k: string]: unknown };

/** The 0.4.2 index: payload and the other unbounded text columns INCLUDEd. */
const OLD_COVERING_INDEX = `
  CREATE INDEX events_stream_covering_idx
    ON eventfabric.events (tenant_id, aggregate_name, aggregate_id, aggregate_version)
    INCLUDE (event_id, type, version, payload, occurred_at,
             dismissed_at, dismissed_reason, dismissed_by, correlation_id, causation_id)`;

/**
 * Postgres's two wordings of the same refusal: over the btree entry limit
 * (2704 bytes), and, for a larger row, over the page limit (8191 bytes).
 */
const OVERSIZED_INDEX_ROW =
  /index row (size \d+ exceeds btree version 4 maximum 2704|requires \d+ bytes, maximum size is \d+)/;

/** Random hex barely compresses: a stored payload of ~40 KB. */
const bigText = () => Array.from({ length: 1250 }, () => Math.random().toString(16).slice(2, 34).padEnd(32, "0")).join("");

async function appendBig(pool: Pool, aggregateId: string) {
  const store = new PgEventStore<E>();
  await new PgUnitOfWork(pool).withTransaction(async (tx) => {
    await store.append(tx, {
      aggregateName: "Org",
      aggregateId,
      expectedAggregateVersion: 0,
      events: [{ type: "OrganisationImported", version: 1, description: bigText() }],
    });
  });
}

async function indexes(pool: Pool): Promise<{ indexname: string; indexdef: string }[]> {
  const { rows } = await pool.query(
    `SELECT indexname, indexdef FROM pg_indexes WHERE schemaname = 'eventfabric' AND indexdef ILIKE '%aggregate_version%' ORDER BY indexname`
  );
  return rows;
}

/** Puts the database back where 0.4.2 left it: the old covering index, 021 not recorded. */
async function backTo042(pool: Pool) {
  await pool.query(`DROP INDEX IF EXISTS eventfabric.events_stream_idx`);
  await pool.query(`DROP INDEX IF EXISTS eventfabric.events_stream_covering_idx`);
  await pool.query(OLD_COVERING_INDEX);
  await pool.query(`DELETE FROM eventfabric.schema_migrations WHERE name = '021_stream_index_without_payload'`);
}

describe("migration 021 on a plain events table", () => {
  let container: Awaited<ReturnType<PostgreSqlContainer["start"]>>;
  let pool: Pool;

  beforeAll(async () => {
    container = await new PostgreSqlContainer("postgres:16-alpine").start();
    pool = new Pool({ connectionString: container.getConnectionUri() });
    await migrate(pool);
    await backTo042(pool);
  }, 120000);

  afterAll(async () => {
    if (pool) await endPool(pool);
    if (container) await container.stop();
  });

  it("with the 0.4.2 index, an oversized event is refused (the bug)", async () => {
    await expect(appendBig(pool, "org-before")).rejects.toThrow(OVERSIZED_INDEX_ROW);
  });

  it("drops the covering index and relies on the unique constraint; the oversized event then saves", async () => {
    const result = await migrate(pool);
    expect(result.applied).toContain("021_stream_index_without_payload");

    const names = (await indexes(pool)).map((i) => i.indexname);
    expect(names).not.toContain("events_stream_covering_idx");
    // The unique constraint already indexes the stream's columns: no duplicate index.
    expect(names).toContain("events_tenant_aggregate_version_key");
    expect(names).not.toContain("events_stream_idx");

    await appendBig(pool, "org-after");
  });

  it("is recorded, so a second migrate() leaves it alone", async () => {
    const result = await migrate(pool);
    expect(result.applied).not.toContain("021_stream_index_without_payload");
  });
});

describe("migration 021 on an events table partitioned before it", () => {
  let container: Awaited<ReturnType<PostgreSqlContainer["start"]>>;
  let pool: Pool;

  beforeAll(async () => {
    container = await new PostgreSqlContainer("postgres:16-alpine").start();
    pool = new Pool({ connectionString: container.getConnectionUri() });
    await migrate(pool, { partitioning: { enabled: true, partitionSize: 1000n } });
    expect(await new PgPartitionManager().isPartitioned(pool)).toBe(true);
    await backTo042(pool);
  }, 120000);

  afterAll(async () => {
    if (pool) await endPool(pool);
    if (container) await container.stop();
  });

  it("with the 0.4.2 index, an oversized event is refused (the bug)", async () => {
    await expect(appendBig(pool, "porg-before")).rejects.toThrow(OVERSIZED_INDEX_ROW);
  });

  it("replaces it with a plain events_stream_idx (no UNIQUE constraint there); the oversized event then saves", async () => {
    const result = await migrate(pool, { partitioning: { enabled: true, partitionSize: 1000n } });
    expect(result.applied).toContain("021_stream_index_without_payload");

    const all = await indexes(pool);
    expect(all.map((i) => i.indexname)).not.toContain("events_stream_covering_idx");
    const stream = all.find((i) => i.indexname === "events_stream_idx");
    expect(stream?.indexdef).toContain("(tenant_id, aggregate_name, aggregate_id, aggregate_version)");
    expect(all.filter((i) => /payload/i.test(i.indexdef))).toEqual([]);

    await appendBig(pool, "porg-after");
  });
});

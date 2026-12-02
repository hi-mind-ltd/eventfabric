import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { PostgreSqlContainer } from "@testcontainers/postgresql";
import { Pool } from "pg";
import { PgUnitOfWork } from "../src/unitofwork/pg-unit-of-work";
import { PgEventStore } from "../src/pg-event-store";
import { PgSnapshotStore } from "../src/snapshots/pg-snapshot-store";
import { UnstorableValueError } from "../src/pg-storable";
import { migrate } from "../src/pg-migrator";
import { endPool } from "./helpers/end-pool";

/**
 * Values Postgres can't store are refused before the write, with the field
 * named, and nothing is written: not the event, not the stream's version.
 * Without the check, each of these fails inside Postgres (shown first).
 */

type E = { type: string; version: 1; [k: string]: unknown };

let container: Awaited<ReturnType<PostgreSqlContainer["start"]>>;
let pool: Pool;

beforeAll(async () => {
  container = await new PostgreSqlContainer("postgres:16-alpine").start();
  pool = new Pool({ connectionString: container.getConnectionUri() });
  await migrate(pool);
}, 120000);

afterAll(async () => {
  if (pool) await endPool(pool);
  if (container) await container.stop();
});

const store = new PgEventStore<E>();
const uow = () => new PgUnitOfWork(pool);

async function streamVersion(aggregateId: string): Promise<number | null> {
  const { rows } = await pool.query(
    `SELECT current_version FROM eventfabric.stream_versions WHERE aggregate_name = 'Profile' AND aggregate_id = $1`,
    [aggregateId]
  );
  return rows[0] ? Number(rows[0].current_version) : null;
}

describe("Postgres itself refuses these values", () => {
  it("a null character or a lone surrogate in jsonb", async () => {
    await expect(pool.query(`SELECT $1::jsonb`, [JSON.stringify({ t: "a\u0000b" })])).rejects.toThrow(/unsupported Unicode escape sequence/);
    await expect(pool.query(`SELECT $1::jsonb`, [JSON.stringify({ t: "a\ud83d" })])).rejects.toThrow(/invalid input syntax for type json/);
  });
});

describe("PgEventStore.append", () => {
  it("refuses a payload with a null character, naming the field, and writes nothing", async () => {
    const attempt = uow().withTransaction((tx) =>
      store.append(tx, {
        aggregateName: "Profile",
        aggregateId: "p-null",
        expectedAggregateVersion: 0,
        events: [{ type: "CvApplied", version: 1, experience: [{ title: "Senior\u0000Engineer" }] }],
      })
    );
    await expect(attempt).rejects.toBeInstanceOf(UnstorableValueError);
    await expect(attempt).rejects.toMatchObject({ path: "events[0].experience[0].title", reason: "null-character" });
    expect(await streamVersion("p-null")).toBeNull();
  });

  it("refuses a lone surrogate, an over-long aggregate id and an unstorable correlation id", async () => {
    const append = (aggregateId: string, event: E, meta?: { correlationId?: string }) =>
      uow().withTransaction((tx) => store.append(tx, { aggregateName: "Profile", aggregateId, expectedAggregateVersion: 0, events: [event], meta }));

    await expect(append("p-surrogate", { type: "Noted", version: 1, note: "trimmed \ud83d" })).rejects.toMatchObject({
      path: "events[0].note",
      reason: "lone-surrogate",
    });
    await expect(append("x".repeat(600), { type: "Noted", version: 1 })).rejects.toMatchObject({ path: "aggregateId", reason: "key-too-long" });
    await expect(append("p-meta", { type: "Noted", version: 1 }, { correlationId: "c\u0000" })).rejects.toMatchObject({
      path: "meta.correlationId",
    });
    expect(await streamVersion("p-surrogate")).toBeNull();
    expect(await streamVersion("p-meta")).toBeNull();
  });

  it("still appends emoji and ordinary text", async () => {
    await uow().withTransaction((tx) =>
      store.append(tx, {
        aggregateName: "Profile",
        aggregateId: "p-ok",
        expectedAggregateVersion: 0,
        events: [{ type: "Noted", version: 1, note: "launch 🚀 naïve café 東京" }],
      })
    );
    const loaded = await uow().withTransaction((tx) => store.loadStream(tx, { aggregateName: "Profile", aggregateId: "p-ok" }));
    expect((loaded[0]!.payload as any).note).toBe("launch 🚀 naïve café 東京");
  });
});

describe("PgEventStore.dismiss and PgSnapshotStore.save", () => {
  it("refuse unstorable values", async () => {
    await expect(uow().withTransaction((tx) => store.dismiss(tx, "00000000-0000-0000-0000-000000000000", { reason: "r\u0000" }))).rejects.toMatchObject({
      path: "reason",
    });
    const snapshots = new PgSnapshotStore<{ name: string }>();
    await expect(
      uow().withTransaction((tx) =>
        snapshots.save(tx, {
          aggregateName: "Profile",
          aggregateId: "p-snap",
          aggregateVersion: 1,
          createdAt: new Date().toISOString(),
          snapshotSchemaVersion: 1,
          state: { name: "a\u0000" },
        })
      )
    ).rejects.toMatchObject({ path: "state.name", reason: "null-character" });
  });
});

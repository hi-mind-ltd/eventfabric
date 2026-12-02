---
"@eventfabric/postgres": patch
"@eventfabric/mediator-postgres": patch
---

Values Postgres can't store are refused before the write with `UnstorableValueError`, naming the field, instead of failing inside Postgres partway through a transaction.

- A null character (U+0000) or a lone UTF-16 surrogate (half an emoji) anywhere in an event's payload, a snapshot's state, an event type, correlation or causation id, outbox topic, dismissal reason or author: Postgres refuses both in jsonb and in text.
- An indexed key longer than `MAX_KEY_BYTES` (512 UTF-8 bytes): tenant id, aggregate name and id, event type, and `PgIdempotencyStore`'s idempotency key, which often comes from a client header. Postgres limits an index entry to 2704 bytes.

Nothing is written when a value is refused: not the event, not the stream's version. The value isn't changed either: an event is a fact the aggregate has already applied, so stripping characters belongs where the text enters the application. `assertStorableText`, `assertStorableKey` and `assertStorableJson` are exported for doing that check yourself.

`append()` and `PgSnapshotStore.save()` serialize each payload once and send that string, as before.

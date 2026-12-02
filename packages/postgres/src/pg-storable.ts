/**
 * Checks for values Postgres can't store, made before a write so the caller
 * gets a clear error naming the value instead of a database error in the
 * middle of a transaction.
 *
 * - A null character (U+0000): no Postgres text can hold it. In jsonb,
 *   `{"a":"\u0000"}` fails with "unsupported Unicode escape sequence"; in a
 *   text column, "invalid byte sequence for encoding UTF8: 0x00".
 * - A lone UTF-16 surrogate (half of a pair, e.g. a truncated emoji):
 *   JSON.stringify writes it as `\ud800`, which jsonb refuses ("invalid input
 *   syntax for type json"); a text column refuses its UTF-8 form.
 * - An indexed key over MAX_KEY_BYTES: keys (tenant, aggregate name and id,
 *   event type, idempotency key) are btree-indexed, and a btree entry is
 *   limited to 2704 bytes ("index row size ... exceeds btree version 4
 *   maximum 2704").
 *
 * Nothing is changed: an event is a fact, and the aggregate has already
 * applied it in memory, so altering it on the way to the table would leave
 * the stored stream different from what the caller saw. Strip such
 * characters where the text enters the application.
 */

/** The longest key accepted, in UTF-8 bytes. Several are indexed together, all within 2704. */
export const MAX_KEY_BYTES = 512;

export type UnstorableReason = "null-character" | "lone-surrogate" | "key-too-long";

export class UnstorableValueError extends Error {
  constructor(
    /** Where the value was, e.g. `events[0].payload.experience[2].title` or `aggregateId`. */
    readonly path: string,
    readonly reason: UnstorableReason,
    message: string
  ) {
    super(message);
    this.name = "UnstorableValueError";
  }
}

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

/** The problem with a string, if Postgres couldn't store it. */
function textProblem(value: string): UnstorableReason | null {
  if (value.includes("\u0000")) return "null-character";
  if (LONE_SURROGATE.test(value)) return "lone-surrogate";
  return null;
}

function describe(path: string, reason: UnstorableReason): string {
  switch (reason) {
    case "null-character":
      return `${path} contains a null character (U+0000), which Postgres cannot store. Remove it where the text enters the application.`;
    case "lone-surrogate":
      return `${path} contains half of a UTF-16 surrogate pair (often a truncated emoji), which Postgres cannot store as JSON or text.`;
    case "key-too-long":
      return `${path} is longer than ${MAX_KEY_BYTES} bytes; it is indexed, and Postgres limits an index entry to 2704 bytes.`;
  }
}

/** Throws if Postgres couldn't store `value` as text. `undefined` and `null` pass. */
export function assertStorableText(path: string, value: string | null | undefined): void {
  if (value == null) return;
  const reason = textProblem(value);
  if (reason) throw new UnstorableValueError(path, reason, describe(path, reason));
}

/** As assertStorableText, and also at most MAX_KEY_BYTES: for values that are indexed. */
export function assertStorableKey(path: string, value: string | null | undefined): void {
  if (value == null) return;
  assertStorableText(path, value);
  if (Buffer.byteLength(value, "utf8") > MAX_KEY_BYTES) {
    throw new UnstorableValueError(path, "key-too-long", describe(path, "key-too-long"));
  }
}

/**
 * Throws if Postgres couldn't store `value` as jsonb: a string or an object
 * key anywhere in it with a null character or a lone surrogate.
 *
 * `serialized` is JSON.stringify(value), which the caller has already made:
 * both problems show up there as an escape (\u0000, or \ud800-\udfff, since
 * JSON.stringify writes a valid pair as itself), so most values are cleared
 * by one scan of it, and only a hit walks the value to name the field.
 */
export function assertStorableJson(path: string, value: unknown, serialized: string): void {
  if (!/\\u0000|\\ud[89a-f]/i.test(serialized)) return;
  walk(path, value);
}

function walk(path: string, value: unknown): void {
  if (typeof value === "string") {
    assertStorableText(path, value);
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((item, i) => walk(`${path}[${i}]`, item));
    return;
  }
  if (value && typeof value === "object") {
    // toJSON (Date and the like) is what JSON.stringify stores.
    const json = typeof (value as { toJSON?: unknown }).toJSON === "function" ? (value as { toJSON(): unknown }).toJSON() : value;
    if (json !== value) {
      walk(path, json);
      return;
    }
    for (const [key, item] of Object.entries(value)) {
      const keyProblem = textProblem(key);
      if (keyProblem) {
        throw new UnstorableValueError(`${path} (a key)`, keyProblem, describe(`${path} has a key that`, keyProblem));
      }
      walk(`${path}.${key}`, item);
    }
  }
}

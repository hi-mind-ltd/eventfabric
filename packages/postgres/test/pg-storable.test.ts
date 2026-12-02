import { describe, it, expect } from "vitest";
import {
  MAX_KEY_BYTES,
  UnstorableValueError,
  assertStorableJson,
  assertStorableKey,
  assertStorableText,
} from "../src/pg-storable";

const json = (path: string, value: unknown) => () => assertStorableJson(path, value, JSON.stringify(value));

function caught(fn: () => void): UnstorableValueError {
  try {
    fn();
  } catch (err) {
    if (err instanceof UnstorableValueError) return err;
    throw err;
  }
  throw new Error("expected an UnstorableValueError");
}

describe("assertStorableText", () => {
  it("accepts ordinary text, emoji (a complete surrogate pair), null and undefined", () => {
    for (const v of ["", "Senior Engineer", "naïve café 東京", "launch 🚀 today", null, undefined]) {
      expect(() => assertStorableText("v", v)).not.toThrow();
    }
  });

  it("refuses a null character, naming the field", () => {
    const err = caught(() => assertStorableText("title", "Senior\u0000Engineer"));
    expect(err.path).toBe("title");
    expect(err.reason).toBe("null-character");
    expect(err.message).toContain("null character");
  });

  it("refuses a lone surrogate (half an emoji), high or low", () => {
    expect(caught(() => assertStorableText("t", "cut off \ud83d")).reason).toBe("lone-surrogate");
    expect(caught(() => assertStorableText("t", "\ude80 starts badly")).reason).toBe("lone-surrogate");
  });
});

describe("assertStorableKey", () => {
  it(`accepts keys up to ${MAX_KEY_BYTES} UTF-8 bytes`, () => {
    expect(() => assertStorableKey("aggregateId", "a".repeat(MAX_KEY_BYTES))).not.toThrow();
  });

  it("refuses a longer key, counting bytes, not characters", () => {
    expect(caught(() => assertStorableKey("aggregateId", "a".repeat(MAX_KEY_BYTES + 1))).reason).toBe("key-too-long");
    // 200 three-byte characters: 600 bytes, though only 200 characters.
    expect(caught(() => assertStorableKey("aggregateId", "東".repeat(200))).reason).toBe("key-too-long");
  });

  it("applies the text checks too", () => {
    expect(caught(() => assertStorableKey("aggregateId", "id\u0000")).reason).toBe("null-character");
  });
});

describe("assertStorableJson", () => {
  it("accepts ordinary values, including emoji, dates and a literal backslash-u text", () => {
    expect(json("p", { a: "x", b: [1, "🚀", { c: null }], d: new Date(0), e: "the text \\u0000 is fine" })).not.toThrow();
  });

  it("names the field of a null character deep in the value", () => {
    const err = caught(json("events[0]", { type: "CvParsed", experience: [{ title: "ok" }, { title: "bad\u0000" }] }));
    expect(err.path).toBe("events[0].experience[1].title");
    expect(err.reason).toBe("null-character");
  });

  it("finds a lone surrogate, and a bad object key", () => {
    expect(caught(json("p", { note: "trimmed \ud83d" })).path).toBe("p.note");
    const keyErr = caught(json("p", { ["k\u0000"]: 1 }));
    expect(keyErr.path).toBe("p (a key)");
    expect(keyErr.reason).toBe("null-character");
  });
});

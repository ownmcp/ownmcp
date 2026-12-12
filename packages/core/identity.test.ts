import { describe, expect, test } from "bun:test";
import { Effect, type Schema } from "effect";
import { Digest } from "effect/crypto";
import { identityOf } from "./identity.ts";

const identities = (contents: ReadonlyArray<Schema.JsonObject>) => Effect.runPromise(Effect.forEach(contents, (content) => identityOf(content)).pipe(Effect.provide(Digest.layerWebCrypto)));

describe("the identity of write content", () => {
  test("the canonical UTF-8 bytes of a known object hash to its published SHA-256", async () => {
    expect(await identities([{ é: "台北" }])).toEqual(["e874af93d8f86c719fa547de65dd6b35ee9536ed38ccfc99f7117a4f9cd0d6d3"]);
  });

  test("property order keeps the identity, and array order and a null member in place of a missing one change it", async () => {
    const [base, reordered, swapped, nulled] = await identities([{ a: 1, b: [1, 2] }, { b: [1, 2], a: 1 }, { a: 1, b: [2, 1] }, { a: 1, b: [1, 2], c: null }]);
    expect({ reordered: reordered === base, swapped: swapped === base, nulled: nulled === base }).toEqual({ reordered: true, swapped: false, nulled: false });
  });

  test("an omitted field, its explicit default and null give three identities", async () => {
    const [omitted, defaulted, nulled] = await identities([{ text: "hi" }, { text: "hi", priority: "normal" }, { text: "hi", priority: null }]);
    expect(new Set([omitted, defaulted, nulled]).size).toBe(3);
  });
});

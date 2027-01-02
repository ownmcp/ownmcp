import { expect, test } from "bun:test";
import { inspect } from "node:util";
import { Effect, Function, Option, Redacted } from "effect";
import { type KeyIn, keyOf, type Offer, type OfferedStep } from "./attempt.ts";
import { ChatError } from "./index.ts";

type BrowserStep = Extract<OfferedStep, { readonly _tag: "Browser" }>;

const address = Redacted.make("moodlemobile://token=invented-secret");

const refused = new ChatError.ChatError({ platform: "fixture", op: "sign_in", reason: new ChatError.Unauthenticated({}) });

const endOf = (keyIn: KeyIn<string> | undefined) => Effect.runPromise(Effect.match(keyOf("fixture", address, keyIn), { onSuccess: (key): unknown => key, onFailure: (failure) => failure }));

const untyped = (found: unknown) => Function.constant(found) as KeyIn<string>;

test("a bridge gets the key that its own function finds in the address", async () => {
  expect(await endOf((found) => Option.some(Redacted.value(found).slice(-6)))).toBe("secret");
});

test.each<[string, KeyIn<string> | undefined]>([
  ["finds no key of this attempt", () => Option.none()],
  ["fails with the address in its error", (found) => {
    throw new Error(Redacted.value(found));
  }],
  ["is missing in a bridge without types", undefined],
  ["says false in a bridge without types", untyped(false)],
  ["gives back nothing in a bridge without types", untyped(undefined)],
])("the sign-in ends as refused, without the address, if the function %s", async (_, keyIn) => {
  const end = await endOf(keyIn);
  expect(end).toEqual(refused);
  expect(inspect(end, { depth: null, showHidden: true })).not.toContain("invented-secret");
});

test("a page step without the function does not compile", () => {
  const compiles: Offer extends (step: BrowserStep) => unknown ? true : false = false;
  expect(compiles).toBe(false);
});

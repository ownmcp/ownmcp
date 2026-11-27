import { describe, expect, test } from "bun:test";
import Ajv2020 from "ajv/dist/2020";
import { catalog } from "../packages/contracts/errors.ts";
import { decodeUsageEvent, type UsageEvent } from "../packages/contracts/usage-event.ts";
import { renderTelemetrySchema, telemetrySchemaFile } from "../scripts/telemetry-schema.ts";

const accepts = (event: unknown) => decodeUsageEvent(event)._tag === "Success";

const judge = new Ajv2020({ strict: true }).compile(await Bun.file(telemetrySchemaFile).json());

const success = {
  integration: "linkedin",
  integration_version: "1.4.0",
  tool: "linkedin_profile_read",
  client_family: "claude",
  client_version_line: "1.2",
  protocol_era: "2026-07-28",
  status: "ok",
  duration_ms: 412,
  request_bytes: 180,
  response_bytes: 5_210,
  time: "2026-11-27T09:30:12Z",
  diagnostic_id: "3f2a9c1e0b7d4e6f8a1b2c3d4e5f6071",
} as const;

const failure = { ...success, status: "error", error_class: "RateLimited", error_code: "rate_limited", failed_step: "request" } as const;

const pairs = Object.entries(catalog).map(([errorClass, entry]) => [errorClass, entry.code] as const);

const ownCode = pairs.map(([, own]) => pairs.map(([, code]) => code === own));

type Equals<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
type Holds<T extends true> = T;
type Fits<E, M> = M extends unknown ? ([E] extends [M] ? ([Exclude<keyof E, keyof M>] extends [never] ? true : false) : false) : never;
type Admits<E> = true extends Fits<E, UsageEvent> ? true : false;
type Failure = typeof failure;
type ErrorClass = keyof typeof catalog;

export type EveryPairOfTheCatalogIsAnEvent = Holds<
  Equals<{ [C in ErrorClass]: Admits<Omit<Failure, "error_class" | "error_code"> & { readonly error_class: C; readonly error_code: (typeof catalog)[C]["code"] }> }[ErrorClass], true>
>;
export type SuccessAndFailureAreEvents = Holds<Equals<[Admits<typeof success>, Admits<Failure>], [true, true]>>;
export type AnyTextIsNoErrorCode = Holds<Equals<Admits<Omit<Failure, "error_code"> & { readonly error_code: string }>, false>>;
export type ACrossedPairIsNoEvent = Holds<Equals<Admits<Omit<Failure, "error_code"> & { readonly error_code: "signed_out" }>, false>>;
export type ASuccessWithAnErrorFieldIsNoEvent = Holds<Equals<Admits<typeof success & { readonly failed_step: "request" }>, false>>;

describe("the usage event", () => {
  test("telemetry/schema.json equals the output of its generator", async () => {
    expect((await Bun.file(telemetrySchemaFile).text()).replaceAll("\r\n", "\n")).toBe(renderTelemetrySchema());
  });

  test("Ajv gives the decoder's verdict on telemetry/schema.json for large, odd, fractional and negative counts and for every pair", () => {
    const events = [
      ...[1e21, Number.MAX_VALUE, 2 ** 53, 1.5, -1].map((duration_ms) => ({ ...success, duration_ms })),
      ...(["duration_ms", "request_bytes", "response_bytes"] as const).map((count) => ({ ...success, [count]: 1 })),
      ...pairs.flatMap(([errorClass]) => pairs.map(([, code]) => ({ ...failure, error_class: errorClass, error_code: code }))),
    ];
    const expected = [true, true, true, false, false, true, true, true, ...ownCode.flat()];
    expect({ document: events.map((event) => judge(event)), decoder: events.map(accepts) }).toEqual({ document: expected, decoder: expected });
  });

  test("accepts a successful and a failed call", () => {
    expect([accepts(success), accepts(failure)]).toEqual([true, true]);
  });

  test("accepts each class of the catalog with its own code and refuses it with the code of any other class", () => {
    const verdicts = pairs.map(([errorClass]) => pairs.map(([, code]) => accepts({ ...failure, error_class: errorClass, error_code: code })));
    expect(verdicts).toEqual(ownCode);
  });

  test("refuses an event with a field outside the schema", () => {
    expect([accepts({ ...success, account: "someone@example.com" }), accepts({ ...failure, account: "someone@example.com" })]).toEqual([false, false]);
  });

  test("refuses an outcome outside the schema", () => {
    expect(accepts({ ...success, status: "partial" })).toBe(false);
  });

  test("refuses an error class outside the catalog", () => {
    expect(accepts({ ...failure, error_class: "Unknown", error_code: "unknown" })).toBe(false);
  });

  test("refuses an error without its class and a success with an error field", () => {
    const { error_class: _, ...withoutClass } = failure;
    expect([
      accepts(withoutClass),
      accepts({ ...success, error_class: "RateLimited", error_code: "rate_limited" }),
      accepts({ ...success, failed_step: "request" }),
    ]).toEqual([false, false, false]);
  });

  test("refuses a fractional and a negative count", () => {
    expect([accepts({ ...success, duration_ms: 1.5 }), accepts({ ...success, request_bytes: -1 })]).toEqual([false, false]);
  });

  test("accepts the count 2^53 and a name of 100 code points outside the BMP", () => {
    expect([accepts({ ...success, response_bytes: 2 ** 53 }), accepts({ ...success, tool: "𐐀".repeat(100) })]).toEqual([true, true]);
  });
});

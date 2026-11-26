import { describe, expect, test } from "bun:test";
import { type Schema, Validator } from "@cfworker/json-schema";
import { catalog } from "../packages/contracts/errors.ts";
import schema from "./schema.json";

const document: Schema = await Bun.file(new URL("./schema.json", import.meta.url)).json();
const validator = new Validator(document, "2020-12");

const accepts = (event: Record<string, unknown>) => validator.validate(event).valid;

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
};

const failure = { ...success, status: "error", error_class: "RateLimited", error_code: "rate_limited", failed_step: "request" };

describe("telemetry/schema.json", () => {
  test("accepts a successful and a failed call", () => {
    expect([accepts(success), accepts(failure)]).toEqual([true, true]);
  });

  test("refuses an event with a field outside the schema", () => {
    expect(accepts({ ...success, account: "someone@example.com" })).toBe(false);
  });

  test("refuses an outcome outside the schema", () => {
    expect(accepts({ ...success, status: "partial" })).toBe(false);
  });

  test("refuses an error class outside the schema", () => {
    expect(accepts({ ...failure, error_class: "Unknown" })).toBe(false);
  });

  test("accepts each class of the catalog with its code and refuses it with the code of another class", () => {
    const pairs = Object.entries(catalog).map(([errorClass, entry]) => [errorClass, entry.code] as const);
    const verdicts = pairs.map(([errorClass, code], index) => [
      accepts({ ...failure, error_class: errorClass, error_code: code }),
      accepts({ ...failure, error_class: errorClass, error_code: pairs[(index + 1) % pairs.length]?.[1] }),
    ]);
    expect(verdicts).toEqual(pairs.map(() => [true, false]));
  });

  test("refuses an error without its class and a success with one", () => {
    const { error_class: _, ...withoutClass } = failure;
    expect([accepts(withoutClass), accepts({ ...success, error_class: "RateLimited", error_code: "rate_limited" }), accepts({ ...success, failed_step: "request" })]).toEqual([
      false,
      false,
      false,
    ]);
  });

  test("lists exactly the error classes and codes of the catalog", () => {
    expect({ classes: schema.properties.error_class.enum, codes: schema.properties.error_code.enum }).toEqual({
      classes: Object.keys(catalog),
      codes: Object.values(catalog).map((entry) => entry.code),
    });
  });
});

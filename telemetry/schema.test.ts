import { describe, expect, test } from "bun:test";
import Ajv2020 from "ajv/dist/2020";
import { catalog } from "../packages/contracts/errors.ts";
import { decodeVoluntaryCount } from "../packages/contracts/voluntary-count.ts";
import { renderTelemetrySchema, telemetrySchemaFile } from "../scripts/telemetry-schema.ts";

const decoded = (count: unknown) => {
  const exit = decodeVoluntaryCount(count);
  return exit._tag === "Success" ? exit.value : undefined;
};

const accepts = (count: unknown) => decoded(count) !== undefined;

const document = await Bun.file(telemetrySchemaFile).json();

const judge = new Ajv2020({ strict: true }).compile(document);

const bucket = {
  tool: "linkedin_profile_read",
  integration: "linkedin",
  client: "claude",
  duration: { day: "2026-12-04", total_ms: 412 },
  bytes: { request: 180, response: 5_210 },
  status: { outcome: "ok", calls: 1 },
} as const;

const withCalls = (calls: number) => ({ ...bucket, status: { ...bucket.status, calls } });

const verdicts = (counts: ReadonlyArray<unknown>) => ({ document: counts.map((count) => judge(count)), decoder: counts.map(accepts) });

describe("the voluntary count", () => {
  test("telemetry/schema.json equals the output of its generator", async () => {
    expect(await Bun.file(telemetrySchemaFile).bytes()).toEqual(new TextEncoder().encode(renderTelemetrySchema()));
  });

  test("lists tool, integration, client, duration, byte counts and status, and requires all but the integration", () => {
    expect({ fields: Object.keys(document.properties), required: document.required }).toEqual({
      fields: ["tool", "integration", "client", "duration", "bytes", "status"],
      required: ["tool", "client", "duration", "bytes", "status"],
    });
  });

  test("keeps the totals 1 and 17 of two otherwise identical buckets through the published document and the decoder", () => {
    const sent = [withCalls(1), withCalls(17)].map((count) => JSON.parse(JSON.stringify(count)));
    expect({ document: sent.map((count) => judge(count)), totals: sent.map((count) => decoded(count)?.status.calls), day: sent.map((count) => decoded(count)?.duration.day) }).toEqual({
      document: [true, true],
      totals: [1, 17],
      day: ["2026-12-04", "2026-12-04"],
    });
  });

  test("the document and the decoder accept a counter of 2^53 and a count without an integration", () => {
    const { integration: _, ...withoutIntegration } = bucket;
    const counts = [withCalls(2 ** 53), { ...bucket, duration: { ...bucket.duration, total_ms: 2 ** 53 } }, { ...bucket, bytes: { request: 0, response: 2 ** 53 } }, withoutIntegration];
    expect(verdicts(counts)).toEqual({ document: [true, true, true, true], decoder: [true, true, true, true] });
  });

  test("the document and the decoder refuse fractional, negative and empty counters", () => {
    const counts = [withCalls(1.5), withCalls(-1), withCalls(0), { ...bucket, duration: { ...bucket.duration, total_ms: -1 } }, { ...bucket, bytes: { ...bucket.bytes, request: 0.5 } }];
    expect(verdicts(counts)).toEqual({ document: [false, false, false, false, false], decoder: [false, false, false, false, false] });
  });

  test("the document and the decoder refuse an installation identifier and any other undeclared field", () => {
    const counts = [
      { ...bucket, installation: "3f2a9c1e0b7d4e6f8a1b2c3d4e5f6071" },
      { ...bucket, duration: { ...bucket.duration, time: "2026-12-04T09:30:12Z" } },
      { ...bucket, status: { ...bucket.status, error_code: "rate_limited" } },
    ];
    expect(verdicts(counts)).toEqual({ document: [false, false, false], decoder: [false, false, false] });
  });

  test("the document and the decoder accept each outcome class of the catalog and refuse any other status", () => {
    const outcomes = ["ok", ...Object.keys(catalog)];
    const counts = [...outcomes, "rate_limited", "Unknown"].map((outcome) => ({ ...bucket, status: { outcome, calls: 1 } }));
    const expected = [...outcomes.map(() => true), false, false];
    expect(verdicts(counts)).toEqual({ document: expected, decoder: expected });
  });

  test("the document and the decoder accept each calendar day in the form YYYY-MM-DD and refuse any other day", () => {
    const days = ["2024-02-29", "2000-02-29", "2026-02-28", "2026-04-30", "2026-12-31", "2026-02-29", "1900-02-29", "2026-02-30", "2026-04-31", "2026-12-4", "2026-13-01", "2026-12-00", "2026-12-04T00:00:00Z"];
    const expected = [true, true, true, true, true, false, false, false, false, false, false, false, false];
    expect(verdicts(days.map((day) => ({ ...bucket, duration: { ...bucket.duration, day } })))).toEqual({ document: expected, decoder: expected });
  });

  test("Ajv refuses to compile a copy with a misspelled assertion keyword and names the keyword", () => {
    const misspelled = JSON.parse(JSON.stringify(document).replace('"minLength"', '"minLenght"'));
    expect(() => new Ajv2020({ strict: true }).compile(misspelled)).toThrow("minLenght");
  });
});

import { describe, expect, test } from "bun:test";
import { Effect, Schema, SchemaIssue } from "effect";
import { Said, said, traceOf } from "./log.ts";

const thrownBy = (run: () => unknown) => {
  try {
    run();
  } catch (error) {
    return error;
  }
  throw new Error("Nothing was thrown.");
};

const Reply = Schema.Struct({ messages: Schema.Array(Schema.Struct({ id: Schema.String, labels: Schema.Record(Schema.String, Schema.Boolean) })) });

const errorOf = <A, I>(schema: Schema.Codec<A, I>, value: unknown) => Effect.runPromise(Effect.flip(Schema.decodeUnknownEffect(schema, { onExcessProperty: "error" })(value)));

describe.each([
  ["as a misfit", "", (error: Schema.SchemaError) => Said.misfit(error.issue)],
  ["as an error nobody described", "SchemaError: ", (error: Schema.SchemaError) => error],
  ["as the cause of an error", "SchemaError: ", (error: Schema.SchemaError) => new Error("SECRET", { cause: error })],
])("the text of a value outside its schema, %s,", (_, prefix, given) => {
  const textOf = async <A, I>(schema: Schema.Codec<A, I>, value: unknown) => traceOf(given(await errorOf(schema, value))).replace(/^Error at .*, caused by /, "");

  test.each([
    ["a field the schema names", { messages: [{ id: 4711, labels: {} }] }, 'Expected string at ["messages"][0]["id"]'],
    ["a key of a record", { messages: [{ id: "m-1", labels: { "SECRET-KEY": "yes" } }] }, 'Expected boolean at ["messages"][0]["labels"][unnamed key]'],
    ["an excess field", { messages: [{ id: "m-1", labels: {}, SECRET: 1 }] }, 'Expected no excess property at ["messages"][0][unnamed key]'],
  ])("has the path to %s", async (_, value, text) => {
    expect(await textOf(Reply, value)).toBe(`${prefix}${text}`);
  });

  test.each([
    ["is longer than its maximum", Schema.String.check(Schema.isMaxLength(5)), "Expected a value with a length of at most 5"],
    ["is none of the fixed values", Schema.Literals(["in", "out"]), 'Expected "in" | "out"'],
    ["fails its transformation", Schema.DateTimeUtcFromString, "Expected a valid UTC DateTime string"],
  ])("has the expectation and never the value, for a value that %s", async (_, field, text) => {
    expect(await textOf(Schema.Struct({ field }), { field: "SECRET-VALUE" })).toBe(`${prefix}${text} at ["field"]`);
  });
});

test("an issue that has no structure of a schema names no key, and its value stays out", () => {
  const missing = new SchemaIssue.MissingKey(undefined);
  expect([traceOf(new Schema.SchemaError(new SchemaIssue.Pointer(["weekdays", 2, "SECRET"], missing))), traceOf(new Error("SECRET", { cause: new SchemaIssue.Pointer(["weekdays"], missing) }))]).toEqual([
    "SchemaError: Missing key at [unnamed key][2][unnamed key]",
    expect.stringMatching(/^Error at .*, caused by Pointer: Missing key at \[unnamed key\]$/),
  ]);
});

describe("the text of an error the engine did not write", () => {
  test("is its class and the frames of its stack", () => {
    expect(traceOf(thrownBy(() => JSON.parse('{"a": SECRET')))).toMatch(/^SyntaxError at .*\(log\.test\.ts:\d+:\d+\)/);
  });

  test("leaves out the lines of a message that look like frames", () => {
    const trace = traceOf(new Error("no such user\n    at SECRET (/home/SECRET.ts:1:2)"));
    expect({ trace, leaked: trace.includes("SECRET") }).toEqual({ trace: expect.stringMatching(/^Error at .*log\.test\.ts:\d+:\d+/), leaked: false });
  });

  test("has the code of a system error and the class of every cause", () => {
    const refused = Object.assign(new Error("connect ENOENT /SECRET"), { code: "ENOENT" });
    const trace = traceOf(new TypeError("SECRET failed", { cause: refused }));
    expect({ trace, leaked: trace.includes("SECRET") }).toEqual({ trace: expect.stringMatching(/^TypeError at .*, caused by Error code ENOENT at /), leaked: false });
  });

  test("has the numbers and the short words of its code, errno, osErrno and operation", () => {
    const refused = Object.assign(new Error("SECRET"), { code: 14, errno: 14, osErrno: 2, operation: "open" });
    expect(traceOf(new Error("SECRET", { cause: refused }))).toMatch(/, caused by Error code 14 errno 14 osErrno 2 operation open at /);
  });

  test.each(["code", "errno", "osErrno", "operation"])("leaves out a path, a sentence, a long word and a fraction in its %s", (field) => {
    const traces = ["/home/SECRET", "SECRET is no word", "SECRET".repeat(10), 0.4711, { SECRET: 1 }].map((value) => traceOf(Object.assign(new Error("text"), { [field]: value })));
    expect(traces.filter((trace) => !trace.startsWith("Error at "))).toEqual([]);
  });

  test("is the type of a value that is no error", () => {
    expect([traceOf("SECRET"), traceOf({ detail: "SECRET" })]).toEqual(["string", "object"]);
  });
});

test("the words of the engine stay, with the class of their cause behind them", () => {
  expect(traceOf(said`The peer took ${2} writes.`.because(new RangeError("SECRET")))).toMatch(/^The peer took 2 writes\., caused by RangeError at /);
});

import { describe, expect, test } from "bun:test";
import { Result, Schema } from "effect";
import { migrationPath, StateFormats } from "./state-format.ts";

const formats = Schema.decodeUnknownSync(StateFormats)({
  reads: [3, 5],
  writes: 5,
  migrations: [
    { from: 1, to: 2 },
    { from: 2, to: 3 },
    { from: 3, to: 4 },
    { from: 4, to: 5 },
    { from: 2, to: 5 },
    { from: 4, to: 3 },
  ],
});

const pathFrom = (found: number, from = formats) => Result.match(migrationPath(from, found), { onSuccess: (path) => path.map(({ from, to }) => `${from}-${to}`), onFailure: ({ found, supported }) => ({ found, supported }) });

describe("migrationPath", () => {
  test("takes the fewest migrations to the format that the bridge writes", () => {
    expect({ one: pathFrom(1), three: pathFrom(3), five: pathFrom(5) }).toEqual({ one: ["1-2", "2-5"], three: ["3-4", "4-5"], five: [] });
  });

  test("opens a format as it is when the bridge reads it and names no migration", () => {
    expect(pathFrom(3, { ...formats, migrations: [] })).toEqual([]);
  });

  test("refuses a newer and an unconnected format, and names the ones that the bridge reads", () => {
    expect({ newer: pathFrom(6), old: pathFrom(1, { ...formats, migrations: [{ from: 1, to: 2 }] }) }).toEqual({ newer: { found: 6, supported: [3, 5] }, old: { found: 1, supported: [3, 5] } });
  });
});

test("a bridge reads the format that it writes", () => {
  expect(Result.isFailure(Schema.decodeUnknownResult(StateFormats)({ reads: [1], writes: 2, migrations: [] }))).toBe(true);
});

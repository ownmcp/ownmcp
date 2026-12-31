import { describe, expect, test } from "bun:test";
import { Result, Schema } from "effect";
import { migrationPath, StateFormats } from "./state-format.ts";

const formats = Schema.decodeUnknownSync(StateFormats)({
  reads: [1, 3, 5],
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

  test("is empty for the format that the bridge writes alone", () => {
    expect({ written: pathFrom(5, { ...formats, migrations: [] }), older: pathFrom(3, { ...formats, migrations: [] }) }).toEqual({ written: [], older: { found: 3, supported: [1, 3, 5] } });
  });

  test("refuses a newer and an unconnected format, and names the ones that the bridge reads", () => {
    expect({ newer: pathFrom(6), old: pathFrom(1, { ...formats, migrations: [{ from: 1, to: 2 }] }) }).toEqual({ newer: { found: 6, supported: [1, 3, 5] }, old: { found: 1, supported: [1, 3, 5] } });
  });

  test("refuses a format that has migrations and that the bridge does not read", () => {
    expect(pathFrom(2)).toEqual({ found: 2, supported: [1, 3, 5] });
  });
});

test("a bridge reads the format that it writes", () => {
  expect(Result.isFailure(Schema.decodeUnknownResult(StateFormats)({ reads: [1], writes: 2, migrations: [] }))).toBe(true);
});

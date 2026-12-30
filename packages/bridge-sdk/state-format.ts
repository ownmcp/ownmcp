import { Result, Schema } from "effect";

export const StateVersion = Schema.Int.check(Schema.isGreaterThan(0));

export type StateVersion = typeof StateVersion.Type;

export const StateMigration = Schema.Struct({ from: StateVersion, to: StateVersion }).annotate({ identifier: "StateMigration" });

export type StateMigration = typeof StateMigration.Type;

export const StateFormats = Schema.Struct({ reads: Schema.NonEmptyArray(StateVersion), writes: StateVersion, migrations: Schema.Array(StateMigration) })
  .check(Schema.makeFilter(({ reads, writes }) => reads.includes(writes), { expected: "a write format that the bridge also reads" }))
  .annotate({ identifier: "StateFormats" });

export type StateFormats = typeof StateFormats.Type;

export type HeldState = ReadonlyMap<string, Uint8Array>;

export interface StateChanges {
  readonly migrate: (step: StateMigration, held: HeldState) => HeldState;
  readonly opens: (held: HeldState) => boolean;
}

export class UndeclaredFormat extends Schema.TaggedError<UndeclaredFormat>()("UndeclaredFormat", { found: Schema.Int, supported: Schema.Array(StateVersion) }) {}

const shortest = (migrations: ReadonlyArray<StateMigration>, found: StateVersion, target: StateVersion) => {
  const seen = new Set([found]);
  let paths: ReadonlyArray<ReadonlyArray<StateMigration>> = [[]];
  while (paths.length > 0) {
    const arrived = paths.find((path) => (path.at(-1)?.to ?? found) === target);
    if (arrived !== undefined) return arrived;
    paths = paths.flatMap((path) =>
      migrations.flatMap((edge) => {
        if (edge.from !== (path.at(-1)?.to ?? found) || seen.has(edge.to)) return [];
        seen.add(edge.to);
        return [[...path, edge]];
      }),
    );
  }
  return undefined;
};

export const migrationPath = ({ reads, writes, migrations }: StateFormats, found: number): Result.Result<ReadonlyArray<StateMigration>, UndeclaredFormat> => {
  const path = reads.includes(found) ? shortest(migrations, found, writes) : undefined;
  return path === undefined ? Result.fail(new UndeclaredFormat({ found, supported: reads })) : Result.succeed(path);
};

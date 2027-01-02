import { afterEach, expect, test } from "bun:test";
import { copyFileSync, existsSync } from "node:fs";
import path from "node:path";
import { collection, type Press } from "@ownmcp.dev/browser/pointer";
import { Carrier } from "@ownmcp.dev/mirror/carrier";
import { type Migrations, open, StoreRefused } from "@ownmcp.dev/mirror/store";
import { Effect } from "effect";
import { Reactivity } from "effect/reactivity";
import type { SqlClient } from "effect/sql";
import { scratch } from "../test/harness.ts";
import { nativeCarrier } from "../test/mirror-start.ts";
import { settingsMigrations } from "./daemon.ts";
import { makePathFor, type PathFor } from "./pointer.ts";

const key = new Uint8Array(32).fill(7);
const press: Press = { from: { x: 90, y: 110 }, target: { left: 700, top: 420, width: 120, height: 32 }, view: { width: 1_280, height: 800 }, within: 10_000 };
const { "4_pointer": _, ...earlier } = settingsMigrations;

let files = 0;
let file = "";

const fresh = () => {
  file = path.join(scratch("pointer"), `${(files += 1)}.db`);
};

afterEach(() => {
  file = "";
});

const slowToRead = (sql: SqlClient.SqlClient): SqlClient.SqlClient =>
  new Proxy(sql, {
    apply: (target, self, args: Parameters<SqlClient.SqlClient>) => {
      const statement: unknown = Reflect.apply(target, self, args);
      return String(args[0]).startsWith("SELECT used") && Effect.isEffect(statement) ? Effect.tap(statement, () => Effect.sleep(2)) : statement;
    },
  });

const opened = <A, E>(use: (sql: SqlClient.SqlClient, pathFor: PathFor) => Effect.Effect<A, E>, { at = file, migrations = settingsMigrations }: { readonly at?: string; readonly migrations?: Migrations } = {}) =>
  Effect.scoped(
    Effect.flatMap(open({ path: at, key, identity: "settings", generation: existsSync(at) ? "retained" : "fresh", migrations }), (sql) => use(sql, makePathFor({ use: (work) => work(slowToRead(sql)) }, Effect.succeed("installation-a")))),
  ).pipe(Effect.provideService(Carrier, nativeCarrier), Effect.provide(Reactivity.layer), Effect.runPromise);

const pressed = (pathFor: PathFor, count: number) => Effect.map(Effect.all(Array.from({ length: count }, () => pathFor(press)), { concurrency: "unbounded" }), (paths) => paths.map(({ movement }) => movement));

const listed = (sql: SqlClient.SqlClient) => Effect.map(sql<{ readonly used: string }>`SELECT used FROM pointer`, ([row]): unknown => JSON.parse(row?.used ?? "[]"));

test("presses at the same time and after a restart never take the same movement", async () => {
  fresh();
  const taken = [];
  for (let start = 0; start < 3; start += 1) taken.push(...(await opened((_sql, pathFor) => pressed(pathFor, 40))));
  expect(taken).not.toContain(undefined);
  expect(new Set(taken).size).toBe(120);
});

test("a movement is on disk once its path is answered, so a crash before the press does not repeat it", async () => {
  fresh();
  const copy = `${file}.crashed`;
  const movement = await opened((_sql, pathFor) =>
    Effect.map(pathFor(press), (answered) => {
      for (const end of ["", "-wal"]) if (existsSync(`${file}${end}`)) copyFileSync(`${file}${end}`, `${copy}${end}`);
      return answered.movement;
    }),
  );
  expect(await opened(listed, { at: copy })).toEqual({ collection, used: [movement] });
});

test.each(["", "{", "[1]", '{"used":[1]}', `{"collection":"${collection}","used":[-1]}`, `{"collection":"${collection}","used":["a"]}`, '{"collection":"another","used":[1]}', "null"])("a row that holds %p starts an empty list, and the press gets its path", async (damaged) => {
  fresh();
  const [movement, list] = await opened((sql, pathFor) => Effect.andThen(sql`INSERT INTO pointer (id, used) VALUES (1, ${damaged})`, Effect.flatMap(pathFor(press), (answered) => Effect.map(listed(sql), (used) => [answered.movement, used] as const))));
  expect(movement).toBeNumber();
  expect(list).toEqual({ collection, used: [movement] });
});

test("the list keeps the last 1,000 movements and drops the oldest", async () => {
  fresh();
  const before = Array.from({ length: 1_000 }, (_, at) => at);
  const [movement, list] = await opened((sql, pathFor) => Effect.andThen(sql`INSERT INTO pointer (id, used) VALUES (1, ${JSON.stringify({ collection, used: before })})`, Effect.flatMap(pathFor(press), (answered) => Effect.map(listed(sql), (used) => [answered.movement, used] as const))));
  expect(before).not.toContain(movement ?? 0);
  expect(list).toEqual({ collection, used: [...before.slice(1), movement] });
});

test("a store of the version before gets the list and keeps its limits, and that version then refuses the store", async () => {
  fresh();
  const stampOf = (sql: SqlClient.SqlClient) => sql<{ readonly generation: string }>`SELECT generation FROM limit_meta`;
  const stamp = await opened(stampOf, { migrations: earlier });
  expect(await opened((sql, pathFor) => Effect.andThen(pathFor(press), stampOf(sql)))).toEqual(stamp);
  await expect(opened(stampOf, { migrations: earlier })).rejects.toMatchObject({ reason: "FutureSchema" } satisfies Partial<StoreRefused>);
});

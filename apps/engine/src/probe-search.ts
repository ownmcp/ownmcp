import { dlopen, FFIType } from "bun:ffi";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync, writeSync } from "node:fs";
import path from "node:path";
import { CarrierUnavailable, layerInstalled as carrierInstalled } from "@ownmcp.dev/mirror/carrier";
import { type AtCommitPoint, generationRows, slotDigest, versionsOf } from "@ownmcp.dev/mirror/generation";
import { type Mirror, type MirrorOptions, mirrorMigrations, openMirror } from "@ownmcp.dev/mirror/mirror";
import { search } from "@ownmcp.dev/mirror/search";
import { slots } from "@ownmcp.dev/mirror/slot";
import { open, type StoreOptions } from "@ownmcp.dev/mirror/store";
import { layerInstalled as unicodeInstalled, Unicode, UnicodeUnavailable } from "@ownmcp.dev/mirror/unicode";
import { Clock, Console, Effect, Layer, Option, Schema } from "effect";
import { Argument, Command, Flag } from "effect/cli";
import { Reactivity } from "effect/reactivity";
import { SqlClient } from "effect/sql";

const Hit = Schema.Struct({ id: Schema.String, match: Schema.Array(Schema.Number) });

const Corpus = Schema.Struct({
  bodies: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      body: Schema.String,
      scope: Schema.optional(Schema.String),
      maxAgeMs: Schema.optional(Schema.Number),
      changedTo: Schema.optional(Schema.String),
      invalidated: Schema.optional(Schema.Boolean),
    }),
  ),
  queries: Schema.Array(Schema.Union([Schema.Struct({ query: Schema.String, hits: Schema.Array(Hit) }), Schema.Struct({ query: Schema.String, error: Schema.String })])),
});
type Corpus = typeof Corpus.Type;

const steps = ["populate", "check", "age-generation", "rebuild", "fail-validation", "restart-check"] as const;
type Step = (typeof steps)[number];

class ProbeKeyUnavailable extends Schema.TaggedError<ProbeKeyUnavailable>()("ProbeKeyUnavailable", { detail: Schema.String }) {}

const emit = (value: object) => Console.log(JSON.stringify(value));

const keyOf = (create: boolean) =>
  Effect.try({
    try: () => {
      const temp = process.env["RUNNER_TEMP"];
      if (temp === undefined || temp === "") throw new Error("RUNNER_TEMP is unset");
      const file = path.join(temp, "ownmcp-probe-search.key");
      if (create && !existsSync(file)) writeFileSync(file, randomBytes(32), { mode: 0o600, flag: "wx" });
      return new Uint8Array(readFileSync(file));
    },
    catch: (cause) => new ProbeKeyUnavailable({ detail: cause instanceof Error ? cause.message : String(cause) }),
  });

const storeAt = (store: string, generation: "fresh" | "retained") => Effect.map(keyOf(generation === "fresh"), (key): StoreOptions => ({ path: path.join(store, "search.db"), key, identity: "account", generation, migrations: mirrorMigrations }));

const opened = (store: string) => Effect.flatMap(storeAt(store, "retained"), open);

const halted = (point: string) =>
  Effect.sync(() => {
    writeSync(1, `${JSON.stringify({ name: "search", step: "rebuild", halting: point })}\n`);
    if (process.platform === "win32") {
      const kernel = dlopen("kernel32.dll", { GetCurrentProcess: { args: [], returns: FFIType.i64 }, TerminateProcess: { args: [FFIType.i64, FFIType.u32], returns: FFIType.i32 } });
      kernel.symbols.TerminateProcess(kernel.symbols.GetCurrentProcess(), 9);
    }
    process.kill(process.pid, "SIGKILL");
  });

const drift: AtCommitPoint = (point, slot) =>
  point === "before C*" ? Effect.asVoid(Effect.flatMap(SqlClient.SqlClient, (sql) => sql.unsafe(`INSERT INTO search_${slot} (rowid, text) VALUES (1, 'drift posting')`))) : Effect.void;

const loadCorpus = (file: string) => Effect.sync(() => Schema.decodeUnknownSync(Corpus)(JSON.parse(readFileSync(file, "utf8"))));

const populated = (mirror: Mirror, corpus: Corpus) =>
  Effect.gen(function* () {
    const readAt = (yield* Clock.currentTimeMillis) - 5_000;
    for (const body of corpus.bodies) {
      const base = {
        kind: "message",
        id: body.id,
        scope: body.scope ?? "granted",
        retention: body.maxAgeMs === undefined ? { class: "log" as const } : { class: "cache" as const, maxAgeMs: body.maxAgeMs },
        readAt,
        attribution: { author: { id: "author-1", name: null } },
      };
      yield* mirror.put({ ...base, body: body.body, revision: 1 });
      if (body.changedTo !== undefined) yield* mirror.put({ ...base, body: body.changedTo, revision: 2 });
      if (body.invalidated === true) yield* mirror.invalidate("message", body.id);
    }
  });

const answered = (mirror: Mirror, corpus: Corpus) =>
  Effect.gen(function* () {
    const failed: number[] = [];
    const read = new Set<string>();
    for (const [position, expected] of corpus.queries.entries()) {
      read.add(yield* Effect.match(mirror.active, { onFailure: (error) => error._tag, onSuccess: ({ slot }) => slot }));
      const outcome = yield* Effect.match(search({ query: expected.query, accounts: [{ account: "a", scopes: ["granted"], mirror }] }), {
        onFailure: (error) => ({ error: error._tag }),
        onSuccess: (page) => ({ hits: page.hits.map(({ id, match }) => ({ id, match: [...match] })) }),
      });
      const wanted = "error" in expected ? { error: expected.error } : { hits: expected.hits };
      if (JSON.stringify(outcome) !== JSON.stringify(wanted)) failed.push(position);
    }
    return { total: corpus.queries.length, failed, slots: [...read] };
  });

const reported = (step: Step, sql: SqlClient.SqlClient, mirror: Mirror | undefined, extra: object) =>
  Effect.gen(function* () {
    const unicode = yield* Unicode;
    const [counted] = yield* sql<object>`SELECT (SELECT count(*) FROM entity WHERE removed_at IS NULL) AS entities, (SELECT count(*) FROM search_text_a) AS textsA, (SELECT count(*) FROM search_text_b) AS textsB, (SELECT count(*) FROM search_dirty_a) AS dirtyA, (SELECT count(*) FROM search_dirty_b) AS dirtyB`;
    const digests = Object.fromEntries(yield* Effect.forEach(slots, (slot) => Effect.map(slotDigest(sql, slot), (digest) => [slot, digest] as const)));
    const active =
      mirror === undefined
        ? null
        : yield* Effect.match(mirror.active, { onFailure: (error) => ({ unavailable: error._tag === "SearchUnavailable" ? error.reason : error._tag }), onSuccess: (generation) => generation });
    yield* emit({ name: "search", step, info: unicode.info, loaded: versionsOf(unicode), active, generations: yield* generationRows(sql), counts: counted, digests, ...extra });
  });

const withMirror = <E>(store: string, generation: "fresh" | "retained", options: Partial<MirrorOptions>, use: (sql: SqlClient.SqlClient, mirror: Mirror, settled: string) => Effect.Effect<void, E, Unicode>) =>
  Effect.scoped(
    Effect.gen(function* () {
      const { sql, mirror } = yield* openMirror(yield* storeAt(store, generation), options);
      yield* use(sql, mirror, yield* mirror.settled);
    }),
  );

const stepOf = (step: Step, corpus: Corpus, store: string, halt: string | undefined) => {
  switch (step) {
    case "populate":
      return withMirror(store, "fresh", {}, (sql, mirror, settled) => Effect.andThen(populated(mirror, corpus), reported(step, sql, mirror, { settled })));
    case "check":
      return withMirror(store, "retained", {}, (sql, mirror, settled) => Effect.flatMap(answered(mirror, corpus), (answers) => reported(step, sql, mirror, { settled, corpus: answers })));
    case "age-generation":
      return Effect.scoped(
        Effect.gen(function* () {
          const sql = yield* opened(store);
          yield* sql`UPDATE search_generation SET data = '79.0' WHERE state = 'validated'`;
          yield* reported(step, sql, undefined, {});
        }),
      );
    case "rebuild":
      return withMirror(store, "retained", { atCommitPoint: (point) => (point === halt ? halted(point) : Effect.void) }, (sql, mirror, settled) => reported(step, sql, mirror, { settled, halting: null }));
    case "fail-validation":
      return withMirror(store, "retained", { atCommitPoint: drift }, (sql, mirror, settled) => reported(step, sql, mirror, { settled }));
    case "restart-check":
      return Effect.gen(function* () {
        const found = yield* Effect.scoped(Effect.flatMap(opened(store), generationRows));
        yield* withMirror(store, "retained", {}, (sql, mirror, settled) => Effect.flatMap(answered(mirror, corpus), (answers) => reported(step, sql, mirror, { settled, found, corpus: answers })));
      });
  }
};

export const probeSearch = Command.make(
  "search",
  { fixtures: Argument.String("fixtures"), store: Argument.String("store"), step: Argument.Literals("step", steps), halt: Flag.String("halt").pipe(Flag.optional) },
  ({ fixtures, store, step, halt }) =>
    Effect.flatMap(loadCorpus(fixtures), (corpus) => stepOf(step, corpus, store, Option.getOrUndefined(halt))).pipe(
      Effect.provide(Layer.mergeAll(carrierInstalled, unicodeInstalled, Reactivity.layer)),
      Effect.tapError((error) =>
        error instanceof UnicodeUnavailable || error instanceof CarrierUnavailable ? emit({ name: "search", step, unavailable: { tag: error._tag, reason: error.reason, path: error.path } }) : emit({ name: "search", step, error: String(error) }),
      ),
    ),
);

import fs from "node:fs/promises";
import { RouteObservation, type RoutePhase } from "@ownmcp.dev/contracts/tailscale";
import { DateTime, Effect, Option, Schema, Semaphore } from "effect";
import { isAbsent, replaceFile } from "../../staged-file.ts";

const Port = Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 65_535 }));

const Saved = Schema.Struct({
  on: Schema.Boolean,
  observation: Schema.optionalKey(RouteObservation),
  mappedPort: Schema.NullOr(Port),
  endsSignIns: Schema.Boolean,
});

export type Saved = typeof Saved.Type;

const Stored = Schema.fromJsonString(Saved);

const nothing: Saved = { on: false, mappedPort: null, endsSignIns: false };

const unread: Saved = { ...nothing, endsSignIns: true };

const loaded = (file: string) =>
  Effect.tryPromise({ try: () => fs.readFile(file, "utf8"), catch: (cause): "absent" | "unread" => (isAbsent(cause) ? "absent" : "unread") }).pipe(
    Effect.flatMap((text) => Effect.mapError(Schema.decodeEffect(Stored)(text), () => "unread" as const)),
    Effect.catch((reason) => (reason === "absent" ? Effect.succeed(nothing) : Effect.as(Effect.logWarning(`The saved switch of the private network route in ${file} cannot be read, so the route stays off and the sign-ins of its assistants end.`), unread))),
  );

export const savedIn = (file: string) =>
  Effect.gen(function* () {
    let held = yield* loaded(file);
    let savedOn = held.on;
    const writing = Semaphore.makeUnsafe(1);
    const change = (fields: Partial<Saved>) =>
      writing.withPermit(
        Effect.uninterruptible(
          Effect.gen(function* () {
            const next = { ...held, ...fields };
            yield* Effect.flatMap(Schema.encodeEffect(Stored)(next), (text) => replaceFile(file, text));
            held = next;
            savedOn = next.on;
          }),
        ),
      );
    const noted = (phase: RoutePhase, outcome: RouteObservation["outcome"], fields: Partial<Saved> = {}) =>
      Effect.gen(function* () {
        const last = held.observation;
        if (last?.phase === phase && last.outcome === outcome && Object.keys(fields).length === 0) return;
        const observation: RouteObservation = { task: "tailscale route", route: "private_network", destination: "Tailscale HTTPS on this device", phase, outcome, at: yield* DateTime.now };
        const saved = yield* Effect.option(change({ ...fields, observation }));
        if (Option.isSome(saved)) return;
        held = { ...held, ...fields, observation };
        yield* Effect.logWarning(`The state of the private network route in ${file} cannot be saved, so the next start may miss the latest one.`);
      });
    const off = Effect.gen(function* () {
      if (Option.isSome(yield* Effect.option(change({ on: false })))) return;
      held = { ...held, on: false };
      yield* Effect.logWarning(`The switch-off of the private network route in ${file} cannot be saved, so the route opens again if the engine starts before it can.`);
    });
    const isUnsaved = () => held.on !== savedOn;
    const savedAgain = Effect.suspend(() => (isUnsaved() ? Effect.ignore(change({})) : Effect.void));
    return { current: () => held, isUnsaved, change, off, savedAgain, noted };
  });

import { Duration, Effect, Fiber, Option, Queue } from "effect";
import { type Observed, firstOf } from "../apps/engine/test/bridge/harness.ts";
import { stopped } from "./bridge-conformance-calls.ts";
import { apart, type Asked, isObject, isSoon, judged, lateAfter, type NamedProbe } from "./bridge-conformance-files.ts";
import { withinTurns } from "./bridge-conformance-time.ts";

const outageTime = Duration.seconds(1);

const shown = (seen: Observed) => {
  if (!("json" in seen)) return seen.malformed;
  return isObject(seen.json) ? String(seen.json["state"] ?? seen.json["_tag"]) : JSON.stringify(seen.json);
};

const stateAfter = (taking: Effect.Effect<Observed>, longest: Duration.Duration) => Effect.map(withinTurns(taking, longest), Option.match({ onNone: () => "nothing", onSome: shown }));

const closed = (asked: Asked) =>
  Effect.gen(function* () {
    const late = yield* stopped(asked, "an end before the next connection");
    yield* isSoon(() => asked.stage.open() === 0, asked.longest);
    return late;
  });

const withoutConfirmations = "the service counts no confirmation, so the check cannot see an early one";

const confirmsLater = (asked: Asked) =>
  Effect.gen(function* () {
    const { engine, stage, sample, longest } = asked;
    const { chat, person, one } = sample;
    const when = "a message that waits for the connection";
    const late = yield* closed(asked);
    if (late.length > 0) return judged(late);
    const before = stage.count("confirmations");
    const sending = yield* apart(stage.play({ _tag: "MessageSent", message: { chat, id: one.id, at: one.at, from: person, mine: false, text: "An invented text that waits" } }));
    const connected = yield* withinTurns(engine.connect, longest);
    const early = stage.count("confirmations") - before;
    if (Option.isNone(connected)) return judged([`${when}: connect did not end within ${Duration.toSeconds(longest)} s`]);
    if (connected.value !== undefined) return judged([`${when}: connect ended with ${JSON.stringify(connected.value)}`]);
    if (early > 0) return judged([`${when}: the bridge confirmed ${early} times before connect had returned, and only 0 is right`]);
    if (Option.isNone(yield* withinTurns(Fiber.join(sending), longest))) return judged([`${when}: the bridge did not take it, ${lateAfter(longest)}`]);
    return judged([], stage.count("confirmations") === before ? [withoutConfirmations] : []);
  }).pipe(Effect.scoped);

const reportsAnOutage = (asked: Asked) =>
  Effect.gen(function* () {
    const { engine, stage, longest } = asked;
    const when = "connect while the provider is away";
    const late = yield* closed(asked);
    if (late.length > 0) return judged(late);
    yield* Queue.clear(engine.events);
    yield* stage.play({ _tag: "ConnectionLost" });
    const connecting = yield* apart(engine.connect);
    const hasReturned = yield* isSoon(() => connecting.pollUnsafe() !== undefined, outageTime);
    if (hasReturned && (yield* Fiber.join(connecting)) !== undefined) return judged([], ["connect fails while the provider is away"]);
    const first = hasReturned ? yield* stateAfter(Queue.take(engine.events), outageTime) : "disconnected";
    if (first !== "disconnected") return judged([`${when}: connect returned, and the bridge reported ${first}, and only disconnected is right`]);
    yield* withinTurns(stage.play({ _tag: "ConnectionBack" }), longest);
    const next = yield* stateAfter(firstOf(engine), longest);
    return judged(next === "ready" ? [] : [`${when}: the bridge reported ${next} once the provider was back, and only ready is right`]);
  }).pipe(Effect.scoped);

export const connectProbes: ReadonlyArray<NamedProbe> = [
  { name: "confirmation-after-connect", brings: "MessageCreated", probe: confirmsLater },
  { name: "connect-while-the-provider-is-away", probe: reportsAnOutage },
];

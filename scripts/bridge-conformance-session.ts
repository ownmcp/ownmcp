import { Duration, Effect, Fiber, Option, Queue } from "effect";
import type { Observed } from "../apps/engine/test/bridge/harness.ts";
import type { Happening } from "../fixtures/chat/happening.ts";
import { type Call, hasAnswered, namedCalls, stopped, withPatience } from "./bridge-conformance-calls.ts";
import { apart, type Asked, isObject, isSoon, judged, type Judged, lateAfter, type NamedProbe } from "./bridge-conformance-files.ts";
import { turnsOf, withinTurns } from "../fixtures/chat/time.ts";

const stateIn = (seen: Observed) => ("json" in seen && isObject(seen.json) && seen.json["_tag"] === "Health" ? String(seen.json["state"]) : undefined);

const nextState = ({ engine }: Asked) =>
  Effect.gen(function* () {
    for (;;) {
      const state = stateIn(yield* Queue.take(engine.events));
      if (state !== undefined && state !== "disconnected") return state;
    }
  });

const signedOut = (asked: Asked) =>
  Effect.gen(function* () {
    while ((yield* nextState(asked)) !== "signed_out");
  });

const refusesBefore = (name: string) => `the bridge refuses this ${name} before the token ends`;

const withoutARenewal = "the bridge asked for no renewal after TokenEnds";

const tokenEnds = ({ stage, longest }: Asked, answer: Extract<Happening, { readonly _tag: "TokenEnds" }>["answer"], more: { readonly unsaid?: true } = {}) =>
  Effect.map(withinTurns(stage.play({ _tag: "TokenEnds", next: "token-2", answer, ...more }), longest), (taken) => (Option.isSome(taken) ? [] : [`the bridge did not take TokenEnds within ${Duration.toSeconds(longest)} s`]));

const seesTheRefusal = ({ name, prepare = () => Effect.void, ask }: Call) => (asked: Asked) =>
  Effect.gen(function* () {
    const { stage, longest } = asked;
    yield* prepare(asked);
    if (!hasAnswered(yield* withPatience(asked, ask(asked, "write-1")))) return judged([], [refusesBefore(name)]);
    const untaken = yield* tokenEnds(asked, "kept");
    if (untaken.length > 0) return judged(untaken);
    if (stage.count("renewals") === 0) return judged([], [withoutARenewal]);
    if (hasAnswered(yield* withPatience(asked, ask(asked, "write-2")))) return judged([]);
    const isSignedOut = Option.isSome(yield* withinTurns(signedOut(asked), longest));
    const renewals = stage.count("renewals");
    return judged([
      ...(isSignedOut ? [] : [`the provider refused a call with the saved session after a lost renewal, and the bridge did not report signed_out within ${Duration.toSeconds(longest)} s`]),
      ...(renewals === 1 ? [] : [`the bridge renewed ${renewals} times after a lost renewal, and the mark allows no repetition`]),
    ]);
  });

const answersAfter = Duration.millis(300);

const afterARestart = (asked: Asked, when: string) =>
  Effect.gen(function* () {
    const { engine, longest } = asked;
    yield* Queue.clear(engine.events);
    const connected = yield* withinTurns(engine.connect, longest);
    const refusal = Option.getOrElse(connected, () => ({ refused: lateAfter(longest) }));
    const state = refusal === undefined ? Option.getOrElse(yield* withinTurns(nextState(asked), longest), () => "nothing") : JSON.stringify(refusal);
    return state === "ready" ? [] : [`the bridge reported ${state} after ${when}, and only ready with the new token is right`];
  });

const savesAtItsEnd = (asked: Asked) =>
  Effect.gen(function* () {
    const { stage } = asked;
    const when = "an end during a renewal";
    const untaken = yield* tokenEnds(asked, "late");
    if (untaken.length > 0) return judged(untaken);
    if (stage.count("renewals") === 0) return judged([], [withoutARenewal]);
    const stopping = yield* apart(stopped(asked, when));
    yield* Effect.sleep(answersAfter);
    yield* stage.play({ _tag: "RenewalAnswered" });
    const late = yield* Fiber.join(stopping);
    return judged(late.length > 0 ? late : yield* afterARestart(asked, when));
  }).pipe(Effect.scoped);

const wrongRenewals = ({ stage }: Asked, when: string) => (stage.count("renewals") === 1 ? [] : [`${when}: the bridge renewed ${stage.count("renewals")} times, and only 1 is right`]);

const duringARenewal = (probe: (asked: Asked, call: Call) => Effect.Effect<Judged>) => (asked: Asked) =>
  Effect.gen(function* () {
    const call = namedCalls.find(asked.offers);
    if (call === undefined) return judged([], ["capabilities.json names no call of a chat"]);
    const { prepare = () => Effect.void } = call;
    yield* prepare(asked);
    if (!hasAnswered(yield* withPatience(asked, call.ask(asked, "write-1")))) return judged([], [refusesBefore(call.name)]);
    yield* Queue.clear(asked.engine.events);
    const untaken = yield* tokenEnds(asked, "late", { unsaid: true });
    return untaken.length > 0 ? judged(untaken) : yield* probe(asked, call);
  });

const wrongEnds = ({ engine }: Asked, when: string) =>
  Effect.map(Queue.clear(engine.events), (seen) => (seen.some((one) => stateIn(one) === "signed_out") ? [`${when}: the bridge reported signed_out, and the provider gave a new token`] : []));

const answersBoth = (asked: Asked, { ask }: Call) =>
  Effect.gen(function* () {
    const { engine, stage, longest } = asked;
    const when = "two calls at once with an old token";
    const asking = yield* apart(Effect.forEach(["write-2", "write-3"], (id) => withPatience(asked, ask(asked, id)), { concurrency: "unbounded" }));
    yield* isSoon(() => stage.count("renewals") > 0 || asking.pollUnsafe() !== undefined, longest);
    yield* Effect.sleep(answersAfter);
    yield* stage.play({ _tag: "RenewalAnswered" });
    const early = (yield* Fiber.join(asking)).filter(hasAnswered).length;
    const again = yield* Effect.forEach(["write-4", "write-5"].slice(early), (id) => withPatience(asked, ask(asked, id)));
    const answered = early + again.filter(hasAnswered).length;
    if (answered === 2 && stage.count("renewals") === 0) return judged([], [withoutARenewal]);
    yield* Effect.sleep(answersAfter);
    return judged([...(answered === 2 ? [] : [`${when}: ${answered} of them answered, and only 2 is right`]), ...wrongRenewals(asked, when), ...(yield* wrongEnds(asked, when))]);
  }).pipe(Effect.scoped);

const goesOnWithoutItsCall = (asked: Asked, { ask }: Call) =>
  Effect.gen(function* () {
    const { stage, longest } = asked;
    const when = "an interruption of the only call during a renewal";
    const asking = yield* apart(withPatience(asked, ask(asked, "write-2")));
    yield* isSoon(() => stage.count("renewals") > 0 || asking.pollUnsafe() !== undefined, longest);
    if (stage.count("renewals") === 0) return judged([], [withoutARenewal]);
    asking.interruptUnsafe();
    yield* Effect.sleep(answersAfter);
    yield* stage.play({ _tag: "RenewalAnswered" });
    const isAnswered = hasAnswered(yield* withPatience(asked, ask(asked, "write-3"))) || hasAnswered(yield* withPatience(asked, ask(asked, "write-4")));
    yield* turnsOf(asked.resendWatch);
    const problems = [...(isAnswered ? yield* wrongEnds(asked, when) : [`${when}: the next call has no answer with the new token`]), ...wrongRenewals(asked, when), ...(yield* stopped(asked, when))];
    return judged(problems.length > 0 ? problems : yield* afterARestart(asked, when));
  }).pipe(Effect.scoped);

export const sessionProbes: ReadonlyArray<NamedProbe> = [
  { name: "end-during-a-renewal", probe: savesAtItsEnd },
  { name: "two-calls-during-a-renewal", probe: duringARenewal(answersBoth) },
  { name: "interrupted-call-during-a-renewal", probe: duringARenewal(goesOnWithoutItsCall) },
  ...namedCalls.map((call) => ({ name: `refused-session-and-${call.name}`, needs: call.needs, ...(call.files === undefined ? {} : { files: call.files }), probe: seesTheRefusal(call) })),
];

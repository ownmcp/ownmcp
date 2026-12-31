import { isDeepStrictEqual } from "node:util";
import { Cause, type Duration, Effect, Option, Queue, Redacted } from "effect";
import { type Engine, engineWith } from "../apps/engine/test/bridge/harness.ts";
import type { Candidate, Sample } from "../fixtures/chat/case.ts";
import type { Capabilities } from "../packages/bridge-sdk/capabilities.ts";
import { isObject, lateAfter } from "./bridge-conformance-files.ts";
import { limited, turnsOf, withinTurns } from "./bridge-conformance-time.ts";

export const attemptProbe = "address-of-another-attempt";

export const isWithoutAddress = ({ without = [] }: Candidate) => without.includes("returned address");

export const opensApp = ({ signIn }: Capabilities) => signIn.schemes.length > 0;

const late = (longest: Duration.Duration) => (waiting: string) => `${waiting}: ${lateAfter(longest)}`;

const offeredPage = (engine: Engine) =>
  Effect.gen(function* () {
    yield* engine.signIn;
    const step = yield* Effect.raceFirst(Queue.take(engine.steps), engine.signedIn);
    const offered = "json" in step && isObject(step.json) ? step.json : undefined;
    if (offered?.["_tag"] === "Browser" && typeof offered["address"] === "string") return offered["address"];
    return yield* Effect.fail(`signIn in capabilities.json names the scheme of an app, and the sign-in began with ${JSON.stringify(step)}`);
  });

const heldIn = ({ session }: Engine) => [...session].map(([key, bytes]) => [key, Buffer.from(bytes).toString("hex")]);

export const attemptProblems = (candidate: Candidate, route: string, { longest, resendWatch, sample }: { readonly longest: Duration.Duration; readonly resendWatch: Duration.Duration; readonly sample: Sample }): Effect.Effect<ReadonlyArray<string>> => {
  const { bridge, stage: staged } = candidate;
  if (!opensApp(bridge.capabilities) || isWithoutAddress(candidate)) return Effect.succeed([]);
  let last = "the stage did not start";
  const within = <A, E>(asking: Effect.Effect<A, E>, waiting: string): Effect.Effect<A, E | string> =>
    Effect.suspend(() => {
      last = waiting;
      return Effect.flatMap(withinTurns(asking, longest), Option.match({ onNone: () => Effect.fail(late(longest)(waiting)), onSome: Effect.succeed }));
    });
  const run = Effect.gen(function* () {
    const stage = yield* staged({ self: sample.self, starts: "signed out", route });
    const { returned } = stage;
    if (returned === undefined) return ["signIn in capabilities.json names the scheme of an app, and the stage has no returned, so nobody sees whether the bridge takes the address of another attempt"];
    const attempt = <A>(use: (engine: Engine, page: string) => Effect.Effect<A, string>) =>
      Effect.scoped(
        Effect.gen(function* () {
          const engine = yield* engineWith({ ...stage, bridge, account: "account-1", route });
          return yield* use(engine, yield* within(offeredPage(engine), "no page of the sign-in"));
        }),
      );
    const earlier = yield* attempt((_, page) => Effect.succeed(page));
    const other = yield* attempt((engine, page) =>
      Effect.gen(function* () {
        if (page === earlier || returned(page) === returned(earlier)) return ["two attempts open the same page or get the same address, so the bridge cannot tell them apart"];
        const [calls, sent, saved] = [stage.calls(), engine.traffic.asked(), heldIn(engine)];
        yield* engine.answer({ address: Redacted.make(returned(earlier)) });
        const end = yield* within(engine.signedIn, "the sign-in with the address of another attempt did not end");
        yield* turnsOf(resendWatch);
        const asked = Math.max(stage.calls() - calls, engine.traffic.asked() - sent);
        return [
          ...("refused" in end && end.refused === "Unauthenticated" ? [] : [`the address of another attempt ended the sign-in with ${JSON.stringify(end)}, and only Unauthenticated is right`]),
          ...(asked === 0 ? [] : [`the bridge sent ${asked} requests to the service after the address of another attempt, and only 0 is right`]),
          ...(isDeepStrictEqual(heldIn(engine), saved) ? [] : ["the bridge changed the saved session after the address of another attempt"]),
        ];
      }),
    );
    const own = yield* attempt((engine, page) =>
      Effect.gen(function* () {
        yield* engine.answer({ address: Redacted.make(returned(page)) });
        const end = yield* within(engine.signedIn, "the sign-in with its own address did not end");
        return "json" in end ? [] : [`the address of its own attempt ended the sign-in with ${JSON.stringify(end)}, so this probe proves nothing`];
      }),
    );
    return [...other, ...own];
  }).pipe(Effect.scoped, Effect.catch((problem) => Effect.succeed([problem])), Effect.catchCause((cause) => Effect.succeed([Cause.pretty(cause)])));
  return limited(run, longest, (ending) => [`${last}, and the probe ${ending}`]);
};

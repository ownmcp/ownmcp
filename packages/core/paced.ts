import { Effect } from "effect";

export type Step<E = never> = Effect.Effect<void, E> | undefined;

export type Steps<A> = Generator<undefined, A, void>;

export type Paced<A, E = never> = Generator<Step<E>, A, void>;

const longest = 8;

export const asked = function* <A, E>(effect: Effect.Effect<A, E>): Paced<A, E> {
  const answers: Array<A> = [];
  yield Effect.map(effect, (answer) => void answers.push(answer));
  const [answer] = answers;
  return answer as A;
};

export const paced = <A, E>(make: () => Paced<A, E>): Effect.Effect<A, E> =>
  Effect.gen(function* () {
    const steps = make();
    let since = performance.now();
    for (let next = steps.next(); ; next = steps.next()) {
      if (next.done === true) return next.value;
      if (next.value !== undefined) yield* next.value;
      else if (performance.now() - since >= longest) {
        yield* Effect.yieldNow;
        since = performance.now();
      }
    }
  });

export const inSteps = <A>(make: () => Steps<A>): Effect.Effect<A> => paced<A, never>(make);

export const atOnce = <A>(steps: Steps<A>): A => {
  for (;;) {
    const next = steps.next();
    if (next.done === true) return next.value;
  }
};

export const makeBeat = (every: number) => {
  let count = 0;
  return () => (count = (count + 1) % every) === 0;
};

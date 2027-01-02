import { Context, Effect, type Scope } from "effect";

export interface Call {
  readonly number: number;
  readonly hints: Set<string>;
  holders: number;
}

export const ArrivedCall = Context.Reference<Call | undefined>("ownmcp/core/ArrivedCall", { defaultValue: () => undefined });

const counted = { calls: 0, open: 0 };
const numbers = new Map<string, number>();

const held = (call: Call) => {
  if (call.holders === 0) counted.open += 1;
  call.holders += 1;
  return call;
};

const left = (call: Call) => {
  call.holders -= 1;
  if (call.holders > 0) return;
  for (const hint of call.hints) if (numbers.get(hint) === Infinity) numbers.set(hint, counted.calls);
  counted.open -= 1;
  if (counted.open === 0) numbers.clear();
};

const next = (): Call => ({ number: (counted.calls += 1), hints: new Set(), holders: 0 });

export const arrival = () => {
  const call = held(next());
  let isOpen = true;
  return {
    call,
    answered: () => {
      if (isOpen) left(call);
      isOpen = false;
    },
  };
};

export type Arrival = ReturnType<typeof arrival>;

export const arriving: Effect.Effect<Call, never, Scope.Scope> = Effect.map(
  Effect.acquireRelease(Effect.sync(arrival), ({ answered }) => Effect.sync(answered)),
  ({ call }) => call,
);

export const calling = <A, E, R>(work: (call: Call) => Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
  Effect.flatMap(ArrivedCall, (current) =>
    Effect.acquireUseRelease(
      Effect.sync(() => held(current ?? next())),
      (call) => Effect.provideService(work(call), ArrivedCall, call),
      (call) => Effect.sync(() => left(call)),
    ),
  );

const eventOf = (attempt: string, scope?: string) => (scope === undefined ? attempt : JSON.stringify([attempt, scope]));

export const arrived = (attempt: string) => void numbers.set(eventOf(attempt), counted.calls);

export const hinted = ({ hints }: Call, attempt: string, scope: string) => {
  const hint = eventOf(attempt, scope);
  if (!numbers.has(hint)) numbers.set(hint, Infinity);
  hints.add(hint);
};

export const cameBefore = ({ number }: Call, attempt: string, hintedScope?: string) => number <= (numbers.get(eventOf(attempt, hintedScope)) ?? 0);

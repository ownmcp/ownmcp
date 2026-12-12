import { Effect } from "effect";

const spin = (ms: number) => {
  const until = performance.now() + ms;
  while (performance.now() < until);
};

const measure = (label: string, wait: () => Promise<unknown>) => async (busy: number) => {
  await Bun.sleep(5);
  spin(busy);
  const began = performance.now();
  await wait();
  return `${label} busy=${busy} early=${(1000 - (performance.now() - began)).toFixed(2)}`;
};

const raw = measure("setTimeout", () => new Promise((resolve) => setTimeout(resolve, 1000)));
const effect = measure("Effect.sleep", () => Effect.runPromise(Effect.sleep("1 second")));
const timeoutOption = measure("timeoutOption", () => Effect.runPromise(Effect.timeoutOption(Effect.never, "1 second")));

for (const busy of [0, 20, 100, 300])
  for (const run of [raw, effect, timeoutOption])
    for (let round = 0; round < 3; round++) console.log(await run(busy));

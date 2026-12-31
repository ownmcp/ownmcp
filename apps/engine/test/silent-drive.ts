import path from "node:path";
import { Effect } from "effect";
import { makeReach, type StartHelper } from "../src/clients/reach.ts";

const noticed = 20;

export const driveAt = (folder: string) => {
  let back: PromiseWithResolvers<void> | undefined;
  const asked: Array<string> = [];
  const startedAfter =
    (startsIn: number): StartHelper =>
    ({ ready, answered }) => {
    const started = Bun.sleep(startsIn).then(ready);
    return {
      ask: (file) => {
        asked.push(file);
        const isThere = !path.relative(folder, file).startsWith("..");
        void started.then(() => (isThere ? back?.promise : undefined)).then(() => answered(file));
      },
      end: () => undefined,
    };
  };
  return {
    asked,
    reach: (wait = 40, startsIn = 0, again = 30_000) => makeReach(startedAfter(startsIn), { wait, freshFor: 0, between: 0, again }),
    stop: Effect.andThen(
      Effect.sync(() => void (back ??= Promise.withResolvers<void>())),
      Effect.sleep(noticed),
    ),
    replace: Effect.sync(() => void (back = undefined)),
    answer: Effect.andThen(
      Effect.sync(() => {
        back?.resolve();
        back = undefined;
      }),
      Effect.sleep(noticed),
    ),
  };
};

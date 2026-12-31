import path from "node:path";
import { Effect } from "effect";
import { makeReach, type StartHelper } from "../src/clients/reach.ts";

const noticed = 20;

export const driveAt = (folder: string) => {
  let back: PromiseWithResolvers<void> | undefined;
  const asked: Array<string> = [];
  const start: StartHelper = ({ ready, answered }) => {
    ready();
    return {
      ask: (file) => {
        asked.push(file);
        const isThere = !path.relative(folder, file).startsWith("..");
        void Promise.resolve(isThere ? back?.promise : undefined).then(() => answered(file));
      },
      end: () => undefined,
    };
  };
  return {
    asked,
    reach: (wait = 40) => makeReach(start, { wait, freshFor: 0 }),
    stop: Effect.andThen(
      Effect.sync(() => void (back ??= Promise.withResolvers<void>())),
      Effect.sleep(noticed),
    ),
    answer: Effect.andThen(
      Effect.sync(() => {
        back?.resolve();
        back = undefined;
      }),
      Effect.sleep(noticed),
    ),
  };
};

import path from "node:path";
import { Effect } from "effect";
import { type Ask, makeReach } from "../src/clients/reach.ts";

const noticed = 20;

export const driveAt = (folder: string) => {
  let back: PromiseWithResolvers<void> | undefined;
  const asked: ReadonlyArray<string>[] = [];
  const ask: Ask = async (paths, answered) => {
    asked.push(paths);
    await Promise.all(
      paths.map(async (file) => {
        if (!path.relative(folder, file).startsWith("..")) await back?.promise;
        answered(file);
      }),
    );
  };
  return {
    asked,
    reach: (wait = 40) => makeReach(ask, { wait, freshFor: 0 }),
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

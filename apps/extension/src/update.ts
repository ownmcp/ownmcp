import { Duration, Effect, type Fiber } from "effect";
import type { Browser } from "./browser.ts";

export const quietBeforeReload = Duration.seconds(5);

export type Update = {
  readonly enter: () => void;
  readonly leave: () => void;
};

export const openUpdate = (browser: Browser, closeOwnTabs: Effect.Effect<void>, run: (effect: Effect.Effect<void>) => Fiber.Fiber<void>): Update => {
  let busy = 0;
  let isPending = false;
  let reload: Fiber.Fiber<void> | undefined;
  const reloadOnceQuiet = () => {
    reload?.interruptUnsafe();
    if (!isPending || busy > 0) return;
    reload = run(Effect.sleep(quietBeforeReload).pipe(Effect.andThen(closeOwnTabs), Effect.andThen(Effect.sync(() => browser.runtime.reload()))));
  };
  browser.runtime.onUpdateAvailable.addListener(() => {
    isPending = true;
    reloadOnceQuiet();
  });
  return {
    enter: () => {
      busy += 1;
      reloadOnceQuiet();
    },
    leave: () => {
      busy -= 1;
      reloadOnceQuiet();
    },
  };
};

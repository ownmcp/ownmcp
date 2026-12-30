import { Effect } from "effect";
import type { Browser } from "./browser.ts";

export type Update = {
  readonly enter: () => void;
  readonly leave: () => void;
};

export const openUpdate = (browser: Browser, closeOwnTabs: Effect.Effect<void>, run: (effect: Effect.Effect<void>) => void): Update => {
  let busy = 0;
  let isPending = false;
  const reloadOnceFree = () => {
    if (isPending && busy === 0) run(Effect.map(closeOwnTabs, () => (busy === 0 ? browser.runtime.reload() : undefined)));
  };
  browser.runtime.onUpdateAvailable.addListener(() => {
    isPending = true;
    reloadOnceFree();
  });
  return {
    enter: () => {
      busy += 1;
    },
    leave: () => {
      busy -= 1;
      reloadOnceFree();
    },
  };
};

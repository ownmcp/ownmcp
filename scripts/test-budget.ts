import { plugin } from "bun";
import { setDefaultTimeout } from "bun:test";
import { realpathSync } from "node:fs";

const testBudgetMs = 60_000;

plugin({
  name: "test budget",
  setup: (build) => {
    build.onLoad({ filter: /\.test\.ts$/ }, async ({ path }) => {
      if (path === Bun.main || realpathSync.native(path) === Bun.main) setDefaultTimeout(testBudgetMs);
      return { contents: await Bun.file(path).text(), loader: "ts" };
    });
  },
});

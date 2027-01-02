import { expect, test } from "bun:test";
import { limitsAbove, standardLimits } from "./limits.ts";

const released = {
  classes: { read: { window: "utcDay", recommended: 500, maximum: 2_000 }, message: { window: "utcWeek", recommended: 20, maximum: 50, apartSeconds: 30 } },
  routes: { api: { perMinute: 30 } },
  accountPerDay: 2_000,
} as const;

test("a private version may lower each limit of the public one, and raises none", () => {
  const { classes } = released;
  const { message } = classes;
  const above = (changed: Partial<Parameters<typeof limitsAbove>[0]>) => limitsAbove({ ...released, ...changed }, released).map((at) => at.join("."));
  expect([
    above({}),
    above({ classes: { read: { ...classes.read, maximum: 1 }, message: { ...message, recommended: 1, apartSeconds: 60 } }, routes: { api: { perMinute: 1 } }, accountPerDay: 1 }),
    above({ classes: { message: { ...message, maximum: 51 } } }),
    above({ classes: { message: { ...message, recommended: 21 } } }),
    above({ classes: { message: { ...message, window: "utcDay" } } }),
    above({ classes: { message: { ...message, apartSeconds: 29 } } }),
    above({ routes: { api: { perMinute: 31 } } }),
    above({ accountPerDay: 2_001 }),
  ]).toEqual([[], [], ["classes.message"], ["classes.message"], ["classes.message"], ["classes.message"], ["routes.api"], ["accountPerDay"]]);
});

test("what the public version does not name gets the limits of a new integration, and no class of its own", () => {
  const change = { window: "utcDay", recommended: 20, maximum: 50 } as const;
  const added = (classes: Parameters<typeof limitsAbove>[0]["classes"], perMinute: number) => limitsAbove({ classes, routes: { page: { perMinute } }, accountPerDay: 1 }, released).map((at) => at.join("."));
  expect([limitsAbove(standardLimits), limitsAbove(released).map((at) => at.join(".")), added({ change }, 20), added({ change: { ...change, maximum: 51 }, more: change }, 21)]).toEqual([
    [],
    ["classes.read", "classes.message", "routes.api", "accountPerDay"],
    [],
    ["classes.change", "classes.more", "routes.page"],
  ]);
});

import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { Result } from "effect";
import { type RecipeDocument, validateRecipe } from "./document.ts";
import { limitsAbove, standardLimits } from "./limits.ts";

const released = Result.getOrThrow(validateRecipe(readFileSync(new URL("../../fixtures/site/recipe/recipe.json", import.meta.url)))).document;

const { limits, operations } = released;

const operationOf = (id: string) => {
  const operation = operations[id];
  if (operation === undefined) throw new Error(`The test site has no ${id}.`);
  return operation;
};

const [session, search, send] = ["session", "findConversation", "sendMessage"].map(operationOf) as [ReturnType<typeof operationOf>, ReturnType<typeof operationOf>, ReturnType<typeof operationOf>];

const above = (changed: Partial<RecipeDocument>, than: RecipeDocument | undefined = released) => limitsAbove({ ...released, ...changed }, than).map((at) => at.join("."));

test("a private version may lower each limit of the public one, and raises none", () => {
  const message = { ...limits.classes["message"], window: "utcWeek", recommended: 20, maximum: 50, apartSeconds: 30 } as const;
  const bound: RecipeDocument = { ...released, limits: { ...limits, classes: { ...limits.classes, message } } };
  const changed = (next: Partial<RecipeDocument["limits"]>) => above({ limits: { ...bound.limits, ...next } }, bound);
  const withMessage = (next: object) => changed({ classes: { message: { ...message, ...next } } });
  expect([
    changed({}),
    changed({ classes: { message: { ...message, recommended: 1, maximum: 1, apartSeconds: 60 } }, routes: { api: { perMinute: 1 } }, accountPerDay: 1 }),
    withMessage({ maximum: 51 }),
    withMessage({ recommended: 21 }),
    withMessage({ window: "utcDay" }),
    withMessage({ apartSeconds: 29 }),
    changed({ routes: { api: { perMinute: 31 } } }),
    changed({ accountPerDay: 2_001 }),
  ]).toEqual([[], [], ...Array.from({ length: 4 }, () => ["limits.classes.message"]), ["limits.routes.api"], ["limits.accountPerDay"]]);
});

test("what the public version does not name gets the limits of a new integration, and no class of its own", () => {
  const change = { window: "utcDay", recommended: 20, maximum: 50 } as const;
  const added = (classes: RecipeDocument["limits"]["classes"], perMinute: number) => above({ limits: { classes, routes: { page: { perMinute } }, accountPerDay: 1 } });
  expect([added({ change }, 20), added({ change: { ...change, maximum: 51 }, more: change }, 21), limitsAbove({ ...released, operations: { session }, limits: standardLimits })]).toEqual([[], ["limits.classes.change", "limits.classes.more", "limits.routes.page"], []]);
});

test("a request that the public version has too keeps its class, weight and route, whatever its name, its fields and its effect are called", () => {
  const sending = (changed: object, id = "sendMessage") => above({ operations: { [id]: { ...send, ...changed } } });
  expect([
    sending({}),
    sending({ weight: send.weight + 1 }, "renamed"),
    sending({ class: "read" }),
    sending({ class: "read", effect: "read" }, "renamed"),
    sending({ class: "read", path: send.path.replaceAll(/\{[^}]*\}/gu, "{other}") }, "renamed"),
    sending({ route: "other" }),
    above({ operations: { sendMessage: { ...send, weight: 1 } } }, { ...released, operations: { ...operations, sendMessage: { ...send, weight: 2 } } }),
    above({ operations: { sendMessage: send } }, { ...released, operations: { ...operations, sendMessage: { ...send, furtherClasses: ["read"] } } }),
  ]).toEqual([[], [], ["operations.sendMessage"], ["operations.renamed"], ["operations.renamed"], ["operations.sendMessage"], ["operations.sendMessage"], ["operations.sendMessage"]]);
});

test("a new request that changes something is charged to no class that only reads", () => {
  const adding = (changed: object, than?: RecipeDocument) => limitsAbove({ ...released, operations: { added: { ...send, path: "/api/new", ...changed } }, limits: than === undefined ? standardLimits : limits }, than).map((at) => at.join("."));
  expect([adding({ class: "message" }, released), adding({ class: "read" }, released), adding({ class: "change" }), adding({ class: "read" }), adding({ ...search, path: "/api/new" }, released)]).toEqual([[], ["operations.added"], [], ["operations.added"], []]);
});

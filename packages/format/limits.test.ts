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

const above = (changed: Partial<RecipeDocument>, than: RecipeDocument | undefined = released) => limitsAbove({ ...released, ...changed }, than).map(({ at }) => at.join("."));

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
    sending({ class: "change", origin: `${send.origin}/` }, "renamed"),
    sending({ class: "change", path: send.path.replace("messages", "%6Dessages").replace("api", "%61pi") }, "renamed"),
    sending({ class: "change", path: send.path.replace("api", "{other}") }, "renamed"),
    sending({ route: "other" }),
    above({ operations: { sendMessage: { ...send, weight: 1 } } }, { ...released, operations: { ...operations, sendMessage: { ...send, weight: 2 } } }),
    above({ operations: { renamed: { ...send, weight: 1, request: { ...send.request, body: { kind: "json", value: "other" } } } } }, { ...released, operations: { ...operations, sendMessage: { ...send, weight: 2 } } }),
    above({ operations: { sendMessage: send } }, { ...released, operations: { ...operations, sendMessage: { ...send, furtherClasses: ["read"] } } }),
  ]).toEqual([[], [], ["operations.sendMessage"], ["operations.renamed"], ["operations.renamed"], ["operations.renamed"], ["operations.renamed"], ["operations.renamed"], ["operations.sendMessage"], ["operations.sendMessage"], ["operations.renamed"], ["operations.sendMessage"]]);
});

test("a new request that can change something is charged to no class that only reads, also when it calls itself reading, and a page may read on", () => {
  const press: NonNullable<RecipeDocument["presses"]>[string] = { origin: send.origin, path: "/new", input: {}, language: "en", effect: "read", open: [{ select: "button" }], class: "read", weight: 1, route: "api" };
  const page = { origin: send.origin, path: "/new", input: {}, page: { regions: { main: { select: "main", characters: 100 } } }, class: "read", weight: 1, route: "api" } as const;
  const adding = (added: Partial<RecipeDocument>, than?: RecipeDocument) => limitsAbove({ ...released, operations: {}, limits: than === undefined ? standardLimits : limits, ...added }, than).map(({ at, why }) => [at.join("."), why]);
  const asking = (changed: object, than?: RecipeDocument) => adding({ operations: { added: { ...send, path: "/api/new", ...changed } } }, than);
  const refused = [["operations.added", "changes"]];
  expect({
    toPublic: [asking({ class: "message" }, released), asking({ class: "read" }, released), asking({ class: "read", effect: "read" }, released), asking({ ...search, path: "/api/new" }, released), asking({ ...session, path: "/api/new" }, released)],
    sameAddress: [adding({ operations: { renamed: search } }, released), asking({ ...search, request: { ...search.request, body: { kind: "json", value: { with: "{with}", send: true } } }, path: search.path }, released), asking({ ...search, class: "message", path: search.path, request: { body: { kind: "json", value: "other" } } }, released)],
    toNew: [asking({ class: "change" }), asking({ class: "read", effect: "read" }), asking({ ...session, path: "/api/new" })],
    presses: [adding({ presses: { added: press } }), adding({ presses: { added: { ...press, class: "change" } } })],
    pages: adding({ pages: { added: { ...page, page: { ...page.page, press: "button" } } } }),
  }).toEqual({ toPublic: [[], refused, refused, refused, []], sameAddress: [[], refused, []], toNew: [[], refused, []], presses: [[["presses.added", "changes"]], []], pages: [] });
});

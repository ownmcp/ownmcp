import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { Result } from "effect";
import { mayChange, type RecipeDocument, validateRecipe } from "./document.ts";
import { canMeet, chargeFor, changingChecks, type ChargedPart, limitsAbove, standardLimits } from "./limits.ts";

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
    sameAddress: [adding({ operations: { renamed: search } }, released), asking({ ...search, request: { ...search.request, body: { kind: "json", value: { with: "{with}", send: true } } }, path: search.path }, released), asking({ ...search, class: "message", furtherClasses: ["read"], path: search.path, request: { body: { kind: "json", value: "other" } } }, released)],
    toNew: [asking({ class: "change" }), asking({ class: "read", effect: "read" }), asking({ ...session, path: "/api/new" })],
    presses: [adding({ presses: { added: press } }), adding({ presses: { added: { ...press, class: "change" } } })],
    pages: adding({ pages: { added: { ...page, page: { ...page.page, press: "button" } } } }),
  }).toEqual({ toPublic: [[], refused, refused, refused, []], sameAddress: [[], refused, []], toNew: [[], refused, []], presses: [[["presses.added", "changes"]], []], pages: [] });
});

test("a request that can reach addresses of the public version costs what each of them costs, and runs on the slowest of their routes", () => {
  const read = operationOf("readReceipt");
  const day = (maximum: number) => ({ window: "utcDay", recommended: maximum, maximum }) as const;
  const page = { origin: read.origin, path: "/in/{person}/", input: {}, page: { regions: { main: { select: "main", characters: 100 } } }, class: "profile", weight: 2, route: "pages" } as const;
  const than: RecipeDocument = {
    ...released,
    limits: { ...limits, classes: { ...limits.classes, receipts: day(3), profile: day(50) }, routes: { ...limits.routes, pages: { perMinute: 5 } } },
    operations: { session, getConversation: operationOf("getConversation"), readReceipt: { ...read, class: "receipts", route: "api" }, readBadge: { ...read, path: "/api/badges/{id}", class: "profile", route: "pages" } },
    pages: { person: page },
  };
  const why = (added: Partial<RecipeDocument>) => limitsAbove({ ...than, operations: {}, pages: {}, ...added }, than).map((found) => found.why);
  const reading = (changed: object) => why({ operations: { added: { ...read, request: { ...read.request, query: [{ name: "view", value: "all" }] }, ...changed } } });
  const visiting = (changed: object) => why({ pages: { added: { ...page, path: "/{area}/{person}", ...changed } } });
  const wide = { path: "/api/{kind}/{id}", class: "receipts", furtherClasses: ["profile", "read"], route: "pages" };
  const press: NonNullable<RecipeDocument["presses"]>[string] = { origin: read.origin, path: page.path, input: {}, language: "en", effect: "write", open: [{ select: "button" }], class: "change", weight: 2, route: "pages" };
  expect({
    oneAddress: [reading({ class: "receipts" }), reading({ class: "read" }), reading({ class: "read", furtherClasses: ["receipts"] })],
    each: [reading(wide), reading({ ...wide, furtherClasses: ["profile"] }), reading({ ...wide, class: "read", furtherClasses: ["profile"] }), reading({ ...wide, route: "api" })],
    pages: [visiting({}), visiting({ class: "read" }), visiting({ weight: 1 }), why({ operations: { added: { ...read, path: page.path, class: "read" } } })],
    presses: [why({ presses: { added: press } }), why({ presses: { added: { ...press, furtherClasses: ["profile"] } } })],
    fixed: reading({ path: "/api/{kind}/new", class: "read", route: "api" }),
    partly: reading({ path: "/api/rec{kind}/{id}", class: "read" }),
  }).toEqual({ oneAddress: [[], ["more"], []], each: [[], ["more"], ["more"], ["more"]], pages: [[], ["more"], ["more"], ["more"]], presses: [["more"], []], fixed: ["more"], partly: ["more"] });
});

test("a new request that can change something may always count as a change within the usual limit, also if the public version only reads in that class", () => {
  const change = { window: "utcDay", recommended: 20, maximum: 50 } as const;
  const adding = (publicLimit: typeof change | { window: "utcDay"; recommended: number; maximum: number }, ownLimit = publicLimit) => {
    const than: RecipeDocument = { ...released, limits: { ...standardLimits, classes: { ...standardLimits.classes, change: publicLimit } }, operations: { session, search: { ...search, class: "change" } } };
    return limitsAbove({ ...than, limits: { ...than.limits, classes: { ...than.limits.classes, change: ownLimit } }, operations: { added: { ...send, path: "/api/new", class: "change" } } }, than).map(({ why }) => why);
  };
  const wide = { ...change, maximum: 1_000 };
  expect({ usual: adding(change), wide: adding(wide), lowered: adding(wide, change) }).toEqual({ usual: [], wide: ["changes"], lowered: [] });
});

test.each([
  ["an empty segment", "/api//receipts/{id}"],
  ["an encoded slash", "/api%2Freceipts/{id}"],
  ["an encoded backslash", "/api%5Creceipts/{id}"],
  ["capital letters", "/api/Receipts/{id}"],
  ["a parameter of a segment", "/api/receipts;v=1/{id}"],
  ["an encoded letter", "/api/%72eceipts/{id}"],
])("an address of the public version written with %s costs the same, and a switched off request stays the same one", (_, path) => {
  const read = operationOf("readReceipt");
  const than: RecipeDocument = { ...released, limits: { ...limits, classes: { ...limits.classes, receipts: { window: "utcDay", recommended: 3, maximum: 3 } } }, operations: { session, readReceipt: { ...read, class: "receipts" } } };
  const why = (name: string) => limitsAbove({ ...than, operations: { added: { ...read, path, class: name } } }, than).map((found) => found.why);
  expect({ cheap: why("read"), paid: why("receipts"), isSame: canMeet(["POST", read.origin, path], ["POST", read.origin, read.path]) }).toEqual({ cheap: ["more"], paid: [], isSame: true });
});

test("a request that the public version counts as a change stays one, also as a GET and behind a wider address, and the same text at a free address is another request", () => {
  const vote = { ...operationOf("readReceipt"), path: "/vote/{id}", class: "message", route: "send" };
  const than: RecipeDocument = { ...released, operations: { session, sendMessage: send, vote: { ...vote, effect: "write" } } };
  const why = (changed: object, id = "vote") => limitsAbove({ ...than, operations: { [id]: { ...vote, ...changed } } }, than).map((found) => found.why);
  const posting = (changed: object) => limitsAbove({ ...released, operations: { added: { ...search, ...changed } } }, released).map((found) => found.why);
  expect({
    vote: [why({ effect: "write" }), why({}), why({}, "renamed"), why({ path: "/{kind}/{id}" }), why({ path: "/{kind}/{id}", effect: "write" })],
    post: [posting({}), posting({ path: "/api/conversations/{with}" }), posting({ path: "/api/conversations/{with}", class: "message", furtherClasses: ["read"] })],
  }).toEqual({ vote: [[], ["writes"], ["writes"], ["writes"], []], post: [[], ["changes"], []] });
});

test("behind a sign-in check of its own that is no GET, each request counts as a change and each tool is one that changes something", () => {
  const origin = "https://second.example";
  const posted = { ...session, method: "POST" } as const;
  const elsewhere = { ...operationOf("readReceipt"), origin, class: "read" };
  const charged = (added: object) => Object.fromEntries(Object.entries({ ...operations, ...added }).map(([id, operation]) => [id, { ...operation, furtherClasses: ["message"] as const }]));
  const own: RecipeDocument = { ...released, operations: { ...operations, session: posted } };
  const second: RecipeDocument = { ...released, auth: { ...released.auth, origins: { [origin]: { probe: "other" } } }, operations: { ...operations, other: { ...posted, origin }, elsewhere }, tools: { ...released.tools, elsewhere: { description: "Reads elsewhere.", task: { kind: "single", operation: "elsewhere" } } } };
  const compiled = Result.getOrThrow(validateRecipe(new TextEncoder().encode(JSON.stringify(released))));
  const changing = (document: RecipeDocument, than?: RecipeDocument) => Object.entries(document.tools).flatMap(([name, tool]) => (["whoami", "read_receipt", "elsewhere"].includes(name) && mayChange({ ...compiled, document, isPrivate: true, changingChecks: changingChecks(document, than) }, tool) ? [name] : []));
  const refused = (document: RecipeDocument, than: RecipeDocument) => limitsAbove(document, than).filter(({ why }) => why === "check").map(({ at }) => at[1]);
  expect({
    own: [changing(own, released), changing(own), changing(own, own), changing(released)],
    second: [changing(second, released), refused(second, released)],
    counted: [refused(own, released).includes("readReceipt"), refused({ ...own, operations: charged({ session: posted }) }, released), refused(own, own)],
  }).toEqual({ own: [["whoami", "read_receipt"], ["whoami", "read_receipt"], ["whoami"], []], second: [["elsewhere"], ["other", "elsewhere"]], counted: [true, [], []] });
});

const read = operationOf("readReceipt");
const person = { origin: read.origin, path: "/in/{person}/", input: {}, page: { regions: { main: { select: "main", characters: 100 } } }, class: "profile", weight: 2, route: "pages" } as const;
const press: NonNullable<RecipeDocument["presses"]>[string] = { origin: read.origin, path: "/new", input: {}, language: "en", effect: "read", open: [{ select: "button" }], class: "read", weight: 1, route: "api" };
const few = { window: "utcDay", recommended: 3, maximum: 3 } as const;
const wider: RecipeDocument = {
  ...released,
  limits: { ...limits, classes: { ...limits.classes, receipts: few, profile: few }, routes: { ...limits.routes, pages: { perMinute: 5 } } },
  operations: { session, findConversation: search, sendMessage: { ...send, furtherClasses: ["profile"] }, readReceipt: { ...read, class: "receipts", route: "api" }, readBadge: { ...read, path: "/api/badges/{id}", class: "profile", weight: 3, route: "pages" } },
  pages: { person },
};

test("a drafted request gets the charge that the limits ask for, whatever charge it had", () => {
  const wrong = { class: "none", weight: 1, route: "none" };
  const classes = { ...standardLimits.classes, ...wider.limits.classes };
  const charged = (part: ChargedPart, entry: object, than?: RecipeDocument, more: Partial<RecipeDocument> = {}) => {
    const base = { ...released, operations: {}, pages: {}, presses: {}, ...more };
    const at = (one: object): RecipeDocument => ({ ...base, limits: { ...(than?.limits ?? standardLimits), classes }, [part]: { ...base[part], added: one } });
    const charge = chargeFor(at({ ...entry, ...wrong }), part, "added", than);
    const { furtherClasses: _, ...rest } = entry as typeof send;
    expect(limitsAbove(at({ ...rest, ...charge }), than).filter(({ at: [, id] }) => id === "added")).toEqual([]);
    return charge;
  };
  const other = { ...read.request, query: [{ name: "view", value: "all" }] };
  const plain = { class: "read", weight: 1, route: "api" };
  const change = { ...plain, class: "change" };
  expect({
    first: [charged("operations", read), charged("operations", search), charged("operations", { ...read, effect: "write" }), charged("pages", person), charged("presses", press)],
    same: [charged("operations", search, wider), charged("operations", send, wider), charged("operations", { ...search, path: search.path.replace("api", "%61pi") }, wider)],
    changed: [charged("operations", { ...search, request: { ...search.request, body: { kind: "json", value: "other" } } }, wider), charged("operations", { ...send, request: { body: { kind: "json", value: "other" } } }, wider)],
    free: [charged("operations", { ...read, path: "/api/new/{id}" }, wider), charged("operations", { ...search, path: "/api/new" }, wider)],
    wide: [charged("operations", { ...read, request: other, path: "/api/{kind}/{id}" }, wider), charged("pages", { ...person, path: "/{area}/{person}" }, wider), charged("presses", { ...press, path: person.path }, wider)],
  }).toEqual({
    first: [plain, change, change, plain, change],
    same: [{ class: search.class, weight: search.weight, route: search.route }, { class: send.class, furtherClasses: ["profile"], weight: send.weight, route: send.route }, { class: search.class, weight: search.weight, route: search.route }],
    changed: [{ class: "change", furtherClasses: [search.class], weight: search.weight, route: search.route }, { class: send.class, furtherClasses: ["profile"], weight: send.weight, route: send.route }],
    free: [plain, change],
    wide: [{ class: "receipts", furtherClasses: ["profile"], weight: 3, route: "pages" }, { class: "profile", weight: 2, route: "pages" }, { class: "change", furtherClasses: ["profile"], weight: 2, route: "pages" }],
  });
  const twice: RecipeDocument = { ...released, operations: { ...operations, cheap: { ...send, weight: 1 } } };
  expect(charged("operations", send, twice)).toEqual({ class: send.class, weight: send.weight, route: send.route });
  const beside: RecipeDocument = { ...wider, operations: { ...wider.operations, any: { ...read, path: "/api/{kind}/{id}", class: "profile" } } };
  expect(charged("operations", read, beside)).toEqual({ ...plain, class: "receipts" });
  const loose: RecipeDocument = { ...released, limits: { ...limits, classes: { ...limits.classes, change: { window: "utcDay", recommended: 20, maximum: 1000 } } }, operations: { session, findConversation: { ...search, class: "change" } } };
  const added = { ...search, request: { body: { kind: "json", value: "other" } } } as const;
  expect([charged("operations", added, loose), chargeFor({ ...loose, operations: { added } }, "operations", "added", loose)]).toEqual([change, change]);
  const posting = { operations: { session: { ...session, method: "POST" as const } } };
  expect([charged("operations", read, released, posting), charged("operations", { ...read, origin: "https://second.example" }, released, posting)]).toEqual([{ ...change, furtherClasses: ["read"] }, plain]);
  expect(chargeFor(released, "pages", "sendMessage")).toBeUndefined();
});

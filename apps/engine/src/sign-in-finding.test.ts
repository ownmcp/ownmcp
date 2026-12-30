import { expect, test } from "bun:test";
import type { CompiledRecipe } from "@ownmcp.dev/format/document";
import { DateTime } from "effect";
import { siteRecipeWith } from "../test/edited-recipe.ts";
import { foundIn, signInOrigin } from "./sign-in-finding.ts";

const probe = {
  origin: "http://127.0.0.1:8787",
  method: "POST",
  path: "/session/current",
  input: { type: "object", properties: { page: { type: "string" }, view: { type: "string" } } },
  request: {
    query: [{ name: "fields", value: "id" }],
    headers: { "X-Csrf": "{csrf}", "X-Client": "web" },
    body: { kind: "json", value: { page: "{page}", with: "profile" } },
    slots: { csrf: { from: "auth", value: "csrf" }, page: { from: "input", field: "page" } },
  },
  projection: { id: "#/account/id" },
  output: { schema: { type: "object", properties: { id: { type: "string" } }, required: ["id"] } },
  effect: "read",
  class: "read",
  weight: 1,
  route: "api",
  subject: "#/account/id",
};

const fixed = { "operations.session": probe, "auth.derived": { csrf: { cookie: "csrf", transform: "unquote" }, trace: { cookie: "trace", transform: "raw" } } };

const scopeIn = (recipe: CompiledRecipe) => {
  const finding = foundIn(recipe, [], new Map([[signInOrigin(recipe), { _tag: "Subject", subject: "ann" }]]));
  if (finding._tag !== "Expected") throw new Error(`The finding is ${finding._tag}.`);
  return finding.person.scope;
};

const digestWith = (edits: Parameters<typeof siteRecipeWith>[0]) => scopeIn(siteRecipeWith({ ...fixed, ...edits })).probe;

test("the wait after a 429 names the site as the source of its time only if the site gave the time", () => {
  const recipe = siteRecipeWith(fixed);
  const until = Date.parse("2026-12-24T12:00:00.000Z");
  const errors = (["provider", "core"] as const).map((untilOrigin) => foundIn(recipe, [], new Map([[signInOrigin(recipe), { _tag: "Throttled", until, untilOrigin }]])));
  expect(errors).toEqual((["provider", "core"] as const).map((untilOrigin) => ({ _tag: "Unknown", error: { _tag: "Cooldown", until: DateTime.makeUnsafe(until), untilOrigin } })));
});

test("the digest of a fixed probe is the one that stands on the disk of every device", () => {
  expect(scopeIn(siteRecipeWith(fixed))).toEqual({ recipe: "fixture-site", origin: "http://127.0.0.1:8787", selector: "#/account/id", probe: "73950a3ce4bd9354f5a8c762b4c708c8ec7537cd74b0756f9053450f424eed2a" });
});

test("each part of the probe that decides the request or the place of the subject gives another digest, alone", () => {
  const changes: { readonly [part: string]: Parameters<typeof digestWith>[0] } = {
    origin: { "operations.session.origin": "http://127.0.0.1:8786", "operations.former": probe, "auth.origins": { [probe.origin]: { probe: "former", derived: { csrf: fixed["auth.derived"].csrf } }, "http://127.0.0.1:8788": { probe: "transportSession", derived: { csrf: fixed["auth.derived"].csrf } } } },
    method: { "operations.session.method": "PUT" },
    path: { "operations.session.path": "/session/me" },
    query: { "operations.session.request.query": [{ name: "fields", value: "urn" }] },
    "query tuple": { "operations.session.request.query": [{ name: "fields", tuple: { page: "1", view: "id" } }] },
    "order of a query tuple": { "operations.session.request.query": [{ name: "fields", tuple: { view: "id", page: "1" } }] },
    header: { "operations.session.request.headers.X-Client": "app" },
    body: { "operations.session.request.body.value.with": "urn" },
    slot: { "operations.session.request.slots.page.field": "view" },
    "cookie of the derived value": { "auth.derived.csrf.cookie": "csrf2" },
    "transform of the derived value": { "auth.derived.csrf.transform": "raw" },
    subject: { "operations.session.subject": "#/account/urn" },
  };
  const before = digestWith({});
  const digests = Object.entries(changes).map(([part, edits]) => [part, digestWith(edits)] as const);
  expect({ same: digests.flatMap(([part, digest]) => (digest === before ? [part] : [])), distinct: new Set(digests.map(([, digest]) => digest)).size }).toEqual({ same: [], distinct: digests.length });
});

test("a derived value that the probe does not use, its paging, the case of a header and everything beside the request keep the digest", () => {
  const { "X-Csrf": csrf, "X-Client": client } = probe.request.headers;
  const changes: { readonly [part: string]: Parameters<typeof digestWith>[0] } = {
    "unused derived value": { "auth.derived.trace.cookie": "trace2" },
    paging: { "operations.session.paging": { kind: "nextLink", next: "#/next", values: ["after"] } },
    "case of a header": { "operations.session.request.headers": { "x-csrf": csrf, "x-client": client } },
    weight: { "operations.session.weight": 2 },
    class: { "operations.session.class": "message" },
    output: { "operations.session.output.schema.properties.id.description": "The id." },
    checkpoint: { "auth.checkpoint": [{ location: "/checkpoint/" }] },
    "signed-out marker": { "auth.signedOut": [{ location: "/login" }] },
    name: { name: "Another name" },
  };
  const before = digestWith({});
  expect(Object.entries(changes).flatMap(([part, edits]) => (digestWith(edits) === before ? [] : [part]))).toEqual([]);
});

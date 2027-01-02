import { Result } from "effect";
import type { ReplayCase } from "../cases.ts";
import { type CompiledRecipe, type RecipeDocument, type Refusals, validateRecipe } from "../document.ts";

export type Node = { [name: string]: unknown };
export type Edit = readonly [ReadonlyArray<string | number>, unknown];

const origin = "https://people.example";
const text = { type: "string" };
const personId = { ...text, minLength: 1 };
const person = { type: "object", properties: { person: personId }, required: ["person"] };
const slots = { person: { from: "input", field: "person" } };
const charge = { class: "reads", weight: 1, route: "page" };
const writes = { class: "changes", weight: 1, route: "api", effect: "write", condition: "exclusive_session" };
const main = { main: { select: "main", omit: ["aside"], characters: 20000 } };

const dialog = {
  form: "dialog[open]",
  question: "[data-question]",
  label: ["label"],
  suggestion: "[role=\"option\"]",
  next: { select: "footer button", text: ["Next", "Review"] },
  submit: { select: "footer button", text: ["Submit application"] },
  discard: [{ select: "button", text: ["Discard"] }],
  uncheck: { select: "[role=\"checkbox\"]", unless: "follow" },
};

const jobInput = { type: "object", properties: { job: text, title: text, answers: { type: "object", additionalProperties: text }, follow: { type: "boolean" } }, required: ["job", "title"] };

const document = {
  format: "ownmcp.recipe",
  version: 1,
  id: "people",
  name: "People",
  logo: "icon.svg",
  brandColor: "#123456",
  auth: { kind: "browserSession", probe: "me" },
  notFound: [{ location: "/404" }],
  limits: {
    classes: {
      reads: { window: "utcDay", recommended: 50, maximum: 100 },
      own: { window: "utcDay", recommended: 20, maximum: 40 },
      changes: { window: "utcDay", recommended: 5, maximum: 20, apartSeconds: 10 },
      weekly: { window: "utcWeek", recommended: 20, maximum: 100 },
    },
    routes: { page: { perMinute: 6 }, api: { perMinute: 6 } },
    accountPerDay: 300,
  },
  entities: { person: { schema: { type: "object", properties: { id: text }, required: ["id"] }, key: "id", class: "cache", maxAge: 0 } },
  operations: {
    me: { origin, method: "GET", path: "/api/me", input: { type: "object" }, projection: { id: "#/id", handle: "#/handle" }, output: { schema: { type: "object", properties: { id: text, handle: text }, required: ["id", "handle"] } }, effect: "read", class: "reads", weight: 1, route: "api", subject: "#/id" },
    member: {
      origin, method: "GET", path: "/api/people/{knows}", input: { type: "object", properties: { knows: text }, required: ["knows"] }, request: { slots: { knows: { from: "input", field: "knows" } } },
      projection: { urn: "#/urn" }, output: { schema: { type: "object", properties: { urn: text }, required: ["urn"] } }, effect: "read", class: "reads", weight: 1, route: "api",
    },
    relation: {
      origin, method: "GET", path: "/api/people/{person}", input: person, request: { slots }, projection: { id: "#/id", member: "#/member", name: "#/name", relation: "#/relation" },
      output: { schema: { type: "object", properties: { id: text, member: text, name: text, relation: text }, required: ["id", "member", "name"] } }, effect: "read", class: "reads", weight: 1, route: "api",
    },
    received: {
      origin, method: "GET", path: "/api/invitations", input: { type: "object" }, projection: { each: "#/elements", fields: { id: "#/id", name: "#/name", invitation: "#/invitation", secret: "#/secret" } },
      output: { schema: { type: "array", items: { type: "object", properties: { id: text, name: text, invitation: text, secret: text }, required: ["id", "name", "invitation", "secret"] } } }, effect: "read", class: "reads", weight: 1, route: "api",
    },
    conversation: {
      origin, method: "GET", path: "/api/conversations/{conversation}", input: { type: "object", properties: { conversation: text }, required: ["conversation"] }, request: { slots: { conversation: { from: "input", field: "conversation" } } },
      projection: { id: "#/id", group: "#/group", title: "#/title", people: { each: "#/people", fields: { id: "#/id", name: { join: ["#/first", "#/last", "#/company/name"] } } } },
      output: {
        schema: {
          type: "object",
          properties: { id: text, group: { type: "boolean" }, title: { type: ["string", "null"] }, people: { type: "array", items: { type: "object", properties: { id: text, name: text }, required: ["id"] } } },
          required: ["id", "group", "people"],
        },
      },
      effect: "read", class: "reads", weight: 1, route: "api",
    },
    list: {
      origin, method: "GET", path: "/api/messages", input: { type: "object", properties: { conversation: text }, required: ["conversation"] },
      request: { query: [{ name: "conversation", value: "{conversation}" }], slots: { conversation: { from: "input", field: "conversation" } } },
      projection: { items: "#/items" }, output: { schema: { type: "object", properties: { items: { type: "array", items: text } }, required: ["items"] } }, effect: "read", class: "reads", weight: 1, route: "api",
    },
    older: {
      origin, method: "GET", path: "/api/messages/older", input: { type: "object", properties: { conversation: text, before: text }, required: ["conversation", "before"] },
      request: { query: [{ name: "q", tuple: { conversation: "{conversation}", page: { before: "{before}", count: "20" }, kinds: ["text", "{kind}"] } }], slots: { conversation: { from: "input", field: "conversation" }, before: { from: "input", field: "before" }, kind: { from: "input", field: "conversation", otherwise: "file" } } },
      projection: { items: "#/items" }, output: { schema: { type: "object", properties: { items: { type: "array", items: text } }, required: ["items"] } }, effect: "read", class: "reads", weight: 1, route: "api",
    },
    send: {
      origin, method: "POST", path: "/api/messages", input: { type: "object", properties: { person: personId, name: text, text }, required: ["person", "name", "text"] },
      request: { body: { kind: "json", value: { to: "{member}", text: "{text}", token: "{token}" } }, slots: { member: { from: "role", role: "live", field: "member" }, text: { from: "input", field: "text" }, token: { from: "unique", as: "uuid" } } },
      projection: { id: "#/id" }, output: { schema: { type: "object", properties: { id: text }, required: ["id"] } }, ...writes,
      outcomes: [{ status: 201, equal: { "#/to": { from: "role", role: "live", field: "member" } }, outcome: "committed" }, { status: [403, 422], equal: { "#/sent": { from: "const", value: false }, "#/token": { from: "unique", slot: "token" } }, outcome: "zeroEffect" }],
    },
    reply: {
      origin, method: "POST", path: "/api/conversations/{conversation}/messages",
      input: { type: "object", properties: { conversation: text, name: text, title: text, people: { type: "array", items: text }, count: { type: "integer" }, text }, required: ["conversation", "text"] },
      request: { body: { kind: "json", value: { text: "{text}", token: "{token}" } }, slots: { conversation: { from: "role", role: "live", field: "id" }, text: { from: "input", field: "text" }, token: { from: "unique", as: "uuid" } } },
      projection: { id: "#/id" }, output: { schema: { type: "object", properties: { id: text }, required: ["id"] } }, ...writes, outcomes: [{ status: 201, equal: { "#/token": { from: "unique", slot: "token" } }, outcome: "committed" }],
    },
    invite: {
      origin, method: "POST", path: "/api/invitations", input: { type: "object", properties: { person: personId, name: text }, required: ["person", "name"] },
      request: { body: { kind: "json", value: { to: "{member}" } }, slots: { member: { from: "role", role: "live", field: "member" } } },
      projection: { to: "#/to" }, output: { schema: { type: "object", properties: { to: text }, required: ["to"] } }, ...writes, furtherClasses: ["weekly"],
      outcomes: [{ status: 201, equal: { "#/to": { from: "role", role: "live", field: "member" } }, outcome: "committed" }], invalidates: [{ entity: "person", key: "person" }],
    },
    accept: {
      origin, method: "POST", path: "/api/invitations/{invitation}", input: { type: "object", properties: { person: personId, name: text }, required: ["person", "name"] },
      request: { body: { kind: "json", value: { secret: "{secret}" } }, slots: { invitation: { from: "role", role: "live", field: "invitation" }, secret: { from: "role", role: "live", field: "secret" } } },
      projection: {}, output: { schema: { type: "object", properties: {} } }, ...writes, outcomes: [{ status: 200, empty: true, outcome: "committed" }],
    },
    dismiss: {
      origin, method: "POST", path: "/api/jobs/{job}", input: { type: "object", properties: { job: text, undo: { type: "boolean" } }, required: ["job"] },
      request: { query: [{ name: "action", value: "{action}" }], slots: { job: { from: "input", field: "job" }, action: { from: "input", field: "undo", map: { true: "undoDismiss", false: "dismiss" }, otherwise: "dismiss" } } },
      projection: {}, output: { schema: { type: "object", properties: {} } }, ...writes, repeatable: true,
      outcomes: [{ status: 200, among: "#/included", equal: { "#/dismissed": { from: "input", field: "undo", map: { true: false, false: true }, otherwise: true } }, outcome: "committed" }, { status: 422, outcome: "refused" }],
    },
  },
  pages: {
    overview: {
      origin, path: "/in/{person}/", input: person, request: { slots }, ...charge, cache: { maxAge: 3600, entity: "person", key: "person" },
      page: { regions: { ...main, similar: { select: "main aside", characters: 6000 } }, fields: { name: "main :is(h1, h2):not(aside *)" }, links: [{ kind: "company", path: "/company/{id}/" }], landing: ["/in/*/"] },
    },
    skills: { origin, path: "/in/{person}/details/skills/", input: person, request: { slots }, ...charge, cache: { maxAge: 3600, entity: "person", key: "person" }, page: { regions: main, absent: [{ landing: "/in/*/" }, { select: "main .empty" }] } },
    similarAll: { origin, path: "/in/{person}/", input: person, request: { slots }, ...charge, page: { press: "main aside a[href*=\"similar\"]", regions: { list: { select: "[role=\"dialog\"]", characters: 9000 } } } },
    search: {
      origin, path: "/search/people/",
      input: {
        type: "object",
        properties: { words: text, place: { type: "integer" }, network: { type: "array", items: { type: "string", enum: ["first", "second"] } }, posted: { type: "string", enum: ["day", "week"] }, levels: { type: "array", items: { type: "integer", enum: [1, 2] } }, remote: { type: "boolean" }, limit: { type: "integer", default: 10 } },
        required: ["words"],
      },
      request: {
        query: [{ name: "keywords", value: "{words}" }, { name: "geo", value: "{place}" }, { name: "network", value: "{network}" }, { name: "since", value: "{posted}" }, { name: "level", value: "{levels}" }, { name: "remote", value: "{remote}" }, { name: "knows", value: "{knows}" }, { name: "start", value: "{start}" }],
        slots: {
          words: { from: "input", field: "words" },
          place: { from: "input", field: "place", as: "list" },
          network: { from: "input", field: "network", map: { first: "F", second: "S" }, as: "list" },
          posted: { from: "input", field: "posted", map: { day: "r86400", week: "r604800" } },
          levels: { from: "input", field: "levels", as: "commas" },
          remote: { from: "input", field: "remote", map: { true: "2" } },
          knows: { from: "lookup", field: "urn", without: "urn:person:", as: "list" },
        },
      },
      paging: { kind: "pageNumber", page: "start", first: 0, step: 25 }, ...charge,
      page: {
        regions: main, kept: ["geo", "knows"], entries: { select: "main li", within: "main", button: "main button.more", perLoad: 10, limit: "limit", most: 50 },
        links: [{ kind: "job", select: "main [data-job]", attributes: [{ name: "data-job" }, { name: "componentkey", after: "card-" }] }, { kind: "employees", path: "/search/people/", query: "company" }, { kind: "post", replies: ["urn:example:post:"] }, { kind: "apply", select: "main a[target=\"_blank\"]", outside: { unwrap: [{ path: "/go/", query: "url" }] } }],
      },
    },
    tracked: { origin, path: "/tracker/", input: { type: "object" }, paging: { kind: "pager", within: "main nav" }, ...charge, page: { regions: main, entries: { select: "main li", perLoad: 10, most: 10 } } },
  },
  presses: {
    archive: {
      origin, path: "/tracker/", language: "en", effect: "write", ...charge, class: "changes", repeatable: true, input: { type: "object", properties: { job: text, title: text }, required: ["job", "title"] },
      request: { query: [{ name: "stage", value: "saved" }], slots: { job: { from: "input", field: "job" } } },
      row: { select: "main li", link: "/jobs/{job}/" }, compare: [{ select: "h3", input: "title" }], open: [{ select: "button[aria-haspopup=\"menu\"]" }], submit: { select: "[role=\"menuitem\"]", text: ["Archive"] },
      proof: { path: "/tracker/", query: [{ name: "stage", value: "archived" }, { name: "job", value: "{job}" }], shows: { row: { select: "main li", link: "/jobs/{job}/" } } },
    },
    readForm: { origin, path: "/jobs/{job}/", language: "en", effect: "read", ...charge, input: jobInput, request: { slots: { job: { from: "input", field: "job" } } }, open: [{ select: "button", text: ["Easy Apply"] }], form: { dialogs: [dialog, { ...dialog, shadow: "#outlet" }] } },
    apply: {
      origin, path: "/jobs/{job}/", language: "en", effect: "write", ...charge, class: "changes", input: jobInput, request: { slots: { job: { from: "input", field: "job" } } }, compare: [{ select: "main h1", input: "title" }],
      ends: [{ select: "main span", text: ["Applied"], state: "already_applied" }], open: [{ select: "button", text: ["Easy Apply"] }], form: { answers: "answers", dialogs: [dialog] }, proof: { path: "/jobs/{job}/", shows: { select: "main span", text: ["Applied"] } },
    },
  },
  tools: {
    get_me: { description: "Reads the signed-in person.", task: { kind: "sections", head: { as: "person", input: "person", operation: "me", id: "handle" }, sections: { overview: { description: "Headline and place.", page: "overview", region: "main" } }, default: [], class: "own" } },
    get_person: {
      description: "Reads a person.",
      addresses: { person: "people.example/in/{id}" },
      task: { kind: "sections", head: { as: "person", input: "person", name: "name" }, sections: { overview: { description: "Headline and place.", page: "overview", region: "main" }, similar: { description: "Similar people.", page: "overview", region: "similar" }, skills: { description: "Every skill.", page: "skills" } }, default: ["overview"] },
    },
    search_people: { description: "Searches people.", task: { kind: "page", page: "search", lookup: { operation: "member", when: "knows" } } },
    list_tracked: { description: "Lists tracked jobs.", task: { kind: "page", page: "tracked" } },
    get_messages: { description: "Reads messages.", task: { kind: "single", operation: "list" }, given: { field: "before", task: { kind: "single", operation: "older" } } },
    send_message: { description: "Sends a message.", task: { kind: "write", live: { operation: "relation", targets: [{ compare: [{ field: "id", input: "person" }, { field: "name", input: "name" }], to: "member" }] }, write: "send", message: { text: "text", read: "get_messages" }, undo: "Delete it within 60 minutes." } },
    reply: {
      description: "Replies in a conversation.",
      task: {
        kind: "write",
        live: {
          operation: "conversation",
          others: { list: "people", id: "id", name: "name" },
          targets: [
            { compare: [{ field: "group", equal: false }, { field: "otherName", input: "name" }], to: "otherId" },
            { compare: [{ field: "title", input: "title" }, { field: "othersCount", input: "count" }], to: "id" },
            { compare: [{ field: "others", input: "people" }, { field: "othersCount", input: "count" }], to: "id" },
          ],
        },
        write: "reply",
        message: { text: "text", read: "get_messages" },
      },
    },
    invite: { description: "Invites a person.", task: { kind: "write", live: { operation: "relation", targets: [{ compare: [{ field: "id", input: "person" }, { field: "name", input: "name" }] }], ends: [{ field: "relation", equal: ["CONNECTED"], state: "already_connected" }, { field: "relation", equal: ["PENDING"], state: "already_invited" }] }, write: "invite" } },
    accept: { description: "Accepts an invitation.", task: { kind: "write", live: { operation: "received", row: { field: "id", input: "person", none: "no_open_invitation" }, targets: [{ compare: [{ field: "name", input: "name" }] }] }, write: "accept" } },
    dismiss_job: { description: "Hides a job.", task: { kind: "write", write: "dismiss" } },
    archive_job: { description: "Archives a job.", task: { kind: "press", press: "archive" } },
    get_form: { description: "Reads a form.", task: { kind: "press", press: "readForm" } },
    apply: { description: "Applies for a job.", task: { kind: "press", press: "apply" } },
  },
};

export const written = (...edits: ReadonlyArray<Edit>) => {
  const copy = JSON.parse(JSON.stringify(document)) as Node;
  for (const [path, value] of edits) {
    const parent = path.slice(0, -1).reduce<Node>((node, key) => node[key] as Node, copy);
    const last = path.at(-1) ?? "";
    if (value === undefined) delete parent[last];
    else parent[last] = structuredClone(value);
  }
  return copy as unknown as RecipeDocument;
};

const checked = (...edits: ReadonlyArray<Edit>): Result.Result<CompiledRecipe, Refusals> => validateRecipe(new TextEncoder().encode(JSON.stringify(written(...edits))));

export const people = (...edits: ReadonlyArray<Edit>): CompiledRecipe => Result.getOrThrowWith(checked(...edits), (refusals) => new Error(JSON.stringify(refusals, null, 1)));

export const refusedAt = (...edits: ReadonlyArray<Edit>): ReadonlyArray<string> => Result.match(checked(...edits), { onSuccess: () => [], onFailure: (refusals) => refusals.map(({ pointer }) => pointer) });

export const caseOf = (tool: string, input: ReplayCase["input"], expect: ReplayCase["expect"], exchanges: ReplayCase["exchanges"], rest: Partial<ReplayCase> = {}): ReplayCase => ({ id: "case", tool, input, expect, exchanges, binding: { subject: "m-0" }, ...rest });

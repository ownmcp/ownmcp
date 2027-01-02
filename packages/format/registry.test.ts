import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { Result, Schema } from "effect";
import { type CompiledRecipe, validateRecipe } from "./document.ts";
import { answerDigest, compareVersions, nameCheck, pageDigest, RecipeVersion, type Registry, registrySizeLimit, signInCheck, signInDigest, validateRegistry, withdrawnBy } from "./registry.ts";
import { type Edit as PeopleEdit, people } from "./test/people.ts";

type Node = { [name: string]: unknown };
type Edit = (document: Node) => void;

const source = readFileSync(new URL("../../fixtures/site/recipe/recipe.json", import.meta.url), "utf8");
const openSource = readFileSync(new URL("../../fixtures/site/open/recipe.json", import.meta.url), "utf8");
const encode = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));
const at = (node: Node, ...path: ReadonlyArray<string>) => path.reduce<Node>((current, key) => current[key] as Node, node);
const recipeWith = (...edits: ReadonlyArray<Edit>): CompiledRecipe => {
  const document = JSON.parse(source) as Node;
  for (const edit of edits) edit(document);
  return Result.match(validateRecipe(encode(document)), {
    onSuccess: (recipe) => recipe,
    onFailure: (refusals) => {
      throw new Error(refusals.map(({ pointer, reason }) => `${pointer} ${reason}`).join(", "));
    },
  });
};
const renamed = (node: Node, from: string, to: string) => {
  node[to] = node[from];
  delete node[from];
};

const version = Schema.decodeUnknownSync(RecipeVersion);
const oldDigest = "a".repeat(64);
const entry = { id: "linkedin", version: "1.0.0", sameId: [oldDigest], name: "LinkedIn", logo: "<svg/>", recipe: source };
const withdrawal = { id: "linkedin", from: "1.0.0", through: "1.0.3", reason: "It sent twice." };
const registry = { format: 1, recipes: [entry], withdrawn: [withdrawal] };
const refusalsOf = (value: unknown) => Result.match(validateRegistry(encode(value)), { onSuccess: () => [], onFailure: (refusals) => refusals.map(({ pointer, reason }) => ({ pointer, reason })) });
const placesOf = (value: unknown) => refusalsOf(value).map(({ pointer }) => pointer);

describe("validateRegistry", () => {
  test("reads the entries and withdrawals, and keeps the text of a recipe as it is", () => {
    const read: Registry = Result.getOrThrow(validateRegistry(encode(registry)));
    expect({ format: read.format, recipe: read.recipes[0]?.recipe === source, sameId: read.recipes[0]?.sameId, withdrawn: read.withdrawn.map(({ reason }) => reason) }).toEqual({ format: 1, recipe: true, sameId: [oldDigest], withdrawn: ["It sent twice."] });
  });

  test("accepts unknown fields at the top, in an entry and in a withdrawal", () => {
    expect(refusalsOf({ ...registry, line: 2, recipes: [{ ...entry, homepage: "https://example.com" }], withdrawn: [{ ...withdrawal, since: 1 }] })).toEqual([]);
  });

  test("refuses another format by name alone, whatever else the file holds", () => {
    expect(refusalsOf({ format: 2, recipes: "moved" })).toEqual([{ pointer: "/format", reason: "this version of OwnMCP reads the registry format 1 alone" }]);
  });

  test("refuses a repeated id, a version outside three numbers and a wrong withdrawal at their place", () => {
    const { from: _, ...endless } = withdrawal;
    const versioned = (text: string) => placesOf({ ...registry, recipes: [{ ...entry, version: text }] });
    expect({
      repeated: placesOf({ ...registry, recipes: [entry, { ...entry, version: "1.0.1" }] }),
      short: versioned("1.0"),
      prerelease: versioned("1.0.0-rc.1"),
      build: versioned("1.0.0+1"),
      withoutFrom: placesOf({ ...registry, withdrawn: [endless] }),
      reversed: placesOf({ ...registry, withdrawn: [withdrawal, { ...withdrawal, from: "1.10.0", through: "1.9.0" }] }),
      digest: placesOf({ ...registry, recipes: [{ ...entry, sameId: ["abc"] }] }),
    }).toEqual({
      repeated: ["/recipes/1/id"],
      short: ["/recipes/0/version"],
      prerelease: ["/recipes/0/version"],
      build: ["/recipes/0/version"],
      withoutFrom: ["/withdrawn/0/from"],
      reversed: ["/withdrawn/1/from"],
      digest: ["/recipes/0/sameId/0"],
    });
  });

  test("reads a file of 4,000,000 bytes and refuses a larger one by its size", () => {
    const sized = (size: number) => new TextEncoder().encode(JSON.stringify(registry).padEnd(size));
    const reasons = (size: number) => Result.match(validateRegistry(sized(size)), { onSuccess: () => [], onFailure: (refusals) => refusals.map(({ reason }) => reason) });
    expect({ atLimit: reasons(registrySizeLimit), above: reasons(registrySizeLimit + 1) }).toEqual({ atLimit: [], above: ["the registry has 4000001 bytes, above the limit of 4000000 bytes"] });
  });
});

describe("versions", () => {
  test("1.9.0 is lower than 1.10.0", () => {
    expect([compareVersions(version("1.9.0"), version("1.10.0")), compareVersions(version("1.10.0"), version("1.9.0")), compareVersions(version("1.10.0"), version("1.10.0"))]).toEqual([-1, 1, 0]);
  });

  test("a withdrawal covers its first and last version, the versions between them and its own recipe alone", () => {
    const { withdrawn } = Result.getOrThrow(validateRegistry(encode({ ...registry, withdrawn: [{ ...withdrawal, from: "1.9.0", through: "1.10.0" }, { ...withdrawal, from: "999.0.0", through: "999.0.0" }] })));
    const covered = (id: string, text: string): string | undefined => withdrawnBy({ withdrawn }, { id, version: version(text) })?.through;
    expect(["1.8.9", "1.9.0", "1.9.5", "1.10.0", "1.10.1", "999.0.0"].map((text) => covered("linkedin", text))).toEqual([undefined, "1.10.0", "1.10.0", "1.10.0", undefined, "999.0.0"]);
    expect(covered("other", "1.9.5")).toBeUndefined();
  });
});

const site = "http://127.0.0.1:8787";
const transport = "http://127.0.0.1:8788";
const moved = "http://127.0.0.1:8789";

describe("answerDigest", () => {
  const digestWith = (...edits: ReadonlyArray<Edit>) => {
    const recipe = recipeWith(...edits);
    const operation = recipe.operations.get("getConversation");
    if (operation === undefined) throw new Error("The fixture recipe declares no getConversation.");
    return answerDigest(recipe, operation);
  };
  const reading =
    (parts: Node): Edit =>
    (document) =>
      void Object.assign(at(document, "operations", "getConversation"), { rows: undefined, ...parts });
  const id = { from: "input", field: "id" };
  const requesting = (request: Node, parts: Node = {}) => reading({ ...parts, request: { slots: { id }, ...request } });
  const posting = (body: Node) => requesting({ body }, { method: "POST" });
  const titled = { id: "#/conversation/id", title: "#/conversation/title" };
  const projecting = (projection: unknown) => reading({ projection, output: { schema: { type: "object", properties: { id: { type: "string" }, title: { type: "string" } }, required: ["id", "title"] }, entity: "conversation" } });
  const proving = requesting({ slots: { id, proof: { from: "auth", value: "proof" } }, headers: { "x-proof": "{proof}" } });
  const deriving =
    (derived: Node): Edit =>
    (document) =>
      void (at(document, "auth").derived = { ...(at(document, "auth").derived as Node), ...derived });
  const raw = { cookie: "proof", transform: "raw" };

  test.each<[string, Edit, Edit]>([
    ["the spelling of the origin", reading({ origin: site }), reading({ origin: `${site}/` })],
    ["the order of the slots", requesting({ query: [{ name: "id", value: "{echo}" }], slots: { id, echo: id } }), requesting({ query: [{ name: "id", value: "{echo}" }], slots: { echo: id, id } })],
    ["the letter case of a header name", requesting({ headers: { "x-view": "full" } }), requesting({ headers: { "X-View": "full" } })],
    ["the order of the projected fields", projecting(titled), projecting({ title: titled.title, id: titled.id })],
    ["a derived value that its request leaves out", deriving({}), deriving({ proof: raw })],
    ["a list of rows that names none", reading({}), reading({ rows: [] })],
    ["its maximum age", reading({ cache: { maxAge: 60 } }), reading({ cache: { maxAge: 120 } })],
  ])("stays for a read that differs in %s", (_, first, second) => {
    expect(digestWith(second)).toBe(digestWith(first));
  });

  test.each<[string, Edit, Edit]>([
    ["the origin", reading({ origin: site }), reading({ origin: transport })],
    ["the method", reading({ method: "GET" }), reading({ method: "POST" })],
    ["the path", reading({ path: "/api/conversations/{id}" }), reading({ path: "/api/threads/{id}" })],
    ["the query", requesting({ query: [{ name: "locale", value: "en" }] }), requesting({ query: [{ name: "locale", value: "de" }] })],
    ["a header", requesting({ headers: { "accept-language": "en" } }), requesting({ headers: { "accept-language": "de" } })],
    ["the source of a slot", requesting({ query: [{ name: "of", value: "{of}" }], slots: { id, of: id } }), requesting({ query: [{ name: "of", value: "{of}" }], slots: { id, of: { from: "binding", value: "subject" } } })],
    ["the order of form fields", posting({ kind: "form", fields: { english: "en", german: "de" } }), posting({ kind: "form", fields: { german: "de", english: "en" } })],
    ["the order of JSON members", posting({ kind: "json", value: { $type: "localized", Language: "en" } }), posting({ kind: "json", value: { Language: "en", $type: "localized" } })],
    ["the order of tuple members", requesting({ query: [{ name: "variables", tuple: { count: "20", locale: "en" } }] }), requesting({ query: [{ name: "variables", tuple: { locale: "en", count: "20" } }] })],
    ["the name of a tuple", requesting({ query: [{ name: "variables", tuple: { locale: "en" } }] }), requesting({ query: [{ name: "features", tuple: { locale: "en" } }] })],
    ["the projection", projecting(titled), projecting({ ...titled, title: "#/conversation/messages/0/text" })],
    ["the rows that it names", reading({}), reading({ rows: [{ pointer: "#/messages", entity: "message" }] })],
    ["the entity of its rows", reading({ rows: [{ pointer: "#/messages", entity: "message" }] }), reading({ rows: [{ pointer: "#/messages", entity: "conversation" }] })],
  ])("changes for a read that differs in %s", (_, first, second) => {
    expect(digestWith(second)).not.toBe(digestWith(first));
  });

  test("of a read that names no rows is the one that a device has stored", () => {
    expect(digestWith(reading({}))).toBe("ba7e71b285f2e1627060b66039c707bce9bbe76d657e238cd1426515db66150e");
  });

  test.each<[string, string, Node]>([
    ["transform of a derived value", site, { ...raw, transform: "unquote" }],
    ["cookie of a derived value", site, { ...raw, cookie: "other" }],
    ["cookie of a derived value on an origin with a slash at its end", `${site}/`, { ...raw, cookie: "other" }],
  ])("changes with the %s that its request sends", (_, origin, second) => {
    const sending = (proof: Node) => digestWith(proving, reading({ origin }), deriving({ proof }));
    expect(sending(second)).not.toBe(sending(raw));
  });
});

describe("signInCheck", () => {
  const recipe = recipeWith();
  const digest = signInDigest(recipe);
  const saved = { origins: [site, transport], digests: [digest] };
  const otherRequest = recipeWith((document) => void (at(document, "operations", "session").path = "/session/me"));

  test("the digest of the fixture recipe is the one that a device has saved", () => {
    expect(signInDigest(recipe)).toBe("585b705d18840d9b867a6d6be539deb315759b19d7c04040a8bcbf276cb03e47");
  });

  test("passes for the same request, and for an earlier request that the version lists", () => {
    expect({ same: signInCheck(recipe, [], saved), listed: signInCheck(otherRequest, [oldDigest, digest], saved) }).toEqual({ same: [], listed: [] });
  });

  test("names another request, also when a later version no longer lists the earlier one", () => {
    const changed = [{ _tag: "SignInRequestChanged" as const, saved: [digest], digest: signInDigest(otherRequest) }];
    expect({ unlisted: signInCheck(otherRequest, [], saved), leftOut: signInCheck(otherRequest, [oldDigest], saved) }).toEqual({ unlisted: changed, leftOut: changed });
  });

  test("passes for an account with several saved requests when one of them fits, and names all of them when none fits", () => {
    const [unknown, further] = ["b".repeat(64), "c".repeat(64)];
    const holding = (...digests: ReadonlyArray<string>) => ({ ...saved, digests });
    expect({
      current: signInCheck(recipe, [], holding(unknown, digest)),
      listed: signInCheck(otherRequest, [digest], holding(digest, unknown)),
      none: signInCheck(recipe, [oldDigest], holding(unknown, further)),
    }).toEqual({ current: [], listed: [], none: [{ _tag: "SignInRequestChanged", saved: [unknown, further], digest }] });
  });

  test("names the request for an account that has no saved request", () => {
    expect(signInCheck(recipe, [digest], { ...saved, digests: [] })).toEqual([{ _tag: "SignInRequestChanged", saved: [], digest }]);
  });

  test("names an added, a removed and a changed origin, also when the version lists the request", () => {
    const listed = [digest];
    const elsewhere = recipeWith((document) => {
      for (const operation of Object.values(at(document, "operations")) as Node[]) if (operation.origin === transport) operation.origin = moved;
      renamed(at(document, "auth", "origins"), transport, moved);
    });
    expect({
      added: signInCheck(recipe, listed, { ...saved, origins: [site] }),
      removed: signInCheck(recipe, listed, { ...saved, origins: [site, transport, moved] }),
      changed: signInCheck(elsewhere, listed, saved),
    }).toEqual({
      added: [{ _tag: "OriginAdded", origin: transport }],
      removed: [{ _tag: "OriginRemoved", origin: moved }],
      changed: [
        { _tag: "OriginAdded", origin: moved },
        { _tag: "OriginRemoved", origin: transport },
      ],
    });
  });

  test("names a recipe that needs no sign-in", () => {
    const open = Result.getOrThrow(validateRecipe(new TextEncoder().encode(openSource)));
    expect(signInCheck(open, [digest], saved)).toEqual([{ _tag: "SignInMissing" }]);
  });
});

describe("nameCheck", () => {
  const released = recipeWith();
  const changesOf = (...edits: ReadonlyArray<Edit>) => nameCheck(released, recipeWith(...edits));
  const tool = (document: Node, name: string) => at(document, "tools", name);
  const operation = (document: Node, name: string) => at(document, "operations", name);
  const classes = (document: Node) => at(document, "limits", "classes");
  const routes = (document: Node) => at(document, "limits", "routes");
  const copied = (document: Node, from: string, to: string, edit: Edit = () => {}) => {
    const copy = structuredClone(operation(document, from));
    edit(copy);
    at(document, "operations")[to] = copy;
  };
  const transportField = (from: string, to: string): Edit => (document) => {
    for (const id of ["liveTransport", "transportToken", "transportWrite"]) {
      const declared = operation(document, id);
      renamed(at(declared, "input", "properties"), from, to);
      at(declared, "input").required = (at(declared, "input").required as unknown as string[]).map((name) => (name === from ? to : name));
      const text = JSON.stringify(declared).replaceAll(`"from":"input","field":"${from}"`, `"from":"input","field":"${to}"`).replaceAll(`"key":"${from}"`, `"key":"${to}"`);
      at(document, "operations")[id] = JSON.parse(text);
    }
  };

  test("names a removed and a renamed tool", () => {
    expect({
      removed: changesOf((document) => void delete at(document, "tools")["whoami"]),
      renamed: changesOf((document) => renamed(at(document, "tools"), "whoami", "who_am_i")),
    }).toEqual({ removed: [{ _tag: "ToolMissing", tool: "whoami" }], renamed: [{ _tag: "ToolMissing", tool: "whoami" }] });
  });

  test("names a write tool whose write operation has a new name, and one that sends through a second write operation while the first one stays", () => {
    const through = (id: string): Edit => (document) => void (at(tool(document, "send_transport"), "task").write = id);
    const changed = [{ _tag: "WriteOperationChanged" as const, tool: "send_transport", from: "transportWrite", to: "secondWrite" }];
    expect({
      renamed: changesOf((document) => renamed(at(document, "operations"), "transportWrite", "secondWrite"), through("secondWrite")),
      second: changesOf((document) => copied(document, "transportWrite", "secondWrite"), through("secondWrite")),
    }).toEqual({ renamed: changed, second: changed });
  });

  test("names a field of a write tool with a new name, a new alias or without its alias", () => {
    const aliased = (aliases: Node): Edit => (document) => void (tool(document, "post_message").aliases = aliases);
    expect({
      field: changesOf(transportField("text", "body")),
      alias: changesOf(aliased({ thread: "conversation", message: "text" })),
      dropped: changesOf(aliased({ thread: "conversation" })),
      gained: changesOf((document) => void (tool(document, "send_transport").aliases = { body: "text" })),
    }).toEqual({
      field: [
        { _tag: "WriteFieldChanged", tool: "send_transport", field: "text" },
        { _tag: "WriteFieldRequired", tool: "send_transport", field: "body" },
      ],
      alias: [{ _tag: "WriteFieldChanged", tool: "post_message", field: "text" }],
      dropped: [{ _tag: "WriteFieldChanged", tool: "post_message", field: "text" }],
      gained: [{ _tag: "WriteFieldChanged", tool: "send_transport", field: "text" }],
    });
  });

  test("names a new required field of a write tool and an optional one that becomes required, and passes a new optional one", () => {
    const declared = (required: ReadonlyArray<string>): Edit => (document) => {
      at(operation(document, "transportWrite"), "input", "properties")["priority"] = { type: "string" };
      at(operation(document, "transportWrite"), "input").required = required;
    };
    const optional = recipeWith(declared(["conversation", "text"]));
    const required = recipeWith(declared(["conversation", "text", "priority"]));
    const named = [{ _tag: "WriteFieldRequired" as const, tool: "send_transport", field: "priority" }];
    expect({ added: nameCheck(released, required), tightened: nameCheck(optional, required), optional: nameCheck(released, optional) }).toEqual({ added: named, tightened: named, optional: [] });
  });

  test("names each class and route that a tool did not use before its task got another kind, and passes another kind alone", () => {
    const single: Edit = (document) => void (tool(document, "read_conversation").task = { kind: "single", operation: "findConversation" });
    const counted: Edit = (document) => void Object.assign(operation(document, "findConversation"), { class: "message", route: "send" });
    expect({ counted: changesOf(single, counted), alone: changesOf(single) }).toEqual({
      counted: [
        { _tag: "ToolClassAdded", tool: "read_conversation", class: "message" },
        { _tag: "ToolRouteAdded", tool: "read_conversation", route: "send" },
      ],
      alone: [],
    });
  });

  test("names a tool that turns from a read into a write, and from a write into a read", () => {
    const task = (name: string, value: Node): Edit => (document) => void (tool(document, name).task = value);
    const reads = { kind: "single", operation: "liveTransport" };
    const writes = { kind: "tokenThenWrite", live: "liveTransport", token: "transportToken", write: "transportWrite" };
    expect({ toWrite: changesOf(task("read_receipt", writes)), toRead: changesOf(task("send_transport", reads)) }).toEqual({
      toWrite: [
        { _tag: "ToolEffectChanged", tool: "read_receipt", from: "read", to: "write" },
        { _tag: "ToolClassAdded", tool: "read_receipt", class: "message" },
        { _tag: "ToolRouteAdded", tool: "read_receipt", route: "send" },
      ],
      toRead: [{ _tag: "ToolEffectChanged", tool: "send_transport", from: "write", to: "read" }],
    });
  });

  test("names an operation that turns from a read into a write, and from a write into a read, under its old name", () => {
    const swapped: Edit = (document) => {
      const operations = at(document, "operations");
      [operations["readReceipt"], operations["transportWrite"]] = [operations["transportWrite"], operations["readReceipt"]];
      at(tool(document, "send_transport"), "task").write = "readReceipt";
      at(tool(document, "read_receipt"), "task").operation = "transportWrite";
    };
    expect(changesOf(swapped).filter(({ _tag }) => _tag === "OperationEffectChanged")).toEqual([
      { _tag: "OperationEffectChanged", operation: "transportWrite", from: "write", to: "read" },
      { _tag: "OperationEffectChanged", operation: "readReceipt", from: "read", to: "write" },
    ]);
  });

  test("names a class and a route that are gone, that have a new name, and a class with another window", () => {
    const before = recipeWith((document) => {
      classes(document)["spare"] = { window: "utcDay", recommended: 1, maximum: 2 };
      routes(document)["spare"] = { perMinute: 1 };
    });
    const everywhere = (part: "class" | "route", from: string, to: string): Edit => (document) => {
      for (const declared of Object.values(at(document, "operations")) as Node[]) if (declared[part] === from) declared[part] = to;
      renamed(part === "class" ? classes(document) : routes(document), from, to);
    };
    const missing = (...edits: ReadonlyArray<Edit>) => changesOf(...edits).filter(({ _tag }) => _tag === "ClassMissing" || _tag === "RouteMissing");
    expect({
      gone: nameCheck(before, released),
      renamedClass: missing(everywhere("class", "message", "letter")),
      renamedRoute: missing(everywhere("route", "send", "post")),
      window: changesOf((document) => void (at(classes(document), "message").window = "utcDay")),
    }).toEqual({
      gone: [
        { _tag: "ClassMissing", class: "spare" },
        { _tag: "RouteMissing", route: "spare" },
      ],
      renamedClass: [{ _tag: "ClassMissing", class: "message" }],
      renamedRoute: [{ _tag: "RouteMissing", route: "send" }],
      window: [{ _tag: "ClassWindowChanged", class: "message", from: "utcWeek", to: "utcDay" }],
    });
  });

  test("names each role of a tool that counts in another class or route", () => {
    expect({
      class: changesOf((document) => void (operation(document, "transportWrite").class = "read")),
      route: changesOf((document) => void (operation(document, "transportToken").route = "send")),
    }).toEqual({
      class: [{ _tag: "RoleClassChanged", tool: "send_transport", role: "write", from: "message", to: "read" }],
      route: [{ _tag: "RoleRouteChanged", tool: "send_transport", role: "token", from: "api", to: "send" }],
    });
  });
});

describe("nameCheck for pages and presses", () => {
  const released = people();
  const changesOf = (...edits: ReadonlyArray<PeopleEdit>) => nameCheck(released, people(...edits));
  const limited = people([["limits", "routes", "other"], { perMinute: 1 }]);
  const spare = [["limits", "routes", "other"], { perMinute: 1 }] as const;

  test("names a page that counts in another class or route, in a tool with one page and in a part of a tool", () => {
    expect({ class: changesOf([["pages", "search", "class"], "changes"]), route: nameCheck(limited, people(spare, [["pages", "skills", "route"], "other"])) }).toEqual({
      class: [{ _tag: "RoleClassChanged", tool: "search_people", role: "page", from: "reads", to: "changes" }],
      route: [{ _tag: "RoleRouteChanged", tool: "get_person", role: "section skills", from: "page", to: "other" }],
    });
  });

  test("names a press that counts in another class, and one that turns from a change into a read", () => {
    const read = [[["presses", "apply", "effect"], "read"], [["presses", "apply", "class"], "reads"], [["presses", "apply", "proof"], undefined]] as const;
    expect({ class: changesOf([["presses", "archive", "class"], "reads"]), effect: changesOf(...read) }).toEqual({
      class: [{ _tag: "RoleClassChanged", tool: "archive_job", role: "press", from: "changes", to: "reads" }],
      effect: [
        { _tag: "ToolEffectChanged", tool: "apply", from: "write", to: "read" },
        { _tag: "RoleClassChanged", tool: "apply", role: "press", from: "changes", to: "reads" },
        { _tag: "PressEffectChanged", press: "apply", from: "write", to: "read" },
      ],
    });
  });

  test("names a reading tool that now presses the button that sends", () => {
    expect(changesOf([["tools", "get_form", "task", "press"], "apply"])).toEqual([
      { _tag: "ToolEffectChanged", tool: "get_form", from: "read", to: "write" },
      { _tag: "RoleClassChanged", tool: "get_form", role: "press", from: "reads", to: "changes" },
    ]);
  });

  test("names a sending tool that now sends through another press", () => {
    expect(changesOf([["tools", "archive_job", "task", "press"], "apply"])).toContainEqual({ _tag: "WriteOperationChanged", tool: "archive_job", from: "archive", to: "apply" });
  });

  test("names a class that a new part of a tool or a further class of a page brings, and passes a new part in the same class", () => {
    const part = (page: string): PeopleEdit => [["tools", "get_person", "task", "sections", "more"], { description: "More.", page }];
    const other: PeopleEdit = [["pages", "similarAll", "class"], "changes"];
    const before = people(other);
    expect({ part: nameCheck(before, people(other, part("similarAll"))), further: changesOf([["pages", "tracked", "furtherClasses"], ["changes"]]), same: changesOf(part("skills")) }).toEqual({
      part: [{ _tag: "ToolClassAdded", tool: "get_person", class: "changes" }],
      further: [{ _tag: "ToolClassAdded", tool: "list_tracked", class: "changes" }],
      same: [],
    });
  });

  test("names a further class that a tool no longer counts in", () => {
    expect(changesOf([["operations", "invite", "furtherClasses"], undefined])).toEqual([{ _tag: "ToolClassRemoved", tool: "invite", class: "weekly" }]);
  });

  test("names a change that counts as a read once its tool sends it by a press", () => {
    const found = changesOf([["tools", "invite", "task"], released.document.tools["archive_job"]?.task], [["presses", "archive", "class"], "reads"]);
    expect(found.filter((change) => "tool" in change && change.tool === "invite" && !change._tag.startsWith("Write"))).toEqual([
      { _tag: "RoleClassChanged", tool: "invite", role: "write", from: "changes", to: "reads" },
      { _tag: "RoleRouteChanged", tool: "invite", role: "write", from: "api", to: "page" },
      { _tag: "ToolClassRemoved", tool: "invite", class: "weekly" },
    ]);
  });

  test("names another class for every part of a tool, and passes another class of a page that the tool overrides", () => {
    const whole = (name: string | undefined): PeopleEdit => [["tools", "get_me", "task", "class"], name];
    expect({ changed: changesOf(whole("changes")), removed: changesOf(whole(undefined)), hidden: nameCheck(people(whole("own")), people([["pages", "similarAll", "class"], "changes"])) }).toEqual({
      changed: [{ _tag: "RoleClassChanged", tool: "get_me", role: "section overview", from: "own", to: "changes" }],
      removed: [{ _tag: "RoleClassChanged", tool: "get_me", role: "section overview", from: "own", to: "reads" }],
      hidden: [],
    });
  });

  test("keeps a part called operation apart from the request before it", () => {
    const named = (page: string): PeopleEdit => [["tools", "get_me", "task", "sections", "operation"], { description: "More.", page }];
    expect(nameCheck(people(named("skills")), people(named("skills")))).toEqual([]);
  });

  test.each([
    ["page", ["pages", "skills"]],
    ["press", ["presses", "archive"]],
    ["request", ["operations", "list"]],
  ] as const)("names a %s on an origin that the recipe did not use", (_, at) => {
    expect(changesOf([[...at, "origin"], "https://other.example"])).toEqual([{ _tag: "NewOrigin", origin: "https://other.example" }]);
  });

  test("compares the second task of a tool with the second one, and finds nothing between two equal recipes", () => {
    const older: PeopleEdit = [["operations", "older", "class"], "changes"];
    expect({ equal: nameCheck(people(older), people(older)), changed: changesOf(older) }).toEqual({
      equal: [],
      changed: [{ _tag: "RoleClassChanged", tool: "get_messages", role: "given operation", from: "reads", to: "changes" }],
    });
  });

  test("passes a page and a press that move to another address", () => {
    expect(changesOf([["pages", "skills", "path"], "/in/{person}/skills/"], [["presses", "archive", "path"], "/saved/"])).toEqual([]);
  });
});

test("both checks pass for every change that keeps the names, the limits and the sign-in", () => {
  const released = recipeWith();
  const saved = { origins: [...released.origins.keys()], digests: [signInDigest(released)] };
  const passing: { readonly [change: string]: Edit } = {
    "new tool": (document) => void (at(document, "tools")["whoami_again"] = structuredClone(at(document, "tools", "whoami"))),
    "renamed read operation": (document) => {
      renamed(at(document, "operations"), "readReceipt", "receiptById");
      at(document, "tools", "read_receipt", "task").operation = "receiptById";
    },
    "new class and route": (document) => {
      at(document, "limits", "classes")["extra"] = { window: "utcDay", recommended: 1, maximum: 2 };
      at(document, "limits", "routes")["extra"] = { perMinute: 1 };
    },
    "new limit values": (document) => {
      Object.assign(at(document, "limits", "classes", "message"), { recommended: 5, maximum: 10 });
      at(document, "limits", "routes", "send").perMinute = 5;
      at(document, "limits").accountPerDay = 1000;
    },
    "new description": (document) => void (at(document, "tools", "send_message").description = "Sends one message."),
    "new checkpoint marks": (document) => void (at(document, "auth").checkpoint = [{ location: "/checkpoint/" }]),
  };
  const refused = Object.entries(passing).flatMap(([change, edit]) => {
    const candidate = recipeWith(edit);
    const changes = [...nameCheck(released, candidate), ...signInCheck(candidate, [], saved)];
    return changes.length === 0 ? [] : [{ change, changes }];
  });
  expect(refused).toEqual([]);
});

test("pageDigest changes with what a page reads and where, and stays with its class and its age", () => {
  const digestOf = (...edits: ReadonlyArray<PeopleEdit>) => {
    const page = people(...edits).pages.get("skills");
    if (page === undefined) throw new Error("The example has no page skills.");
    return pageDigest(page);
  };
  const same = digestOf();
  expect([digestOf([["pages", "skills", "weight"], 2]), digestOf([["pages", "skills", "class"], "own"])]).toEqual([same, same]);
  expect([digestOf([["pages", "skills", "page", "regions", "main", "characters"], 7]), digestOf([["pages", "skills", "path"], "/in/{person}/skills/"])]).not.toContain(same);
});

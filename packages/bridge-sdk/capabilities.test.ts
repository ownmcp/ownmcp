import { describe, expect, test } from "bun:test";
import { Duration, Effect, Result, Schema, Stream } from "effect";
import { allowsStep, type OfferedStep } from "./attempt.ts";
import { allowsRequest, Capabilities, chatOperationEntities, type DeclaredRequest, rowEntities, type SignInPlaces } from "./capabilities.ts";
import { type Bridge, defineBridge, SiteAnswer } from "./index.ts";

const limits = { messageLength: 4096, textUnit: "utf16", filesPerMessage: 1, uploadBytes: 1_000_000, minWriteInterval: 1500 };

const chat = {
  version: 1,
  interfaceMajors: [1],
  descriptor: { platform: "fixture", capabilities: ["history", "post"], limits },
  operations: [],
  messaging: [
    { capability: "messaging.read", route: "linked", self: "account_id" },
    { capability: "messaging.send", route: "linked", self: null },
  ],
  runtime: "library",
  routes: [{ id: "linked", targets: ["darwin-arm64", "linux-x64", "win32-x64"] }],
  accounts: "several",
  site: "fixed",
  authentication: ["linked_device"],
  messageIds: "account",
  signIn: { pages: [], schemes: [] },
  requests: [
    { purpose: "messages", method: "GET", destination: "wss://chat.example" },
    { purpose: "files", method: "GET", destination: "https://*.cdn.chat.example" },
  ],
  reads: [{ collection: "messages", scope: "thread", filter: [], order: "timestamp", identity: "id", covered: ["text"], proof: { membership: "proven", ordering: "proven", removal: "unchecked", replay: "unchecked" } }],
  deliveries: [{ scope: "account", changeKinds: ["MessageCreated"], delivery: "acknowledged_early" }],
  state: { reads: [1], writes: 1, migrations: [] },
  library: { name: "fixture-chat", version: "1.0.0", source: "https://registry.example/fixture-chat" },
  install: "shipped",
};

const { library: _, ...ownCode } = chat;

const school = {
  ...ownCode,
  descriptor: { platform: "school", capabilities: [] },
  operations: [{ name: "courses", effect: "read", input: { type: "object" }, output: { type: "array" }, entities: ["course"] }],
  messaging: [],
  site: "given",
  authentication: ["password", "browser"],
  signIn: { pages: ["site"], schemes: ["moodlemobile"] },
  requests: [{ purpose: "courses", method: "POST", destination: "site" }],
  reads: [],
  deliveries: [],
};

const accepts = (value: unknown) => Result.isSuccess(Schema.decodeUnknownResult(Capabilities)(value, { onExcessProperty: "error" }));

describe("capabilities.json", () => {
  test("comes back unchanged for a chat and for a site with its own operations", () => {
    for (const file of [chat, school, { ...school, signIn: { pages: ["site"], schemes: ["site"] } }]) expect(Schema.encodeSync(Capabilities)(Schema.decodeUnknownSync(Capabilities)(file)) as unknown).toEqual(file);
    expect(Schema.decodeUnknownSync(Capabilities)(chat).descriptor.limits?.minWriteInterval).toEqual(Duration.millis(1500));
  });

  const reaching = (destination: string) => ({ ...chat, requests: [{ purpose: "files", method: "GET", destination }] });

  test.each([
    ["messaging.read without history", { ...chat, descriptor: { ...chat.descriptor, capabilities: ["post"] } }],
    ["two entries for one operation", { ...school, operations: [...school.operations, ...school.operations] }],
    ["two entries for one route", { ...chat, routes: [...chat.routes, { id: "linked", targets: ["linux-x64"] }] }],
    ["two answers on the own chat of one route", { ...chat, messaging: [...chat.messaging, { capability: "messaging.read", route: "linked", self: null }] }],
    ["two deliveries for one kind of change", { ...chat, deliveries: [...chat.deliveries, { scope: "account", changeKinds: ["MessageCreated"], delivery: "checkpointed" }] }],
    ["every host of a top-level name", reaching("https://*.example")],
    ["every host of a single name", reaching("https://*.localhost")],
    ["every host of an IP address", reaching("https://*.168.0.1")],
    ["a star inside a host", reaching("https://media-*.chat.example")],
    ["hosts without encryption", reaching("http://*.cdn.chat.example")],
    ["a file that may have a text, said with false", { ...chat, descriptor: { ...chat.descriptor, limits: { ...limits, fileWithoutText: false } } }],
    ["a bridge that posts without limits", { ...chat, descriptor: { platform: "fixture", capabilities: ["history", "post"] } }],
    ["messaging.send without post", { ...chat, descriptor: { ...chat.descriptor, capabilities: ["history"] } }],
    ["messaging on a route that no line declares", { ...chat, routes: [{ id: "other", targets: ["linux-x64"] }] }],
    ["the address of a school for a site that is fixed", { ...school, site: "fixed", signIn: { pages: [], schemes: [] } }],
    ["the page of a school for a site that is fixed", { ...chat, signIn: { pages: ["site"], schemes: [] } }],
    ["an app scheme that the site decides for a site that is fixed", { ...chat, signIn: { pages: [], schemes: ["site"] } }],
    ["a sign-in page without encryption", { ...chat, signIn: { pages: ["http://login.example"], schemes: [] } }],
    ["a web address as the scheme of an app", { ...chat, signIn: { pages: [], schemes: ["https"] } }],
    ["a result of a write", { ...school, operations: [{ name: "upload", effect: "write", input: { type: "object" }, output: { type: "object" } }] }],
    ["one host without encryption", reaching("http://chat.example")],
    ["a destination with a path", reaching("https://chat.example/api")],
    ["an operation that is named twice", { ...chat, descriptor: { ...chat.descriptor, capabilities: ["history", "post", "post"] } }],
    ["a field that the format does not have", { ...chat, telemetry: true }],
    ["another version of the format", { ...chat, version: 2 }],
  ])("refuses %s", (_, file) => {
    expect({ accepted: accepts(chat), changed: accepts(file) }).toEqual({ accepted: true, changed: false });
  });
});

describe("the kinds that an operation returns", () => {
  const read = (name: string, entities?: ReadonlyArray<string>) => ({ name, effect: "read", input: { type: "object" }, output: { type: "object" }, ...(entities === undefined ? {} : { entities }) });
  const offering = (changeKinds: ReadonlyArray<string>, operations: ReadonlyArray<object>, capabilities: ReadonlyArray<string> = []) => ({ ...school, descriptor: { platform: "school", capabilities }, operations, deliveries: changeKinds.length === 0 ? [] : [{ scope: "account", changeKinds, delivery: "acknowledged_early" }] });
  const refusalOf = (file: unknown) => Result.match(Schema.decodeUnknownResult(Capabilities)(file, { onExcessProperty: "error" }), { onSuccess: () => "accepted", onFailure: ({ message }) => message });

  test("are named by every read operation, also when there are none", () => {
    expect(refusalOf(offering([], [read("status", [])]))).toBe("accepted");
    expect(refusalOf(offering([], [read("status")]))).toContain('["operations"][0]["entities"]');
    expect(refusalOf(offering([], [read("courses", ["course", "course"])]))).toContain('["operations"][0]["entities"]');
    expect(refusalOf(offering([], [{ name: "upload", effect: "write", input: { type: "object" }, entities: ["file"] }]))).toContain('["operations"][0]["entities"]');
  });

  test("never include person, which is internal, and a delivered person needs no operation", () => {
    expect(refusalOf(offering([], [read("people", ["person"])]))).toContain("a kind other than person, which is internal");
    expect(refusalOf(offering(["PersonUpdated"], []))).toBe("accepted");
  });

  test.each([
    ["MessageCreated", "message", "history"],
    ["MessageEdited", "message", "fetchMessage"],
    ["ReactionAdded", "message", "history"],
    ["ThreadUpdated", "thread", "getThread"],
  ] as const)("%s delivers %s, which a chat operation or an own one has to return", (change, entity, operation) => {
    const refused = `${change} delivers ${entity}, and no operation returns ${entity}`;
    expect(refusalOf(offering([change], [read("courses", ["course"])]))).toContain(refused);
    expect(refusalOf(offering([change], [read("courses", ["course"])], ["download"]))).toContain(refused);
    expect(refusalOf(offering([change], [], [operation]))).toBe("accepted");
    expect(refusalOf(offering([change], [read("search", [entity])]))).toBe("accepted");
  });

  test("a row needs an operation with a kind of its own, and message and thread are none", () => {
    const refused = "RowObserved needs a read operation that returns a kind of its own";
    expect(refusalOf(offering(["RowObserved"], [read("status", [])]))).toContain(refused);
    expect(refusalOf(offering(["RowObserved"], [read("search", ["message", "thread"])]))).toContain(refused);
    expect(refusalOf(offering(["RowObserved"], [read("courses", ["course"])]))).toBe("accepted");
  });

  test("a removal delivers nothing", () => {
    expect(refusalOf(offering(["MessageDeleted", "ReactionRemoved", "ThreadCleared", "ThreadDeleted", "RowRemoved"], []))).toBe("accepted");
  });

  test("are fixed for the chat operations, and the kinds of rows leave message and thread out", () => {
    expect(chatOperationEntities).toEqual({ history: ["message"], post: [], edit: [], delete: [], fetchMessage: ["message"], download: [], getThread: ["thread"], findPost: [] });
    const { operations } = Schema.decodeUnknownSync(Capabilities)(offering([], [read("courses", ["course", "file"]), read("search", ["message", "course"]), { name: "upload", effect: "write", input: {} }]));
    expect(rowEntities({ operations })).toEqual(["course", "file"]);
  });
});

test("a school has an address with a path, and no query, no name of a user and no slash at the end", () => {
  const addresses = ["https://school.example/moodle", "https://school.example", "http://192.168.1.4:8080/moodle", "https://school.example/", "https://school.example/moodle/", "https://school.example/?id=1", "https://user@school.example", "school.example"];
  expect(addresses.filter((address) => Result.isSuccess(Schema.decodeUnknownResult(SiteAnswer)({ _tag: "Found", address, name: "A school" })))).toEqual(addresses.slice(0, 3));
});

describe("allowsRequest", () => {
  const requests: ReadonlyArray<DeclaredRequest> = [
    { purpose: "messages", method: "GET", destination: "wss://web.chat.example" },
    { purpose: "files", method: "GET", destination: "https://*.cdn.chat.example" },
    { purpose: "courses", method: "POST", destination: "site" },
  ];
  const reached = (method: string, ...addresses: ReadonlyArray<string>) => addresses.filter((address) => allowsRequest(requests, { method, address, site: "https://school.example/moodle" }));

  test("reaches a declared host, also one that the server names later", () => {
    const addresses = ["wss://web.chat.example/ws", "https://media-1.cdn.chat.example/file", "https://a.b.cdn.chat.example/file", "https://MEDIA-1.CDN.chat.example/file"];
    expect(reached("GET", ...addresses)).toEqual(addresses);
  });

  test("reaches no host whose name only ends alike, not the shared name itself, no other port and no other scheme", () => {
    expect(reached("GET", "https://evilcdn.chat.example/file", "https://cdn.chat.example/file", "https://media-1.cdn.chat.example:8443/file", "wss://media-1.cdn.chat.example/file", "http://media-1.cdn.chat.example/file", "https://cdn.chat.example.evil.example/file", "https://media-1.cdn.chat.example.evil.example/file", "https://web.chat.example/ws")).toEqual([]);
  });

  test("reaches the site of the account and nothing beside its path", () => {
    expect(reached("POST", "https://school.example/moodle", "https://school.example/moodle/webservice/rest/server.php")).toHaveLength(2);
    expect(reached("POST", "https://school.example/moodle-old/", "https://school.example/moodle/../admin", "https://school.example/", "https://school.example:8443/moodle/", "https://other.example/moodle/")).toEqual([]);
    expect(allowsRequest(requests, { method: "POST", address: "https://school.example/moodle" })).toBe(false);
  });

  test("stays under the path of the site when a server decodes the address again", () => {
    const climbing = ["..%2fadmin", "%2e%2e%2fadmin", "%2E%2E/admin", "x/..%2F..%2Fadmin", "..%5cadmin", "..%252fadmin", "%252e%252e/admin", "%25%32%65%25%32%65/admin", "..;/admin", "..%3Bx=1/admin", "%2525252525", ".%09./admin", "..%00/admin", "..%3Fx/admin", "..%23/admin"].map((path) => `https://school.example/moodle/${path}`);
    expect(reached("POST", ...climbing)).toEqual([]);
    const files = ["a%2Fb.pdf", "notes..pdf", "...", "100%25.pdf", "a;b", "what%3F.pdf", "c%23.pdf", "%C3%A9..pdf"].map((path) => `https://school.example/moodle/${path}`);
    expect(reached("POST", ...files)).toEqual(files);
  });

  test("reaches every path of a site without a path, and never the same host with another scheme", () => {
    const at = (site: string, address: string) => allowsRequest(requests, { method: "POST", address, site });
    expect(at("https://school.example", "https://school.example/webservice/rest/server.php")).toBe(true);
    expect(at("http://school.example", "http://school.example/webservice/rest/server.php")).toBe(true);
    expect([at("https://school.example", "http://school.example/x"), at("http://school.example", "https://school.example/x")]).toEqual([false, false]);
  });

  test("reaches nothing with another method, with a name and password in the address, or without an address", () => {
    expect(reached("POST", "https://media-1.cdn.chat.example/file")).toEqual([]);
    expect(reached("GET", "https://person:secret@media-1.cdn.chat.example/file", "https://person@media-1.cdn.chat.example/file", "https://:secret@media-1.cdn.chat.example/file", "media-1.cdn.chat.example")).toEqual([]);
  });
});

test("no address of a document counts as the server inside of it", () => {
  const requests: ReadonlyArray<DeclaredRequest> = [{ purpose: "files", method: "GET", destination: "https://chat.example" }];
  expect([allowsRequest(requests, { method: "GET", address: "https://chat.example/x" }), allowsRequest(requests, { method: "GET", address: "blob:https://chat.example/x" })]).toEqual([true, false]);
});

describe("allowsStep", () => {
  const place = { device: "this_device", destination: "Your school", action: "Sign in", outcome: "" } as const;
  const declared: SignInPlaces = { pages: ["site", "https://login.example"], schemes: ["moodlemobile", "tg"] };
  const browser = (address: string, scheme = "moodlemobile"): OfferedStep => ({ _tag: "Browser", place, address, scheme });
  const consent = (address: string): OfferedStep => ({ _tag: "OAuth", place, address });
  const display = (open?: string): OfferedStep => ({ _tag: "Display", place, code: { text: "123456" }, ...(open === undefined ? {} : { open }) });
  const opened = (...steps: ReadonlyArray<OfferedStep>) => steps.map((step) => allowsStep(declared, step, "https://school.example/moodle"));

  test("opens the declared pages and apps, and asks for a secret without a page", () => {
    const asked = { place, fields: [{ name: "pin", label: "PIN", secret: true }] } as const;
    const steps = [browser("https://school.example/moodle/admin/tool/mobile/launch.php"), consent("https://login.example/authorize?state=1"), display(), display("tg://login?token=abc"), display("https://login.example/qr"), { _tag: "Input", ...asked }, { _tag: "Unlock", ...asked }] as const;
    expect(opened(...steps)).toEqual(steps.map(() => true));
  });

  test("opens no other page and no other app, and returns nothing to the scheme of another app", () => {
    const steps = [browser("https://slack.example/oauth/authorize"), browser("https://school.example/moodle/launch", "slack"), browser("https://school.example/admin"), consent("https://evil.example/?key=secret"), consent("http://login.example/authorize"), display("ms-msdt:/id"), display("https://evil.example/?key=secret")];
    expect(opened(...steps)).toEqual(steps.map(() => false));
  });

  test("leaves the scheme to the site only for a page under the site, and opens no link with that word", () => {
    const decided: SignInPlaces = { ...declared, schemes: ["site"] };
    const under = "https://school.example/moodle/admin/tool/mobile/launch.php";
    const answers = (places: SignInPlaces, ...steps: ReadonlyArray<OfferedStep>) => steps.map((step) => allowsStep(places, step, "https://school.example/moodle"));
    expect(answers(decided, browser(under, "site"), browser("https://login.example/launch", "site"), browser(under), display("site:x"), display("SITE:x"))).toEqual([true, false, false, false, false]);
    expect(answers(declared, browser(under, "site"))).toEqual([false]);
    expect(allowsStep(decided, browser(under, "site"))).toBe(false);
  });
});

describe("defineBridge", () => {
  const parts = {
    signIn: () => Effect.succeed({ authority: "fixture", subject: "person-1" }),
    connect: () => Effect.succeed({ events: Stream.never }),
  };
  const checkSite: NonNullable<Bridge["checkSite"]> = () => Effect.succeed({ _tag: "Found", address: "https://school.example/moodle", name: "A school" });

  test("asks for checkSite exactly when a person gives the address", () => {
    expect(defineBridge({ ...parts, capabilities: school, checkSite }).capabilities.site).toBe("given");
    expect(defineBridge({ ...parts, capabilities: chat }).capabilities.site).toBe("fixed");
    expect(() => defineBridge({ ...parts, capabilities: school })).toThrow("A bridge whose site is given has checkSite.");
    expect(() => defineBridge({ ...parts, capabilities: chat, checkSite })).toThrow("A bridge whose site is fixed has no checkSite.");
  });

  const changes: NonNullable<Bridge["state"]> = { migrate: (_, held) => held, opens: () => true };
  const formats = (reads: ReadonlyArray<number>, ...migrations: ReadonlyArray<{ readonly from: number; readonly to: number }>) => ({ ...chat, state: { reads, writes: 2, migrations } });
  const step = { from: 1, to: 2 };

  test("asks for state exactly when the file names migrations", () => {
    expect(defineBridge({ ...parts, capabilities: formats([1, 2], step), state: changes }).state).toBe(changes);
    expect(defineBridge({ ...parts, capabilities: formats([2]) }).state).toBeUndefined();
    expect(() => defineBridge({ ...parts, capabilities: formats([1, 2], step) })).toThrow("A bridge with migrations has state.");
    expect(() => defineBridge({ ...parts, capabilities: formats([2]), state: changes })).toThrow("A bridge without migrations has no state.");
  });

  test("refuses a readable format without a path to the written one", () => {
    expect(() => defineBridge({ ...parts, capabilities: formats([1, 2]) })).toThrow("The format 1 has no path to the format 2, which the bridge writes.");
    expect(() => defineBridge({ ...parts, capabilities: formats([1, 2, 3], step), state: changes })).toThrow("The format 3 has no path to the format 2, which the bridge writes.");
  });

  test("refuses a file with a misspelled field", () => {
    expect(() => defineBridge({ ...parts, capabilities: { ...chat, accouts: "one" } })).toThrow("accouts");
  });

  test("refuses a kind of change whose data no operation returns", () => {
    const deliveries = [{ scope: "account", changeKinds: ["ThreadUpdated"], delivery: "acknowledged_early" }];
    expect(() => defineBridge({ ...parts, capabilities: { ...chat, deliveries } })).toThrow("ThreadUpdated delivers thread, and no operation returns thread");
  });
});

import { describe, expect, test } from "bun:test";
import { Duration, Effect, Result, Schema, Stream } from "effect";
import { allowsRequest, Capabilities, type DeclaredRequest } from "./capabilities.ts";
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
  operations: [{ name: "courses", effect: "read", input: { type: "object" }, output: { type: "array" } }],
  messaging: [],
  site: "given",
  authentication: ["password", "browser"],
  requests: [{ purpose: "courses", method: "POST", destination: "site" }],
  reads: [],
  deliveries: [],
};

const accepts = (value: unknown) => Result.isSuccess(Schema.decodeUnknownResult(Capabilities)(value, { onExcessProperty: "error" }));

describe("capabilities.json", () => {
  test("comes back unchanged for a chat and for a site with its own operations", () => {
    for (const file of [chat, school]) expect(Schema.encodeSync(Capabilities)(Schema.decodeUnknownSync(Capabilities)(file)) as unknown).toEqual(file);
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
    ["a bridge that posts without limits", { ...chat, descriptor: { platform: "fixture", capabilities: ["history", "post"] } }],
    ["messaging.send without post", { ...chat, descriptor: { ...chat.descriptor, capabilities: ["history"] } }],
    ["messaging on a route that no line declares", { ...chat, routes: [{ id: "other", targets: ["linux-x64"] }] }],
    ["the address of a school for a site that is fixed", { ...school, site: "fixed" }],
    ["a destination with a path", reaching("https://chat.example/api")],
    ["an operation that is named twice", { ...chat, descriptor: { ...chat.descriptor, capabilities: ["history", "post", "post"] } }],
    ["a field that the format does not have", { ...chat, telemetry: true }],
    ["another version of the format", { ...chat, version: 2 }],
  ])("refuses %s", (_, file) => {
    expect({ accepted: accepts(chat), changed: accepts(file) }).toEqual({ accepted: true, changed: false });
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
    expect(reached("GET", "https://evilcdn.chat.example/file", "https://cdn.chat.example/file", "https://media-1.cdn.chat.example:8443/file", "wss://media-1.cdn.chat.example/file", "http://media-1.cdn.chat.example/file", "https://cdn.chat.example.evil.example/file", "https://web.chat.example/ws")).toEqual([]);
  });

  test("reaches the site of the account and nothing beside its path", () => {
    expect(reached("POST", "https://school.example/moodle", "https://school.example/moodle/webservice/rest/server.php")).toHaveLength(2);
    expect(reached("POST", "https://school.example/moodle-old/", "https://school.example/moodle/../admin", "https://school.example/", "https://school.example:8443/moodle/", "https://other.example/moodle/")).toEqual([]);
    expect(allowsRequest(requests, { method: "POST", address: "https://school.example/moodle" })).toBe(false);
  });

  test("reaches nothing with another method, with a name and password in the address, or without an address", () => {
    expect(reached("POST", "https://media-1.cdn.chat.example/file")).toEqual([]);
    expect(reached("GET", "https://person:secret@media-1.cdn.chat.example/file", "media-1.cdn.chat.example")).toEqual([]);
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

  test("refuses a file with a misspelled field", () => {
    expect(() => defineBridge({ ...parts, capabilities: { ...chat, accouts: "one" } })).toThrow("accouts");
  });
});

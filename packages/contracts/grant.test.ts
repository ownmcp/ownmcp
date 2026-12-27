import { describe, expect, test } from "bun:test";
import { Result, Schema } from "effect";
import { Grant } from "./grant.ts";

const valid = {
  principal: { entry: "stdio", profile: "work" },
  selection: { kind: "allAccounts", defaultLevel: "read" },
  newTools: "off",
  known: ["site_messages_list"],
  entries: [{ kind: "account", account: "a1", integration: "site", level: "readWrite", exceptions: [] }],
};

const decoded = (input: unknown) => Result.match(Schema.decodeUnknownResult(Grant)(input), { onFailure: () => "refused", onSuccess: (grant) => grant });

const accepts = (input: unknown) => decoded(input) !== "refused";

describe("the grant contract", () => {
  test("takes a grant of a profile in the profile grammar and refuses other entries, levels, profiles, new tool rules and a grant without known names", () => {
    expect({
      valid: accepts(valid),
      named: accepts({ ...valid, selection: { kind: "namedAccounts" }, newTools: "level" }),
      otherEntry: accepts({ ...valid, principal: { entry: "http", profile: "work" } }),
      upperCaseProfile: accepts({ ...valid, principal: { entry: "stdio", profile: "Claude" } }),
      unknownLevel: accepts({ ...valid, selection: { kind: "allAccounts", defaultLevel: "admin" } }),
      unknownNewTools: accepts({ ...valid, newTools: "all" }),
      knownMissing: accepts({ ...valid, known: undefined }),
      toolSelection: accepts({ principal: valid.principal, selection: valid.selection, tools: { kind: "all" }, entries: valid.entries }),
      entryLevelMissing: accepts({ ...valid, entries: [{ kind: "account", account: "a1", integration: "site", exceptions: [] }] }),
    }).toEqual({ valid: true, named: true, otherEntry: false, upperCaseProfile: false, unknownLevel: false, unknownNewTools: false, knownMissing: false, toolSelection: false, entryLevelMissing: false });
  });

  test("reads an entry stored without a kind as an account, and takes a connection entry and the desktop principal without a profile", () => {
    const stored = { ...valid, entries: [{ account: "a1", integration: "site", level: "read", exceptions: ["site_message_send"] }] };
    const connection = { kind: "connection", connection: "c1", integration: "rail", level: "read", exceptions: [] };
    const read: Grant = {
      principal: { entry: "stdio", profile: "work" },
      selection: { kind: "allAccounts", defaultLevel: "read" },
      newTools: "off",
      known: ["site_messages_list"],
      entries: [{ kind: "account", account: "a1", integration: "site", level: "read", exceptions: ["site_message_send"] }],
    };
    expect({
      stored: decoded(stored),
      connection: accepts({ ...valid, entries: [connection] }),
      connectionWithAccount: accepts({ ...valid, entries: [{ ...connection, connection: undefined, account: "c1" }] }),
      desktop: accepts({ ...valid, principal: { entry: "desktop" } }),
      desktopWithProfile: accepts({ ...valid, principal: { entry: "desktop", profile: "work" } }),
    }).toEqual({
      stored: read,
      connection: true,
      connectionWithAccount: false,
      desktop: true,
      desktopWithProfile: false,
    });
  });

  test("K4: refuses a grant whose principal claims the owner", () => {
    expect([accepts({ ...valid, principal: { entry: "owner" } }), accepts({ ...valid, principal: { entry: "owner", profile: "work" } })]).toEqual([false, false]);
  });
});

describe("the principal of a registration", () => {
  const issuer = "https://studio.tail1234.ts.net";
  const clientId = "AbCdEfGhIjKlMnOpQrSt-_";
  const registered = (more: object) => accepts({ ...valid, principal: { entry: "tailscale", issuer, clientId, ...more } });

  test("takes the https origin of a tailnet name, with a port or without, and refuses every other part of a URL", () => {
    expect([issuer, `${issuer}:8443`, "https://my-mac.two-words.ts.net"].map((issuer) => registered({ issuer }))).toEqual([true, true, true]);
    const refused = {
      scheme: "http://studio.tail1234.ts.net",
      noScheme: "studio.tail1234.ts.net",
      slash: `${issuer}/`,
      path: `${issuer}/secret-prefix`,
      portAndPath: `${issuer}:8443/secret-prefix`,
      query: `${issuer}?a=1`,
      fragment: `${issuer}#a`,
      user: "https://alex@studio.tail1234.ts.net",
      password: "https://alex:word@studio.tail1234.ts.net",
      emptyPort: `${issuer}:`,
      upperCase: "https://Studio.tail1234.ts.net",
      otherHost: "https://studio.tail1234.ts.net.example.com",
      noMachine: "https://tail1234.ts.net",
      newline: `${issuer}\n`,
      empty: "",
    };
    expect(Object.entries(refused).filter(([, issuer]) => registered({ issuer }))).toEqual([]);
  });

  test("takes a client id of 22 base64url characters alone, and no profile beside it", () => {
    expect([clientId, clientId.slice(1), `${clientId}A`, `${clientId.slice(1)}/`, `${clientId.slice(1)}=`].map((clientId) => registered({ clientId }))).toEqual([true, false, false, false, false]);
    expect(registered({ profile: "work" })).toBe(false);
  });
});

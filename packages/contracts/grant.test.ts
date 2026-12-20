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

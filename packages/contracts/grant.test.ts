import { describe, expect, test } from "bun:test";
import { Schema } from "effect";
import { Grant } from "./grant.ts";

const valid = { principal: { entry: "stdio", profile: "work" }, selection: { kind: "allAccounts", defaultLevel: "read" }, tools: { kind: "allExcept", names: ["site_message_send"] }, entries: [{ account: "a1", integration: "site", level: "readWrite", exceptions: [] }] };

describe("the grant contract", () => {
  test("takes a grant of a profile in the profile grammar and refuses other entries, levels, profiles and tool selections", () => {
    const accepts = Schema.is(Grant);
    expect({
      valid: accepts(valid),
      named: accepts({ ...valid, selection: { kind: "namedAccounts" }, tools: { kind: "all" } }),
      otherEntry: accepts({ ...valid, principal: { entry: "http", profile: "work" } }),
      upperCaseProfile: accepts({ ...valid, principal: { entry: "stdio", profile: "Claude" } }),
      unknownLevel: accepts({ ...valid, selection: { kind: "allAccounts", defaultLevel: "admin" } }),
      namesMissing: accepts({ ...valid, tools: { kind: "named" } }),
      entryLevelMissing: accepts({ ...valid, entries: [{ account: "a1", integration: "site", exceptions: [] }] }),
    }).toEqual({ valid: true, named: true, otherEntry: false, upperCaseProfile: false, unknownLevel: false, namesMissing: false, entryLevelMissing: false });
  });
});

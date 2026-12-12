import { describe, expect, test } from "bun:test";
import { Result } from "effect";
import type { Grant, Level } from "@ownmcp/contracts/grant";
import { ProfileId } from "@ownmcp/contracts/profile";
import { Schema } from "effect";
import { type Account, type Call, checkGrant, type CurrentTool, listed, managesAccount, owner, ownerScope, scopeOf } from "./grant.ts";

const principal = { entry: "stdio", profile: "default" } as const;
const accounts: ReadonlyArray<Account> = [
  { account: "a1", integration: "site" },
  { account: "a2", integration: "site" },
];
const read: CurrentTool = { name: "site_messages_list", effect: "read", integration: "site" };
const write: CurrentTool = { name: "site_message_send", effect: "write", integration: "site" };
const tools = [read, write];

const allAccounts = (defaultLevel: Level, fields: Partial<Grant> = {}): Grant => ({ principal, selection: { kind: "allAccounts", defaultLevel }, tools: { kind: "all" }, entries: [], ...fields });

const answer = (grant: Grant, call: Call, current: ReadonlyArray<CurrentTool> = tools) =>
  Result.match(checkGrant(grant, accounts, current, call), { onFailure: (refusal) => refusal._tag, onSuccess: (authority) => `${authority.tool} on ${authority.account}` });

const names = (grant: Grant, current: ReadonlyArray<CurrentTool> = tools) => listed(grant, accounts, current).map(({ name }) => name);

describe("checkGrant", () => {
  test("hides a read that no grant covers, keeps a write visible under read and denies it, and hides a retired name", () => {
    const retired = [write];
    expect({
      readWrite: [names(allAccounts("readWrite")), answer(allAccounts("readWrite"), { tool: write.name, account: "a1" })],
      reducedToRead: [names(allAccounts("read")), answer(allAccounts("read"), { tool: read.name, account: "a1" }), answer(allAccounts("read"), { tool: write.name, account: "a1" })],
      reducedToNone: [names(allAccounts("none")), answer(allAccounts("none"), { tool: read.name, account: "a1" }), answer(allAccounts("none"), { tool: write.name, account: "a1" })],
      retired: [names(allAccounts("readWrite"), retired), answer(allAccounts("readWrite"), { tool: read.name, account: "a1" }, retired)],
    }).toEqual({
      readWrite: [[read.name, write.name], `${write.name} on a1`],
      reducedToRead: [[read.name, write.name], `${read.name} on a1`, "GrantDenied"],
      reducedToNone: [[], "Unlisted", "Unlisted"],
      retired: [[write.name], "Unlisted"],
    });
  });

  test("applies entries, tool exceptions and tool selections, and denies an unknown account like an ungranted one", () => {
    const named: Grant = {
      principal,
      selection: { kind: "namedAccounts" },
      tools: { kind: "all" },
      entries: [
        { account: "a1", integration: "site", level: "readWrite", exceptions: [write.name] },
        { account: "a9", integration: "site", level: "readWrite", exceptions: [] },
      ],
    };
    const defaulted = allAccounts("read", { entries: [{ account: "a1", integration: "site", level: "readWrite", exceptions: [] }] });
    expect({
      named: [names(named), answer(named, { tool: read.name, account: "a1" }), answer(named, { tool: write.name, account: "a1" }), answer(named, { tool: read.name, account: "a2" }), answer(named, { tool: read.name, account: "a9" })],
      defaulted: [answer(defaulted, { tool: write.name, account: "a1" }), answer(defaulted, { tool: write.name, account: "a2" }), answer(defaulted, { tool: read.name, account: "a3" })],
      allExcept: names(allAccounts("readWrite", { tools: { kind: "allExcept", names: [write.name] } })),
      namedTools: names(allAccounts("readWrite", { tools: { kind: "named", names: [write.name] } })),
    }).toEqual({
      named: [[read.name], `${read.name} on a1`, "Unlisted", "GrantDenied", "GrantDenied"],
      defaulted: [`${write.name} on a1`, "GrantDenied", "GrantDenied"],
      allExcept: [read.name],
      namedTools: [write.name],
    });
  });
});

describe("managesAccount", () => {
  test("holds an account name only with readWrite on every integration that holds it, and never an unknown name", () => {
    const shared: ReadonlyArray<Account> = [...accounts, { account: "a1", integration: "mail" }];
    const siteOnly = allAccounts("read", { entries: [{ account: "a1", integration: "site", level: "readWrite", exceptions: [] }] });
    const both = allAccounts("read", { entries: [{ account: "a1", integration: "site", level: "readWrite", exceptions: [] }, { account: "a1", integration: "mail", level: "readWrite", exceptions: [] }] });
    expect({
      everywhere: managesAccount(allAccounts("readWrite"), shared, "a1"),
      siteOnly: managesAccount(siteOnly, shared, "a1"),
      siteOnlyHeldOnce: managesAccount(siteOnly, accounts, "a1"),
      both: managesAccount(both, shared, "a1"),
      unknown: managesAccount(allAccounts("readWrite"), shared, "a9"),
    }).toEqual({ everywhere: true, siteOnly: false, siteOnlyHeldOnce: true, both: true, unknown: false });
  });
});

describe("scopeOf", () => {
  test("gives the owner exactly local-user/local, which no profile id can spell, and each profile its own slug", () => {
    const profiles = ["local", "local-user", "default"].map((profile) => scopeOf({ _tag: "profile", profile }));
    expect({ owner: scopeOf(owner), profiles, spelled: Schema.is(ProfileId)(ownerScope) }).toEqual({ owner: "local-user/local", profiles: ["local", "local-user", "default"], spelled: false });
  });
});

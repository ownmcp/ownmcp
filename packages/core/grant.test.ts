import { describe, expect, test } from "bun:test";
import { Effect, Result } from "effect";
import type { Grant, Level } from "@ownmcp.dev/contracts/grant";
import { ProfileId } from "@ownmcp.dev/contracts/profile";
import { Schema } from "effect";
import {
  type Authorities,
  authorize,
  type Call,
  checkGrant,
  type CurrentTool,
  desktopScope,
  type Expired,
  type Fenced,
  grantDenied,
  type GrantDenied,
  grants,
  isWrite,
  listed,
  managesAccount,
  owner,
  ownerScope,
  type Principal,
  profileOf,
  type Resource,
  scopeOf,
} from "./grant.ts";

const principal = { entry: "stdio", profile: "default" } as const;
const accounts: ReadonlyArray<Resource> = [
  { kind: "account", account: "a1", integration: "site" },
  { kind: "account", account: "a2", integration: "site" },
];
const read: CurrentTool = { name: "site_messages_list", effect: "read", integration: "site" };
const write: CurrentTool = { name: "site_message_send", effect: "write", integration: "site" };
const tools = [read, write];

const allAccounts = (defaultLevel: Level, fields: Partial<Grant> = {}): Grant => ({ principal, selection: { kind: "allAccounts", defaultLevel }, newTools: "level", known: [], entries: [], ...fields });

const answer = (grant: Grant, call: Call, current: ReadonlyArray<CurrentTool> = tools, held: ReadonlyArray<Resource> = accounts) =>
  Result.match(checkGrant(grant, held, current, call), { onFailure: (refusal) => refusal._tag, onSuccess: (authority) => `${authority.tool} on ${authority.account}` });

const names = (grant: Grant, current: ReadonlyArray<CurrentTool> = tools, held: ReadonlyArray<Resource> = accounts) => listed(grant, held, current).map(({ name }) => name);

type Holds<T extends true> = T;
type Named<T> = [T] extends [Principal] ? true : false;
type Provides<T> = [T] extends [Fenced] ? true : false;

const refused = <A, E, R>(_work: (current: Authorities, notAfter: number) => Effect.Effect<A, E, R>): Effect.Effect<A, E | GrantDenied | Expired, R> => Effect.fail(grantDenied);

export type AProfileLiteralIsNoPrincipal = Holds<Named<{ readonly _tag: "profile"; readonly profile: "x" }> extends false ? true : false>;
type Profiled = ReturnType<typeof profileOf> extends Result.Result<infer P, infer _E> ? P : never;

export type AProfileFromProfileOfIsAPrincipal = Holds<Named<Profiled>>;
export type AFenceThatFailsGrantDeniedIsAFence = Holds<Provides<typeof refused>>;

describe("checkGrant", () => {
  test("keeps a write visible under read and denies it, keeps every tool visible under none and denies it, and hides a retired name", () => {
    const retired = [write];
    expect({
      readWrite: [names(allAccounts("readWrite")), answer(allAccounts("readWrite"), { tool: write.name, account: "a1" })],
      reducedToRead: [names(allAccounts("read")), answer(allAccounts("read"), { tool: read.name, account: "a1" }), answer(allAccounts("read"), { tool: write.name, account: "a1" })],
      reducedToNone: [names(allAccounts("none")), answer(allAccounts("none"), { tool: read.name, account: "a1" }), answer(allAccounts("none"), { tool: write.name, account: "a1" })],
      retired: [names(allAccounts("readWrite"), retired), answer(allAccounts("readWrite"), { tool: read.name, account: "a1" }, retired)],
    }).toEqual({
      readWrite: [[read.name, write.name], `${write.name} on a1`],
      reducedToRead: [[read.name, write.name], `${read.name} on a1`, "GrantDenied"],
      reducedToNone: [[read.name, write.name], "GrantDenied", "GrantDenied"],
      retired: [[write.name], "Unlisted"],
    });
  });

  test("lists a tool on a named account at none and denies its call, and unlists it once the entry goes or holds an exception for it", () => {
    const send: CurrentTool = { name: "send_message", effect: "write", integration: "site" };
    const entry = { kind: "account", account: "a1", integration: "site", level: "none", exceptions: [] } as const;
    const named = (entries: Grant["entries"]): Grant => ({ principal, selection: { kind: "namedAccounts" }, newTools: "level", known: [], entries });
    const seen = (grant: Grant) => [names(grant, [send]), answer(grant, { tool: send.name, account: "a1" }, [send])];
    expect({ atNone: seen(named([entry])), removed: seen(named([])), excepted: seen(named([{ ...entry, exceptions: [send.name] }])) }).toEqual({
      atNone: [[send.name], "GrantDenied"],
      removed: [[], "Unlisted"],
      excepted: [[], "Unlisted"],
    });
  });

  test("under new tools off unlists a tool outside the known names on every covered account and on one added later, and keeps a known tool", () => {
    const off = allAccounts("readWrite", { newTools: "off", known: [read.name], entries: [{ kind: "account", account: "a1", integration: "site", level: "readWrite", exceptions: [] }] });
    const later: ReadonlyArray<Resource> = [...accounts, { kind: "account", account: "a3", integration: "site" }];
    expect({
      now: [names(off), answer(off, { tool: write.name, account: "a1" }), answer(off, { tool: write.name, account: "a2" }), answer(off, { tool: read.name, account: "a2" })],
      later: [names(off, tools, later), answer(off, { tool: write.name, account: "a3" }, tools, later), answer(off, { tool: read.name, account: "a3" }, tools, later)],
      atLevel: names({ ...off, newTools: "level" }),
    }).toEqual({
      now: [[read.name], "Unlisted", "Unlisted", `${read.name} on a2`],
      later: [[read.name], "Unlisted", `${read.name} on a3`],
      atLevel: [read.name, write.name],
    });
  });

  test("under new tools off unlists a tool that was known as a read and now changes something, and keeps one that was known as a change", () => {
    const became = { ...read, effect: "write" } as const;
    const off = allAccounts("readWrite", { newTools: "off", known: [read.name, write.name], knownReads: [read.name] });
    const call = { tool: read.name, account: "a1" };
    expect({ before: answer(off, call), after: answer(off, call, [became, write]), kept: names(off, [became, write]), atLevel: answer({ ...off, newTools: "level" }, call, [became, write]) }).toEqual({
      before: `${read.name} on a1`,
      after: "Unlisted",
      kept: [write.name],
      atLevel: `${read.name} on a1`,
    });
  });

  test("applies entries and tool exceptions, and denies an unknown account like an ungranted one", () => {
    const named: Grant = {
      principal,
      selection: { kind: "namedAccounts" },
      newTools: "level",
      known: [],
      entries: [
        { kind: "account", account: "a1", integration: "site", level: "readWrite", exceptions: [write.name] },
        { kind: "account", account: "a9", integration: "site", level: "readWrite", exceptions: [] },
      ],
    };
    const defaulted = allAccounts("read", { entries: [{ kind: "account", account: "a1", integration: "site", level: "readWrite", exceptions: [] }] });
    expect({
      named: [names(named), answer(named, { tool: read.name, account: "a1" }), answer(named, { tool: write.name, account: "a1" }), answer(named, { tool: read.name, account: "a2" }), answer(named, { tool: read.name, account: "a9" })],
      defaulted: [answer(defaulted, { tool: write.name, account: "a1" }), answer(defaulted, { tool: write.name, account: "a2" }), answer(defaulted, { tool: read.name, account: "a3" })],
    }).toEqual({
      named: [[read.name], `${read.name} on a1`, "Unlisted", "GrantDenied", "GrantDenied"],
      defaulted: [`${write.name} on a1`, "GrantDenied", "GrantDenied"],
    });
  });

  test("keeps a connection out of a grant on all accounts and admits it by a named entry of its kind", () => {
    const held: ReadonlyArray<Resource> = [{ kind: "account", account: "a1", integration: "site" }, { kind: "connection", connection: "c1", integration: "site" }];
    const wildcard = allAccounts("readWrite");
    const named = allAccounts("readWrite", { entries: [{ kind: "connection", connection: "c1", integration: "site", level: "readWrite", exceptions: [] }] });
    const onC1 = (grant: Grant) => [answer(grant, { tool: read.name, account: "c1" }, tools, held), answer(grant, { tool: write.name, account: "c1" }, tools, held)];
    expect({ wildcard: onC1(wildcard), listed: names(wildcard, tools, held), named: onC1(named) }).toEqual({
      wildcard: ["GrantDenied", "GrantDenied"],
      listed: [read.name, write.name],
      named: [`${read.name} on c1`, `${write.name} on c1`],
    });
  });

  test("denies an id that names an account and a connection of one integration, in either order", () => {
    const pair: ReadonlyArray<Resource> = [
      { kind: "account", account: "x1", integration: "site" },
      { kind: "connection", connection: "x1", integration: "site" },
    ];
    const other: Resource = { kind: "account", account: "a1", integration: "site" };
    const grant = allAccounts("readWrite");
    expect({
      accountFirst: answer(grant, { tool: write.name, account: "x1" }, tools, [...pair, other]),
      connectionFirst: answer(grant, { tool: write.name, account: "x1" }, tools, [...pair.toReversed(), other]),
      pairAlone: names(grant, tools, pair),
    }).toEqual({ accountFirst: "GrantDenied", connectionFirst: "GrantDenied", pairAlone: [] });
  });
});

describe("grants", () => {
  test("gives read execute on reads and retrieve, adds execute on writes for readWrite, and provision for no level", () => {
    const levels = ["none", "read", "readWrite"] as const;
    expect(
      levels.map((level) => [grants(level, "execute", "read"), grants(level, "execute", "write"), grants(level, "retrieve", "read"), grants(level, "provision", "read"), grants(level, "provision", "write")]),
    ).toEqual([
      [false, false, false, false, false],
      [true, false, true, false, false],
      [true, true, true, false, false],
    ]);
  });
});

describe("managesAccount", () => {
  test("holds an account name only with readWrite on every integration that holds it, and never an unknown name", () => {
    const shared: ReadonlyArray<Resource> = [...accounts, { kind: "account", account: "a1", integration: "mail" }];
    const siteOnly = allAccounts("read", { entries: [{ kind: "account", account: "a1", integration: "site", level: "readWrite", exceptions: [] }] });
    const both = allAccounts("read", { entries: [{ kind: "account", account: "a1", integration: "site", level: "readWrite", exceptions: [] }, { kind: "account", account: "a1", integration: "mail", level: "readWrite", exceptions: [] }] });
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
  test("gives the owner and the desktop fixed scopes that no profile id can spell, and each profile its own slug", () => {
    const profiles: ReadonlyArray<string> = ["local", "local-user", "default", "desktop"].map((profile) => scopeOf(Result.getOrThrow(profileOf(profile))));
    const fixed: ReadonlyArray<string> = [scopeOf(owner), scopeOf({ _tag: "desktop" })];
    expect({ fixed, profiles, spelled: [ownerScope, desktopScope, "desktop"].map(Schema.is(ProfileId)) }).toEqual({
      fixed: ["local-user/local", "local-user/desktop"],
      profiles: ["local", "local-user", "default", "desktop"],
      spelled: [false, false, true],
    });
  });
});

describe("the principal of a profile", () => {
  test("K1: is refused for the owner scope and given its own scope for each profile id", () => {
    const scoped = (profile: string) => Result.match(profileOf(profile), { onFailure: (refusal) => refusal._tag, onSuccess: (principal): string => scopeOf(principal) });
    const scopes = ["local-user", "local", "default"].map(scoped);
    const owned: string = scopeOf(owner);
    expect({ owned: scoped(ownerScope), scopes, ownerScope: owned, shared: scopes.includes(owned) }).toEqual({
      owned: "GrantDenied",
      scopes: ["local-user", "local", "default"],
      ownerScope: "local-user/local",
      shared: false,
    });
  });
});

describe("authorize", () => {
  const decided = (current: Authorities, call: Call) => Result.match(authorize(current, call), { onFailure: (refusal) => refusal._tag, onSuccess: (authority) => `${isWrite(authority) ? "write" : "read"} ${authority.tool} on ${authority.account}` });

  test("K2: gives the owner write on every current account with no grant, denies an unknown account and leaves a tool outside the list unlisted", () => {
    const owned: Authorities = { principal: owner, accounts, tools };
    expect([decided(owned, { tool: write.name, account: "a1" }), decided(owned, { tool: write.name, account: "a2" }), decided(owned, { tool: write.name, account: "a9" }), decided(owned, { tool: "site_retired", account: "a1" })]).toEqual([
      `write ${write.name} on a1`,
      `write ${write.name} on a2`,
      "GrantDenied",
      "Unlisted",
    ]);
  });

  test("K3: denies a grant that names another principal than the caller", () => {
    const caller = Result.getOrThrow(profileOf("work"));
    const own: Authorities = { principal: caller, grant: allAccounts("readWrite", { principal: { entry: "stdio", profile: "work" } }), accounts, tools };
    const foreign: Authorities = { principal: caller, grant: allAccounts("readWrite"), accounts, tools };
    expect([decided(own, { tool: write.name, account: "a1" }), decided(foreign, { tool: write.name, account: "a1" })]).toEqual([`write ${write.name} on a1`, "GrantDenied"]);
  });

  test("K4: finds the tool of the site that holds the account where two sites share its name, in either order, for the owner and for a profile, and denies an account of neither", () => {
    const other: CurrentTool = { ...write, integration: "other" };
    const held: ReadonlyArray<Resource> = [...accounts, { kind: "account", account: "b1", integration: "other" }];
    const sites = (current: (tools: ReadonlyArray<CurrentTool>) => Authorities) =>
      [[write, other], [other, write]].map((shared) =>
        ["a1", "b1", "c1"].map((account) => Result.match(authorize(current(shared), { tool: write.name, account }), { onFailure: ({ _tag }) => _tag, onSuccess: ({ integration }) => integration })),
      );
    const expected = [["site", "other", "GrantDenied"], ["site", "other", "GrantDenied"]];
    const profile = Result.getOrThrow(profileOf("default"));
    expect({ owner: sites((shared) => ({ principal: owner, accounts: held, tools: shared })), profile: sites((shared) => ({ principal: profile, grant: allAccounts("readWrite"), accounts: held, tools: shared })) }).toEqual({ owner: expected, profile: expected });
  });
});

import { describe, expect, test } from "bun:test";
import type { AttemptRequest } from "@ownmcp.dev/contracts/attempt";
import type { Grant, Level } from "@ownmcp.dev/contracts/grant";
import { DateTime, Effect, Option, Result, type Schema } from "effect";
import { TestClock } from "effect/testing";
import { type AttemptRecord, type Authorities, deliver, type Journal, listAttempts, lookupWrite, readAttempt, recordOf, writerOf } from "./attempt.ts";
import { ceilings } from "./dispatcher.ts";
import { type CurrentTool, owner as ownerPrincipal, principalOf, profileOf, scopeOf, type Scope as JournalScope } from "./grant.ts";
import type { StoredAttempt } from "./journal.ts";
import { journalOf, type Scope, settledAt } from "./test/attempt-journal.ts";
import { fencedBy } from "./test/dispatch.ts";

const owner = { entry: "stdio", profile: "default" } as const;
const other = { entry: "stdio", profile: "other" } as const;
const send: CurrentTool = { name: "site_message_send", effect: "write", integration: "site" };
const post: CurrentTool = { name: "site_message_post", effect: "write", integration: "site" };
const list: CurrentTool = { name: "site_messages_list", effect: "read", integration: "site" };

const grantOf = (principal: Grant["principal"], level: Level): Grant => ({
  principal,
  selection: { kind: "allAccounts", defaultLevel: "readWrite" },
  newTools: "level", known: [],
  entries: [{ kind: "account", account: "a1", integration: "site", level, exceptions: [] }],
});

const principalIn = (principal: Grant["principal"]) => Result.getOrThrow(principalOf(principal));

const current = (principal: Grant["principal"], level: Level): Authorities => ({
  principal: principalIn(principal),
  grant: grantOf(principal, level),
  accounts: [{ kind: "account", account: "a1", integration: "site" }],
  tools: [list, send, post],
});

const scope = (intentId: string, principal: Grant["principal"] = owner): Scope => ({ principal: principalIn(principal), account: "a1", integration: "site", tool: send.name, intentId });

const reading = (authorities: Authorities) => fencedBy(Effect.succeed(authorities));

const committed: Extract<AttemptRecord, { readonly state: "committed" }> = { state: "committed", receipt: "r-1", value: { id: "m-1" }, continuation: { read: "site_messages_list", id: "m-1" } };

const stated = <Stored extends AttemptRecord>(record: Stored, principal: Grant["principal"] = owner) => ({ ...record, principal, settledAt: DateTime.makeUnsafe(settledAt) });

const run = <A, E>(effect: Effect.Effect<A, E>) => Effect.runSync(Effect.result(effect));

const outcome = <A, E extends { readonly _tag: string }>(result: Result.Result<A, E>) => Result.match(result, { onFailure: (error): A | string => error._tag, onSuccess: (value): A | string => value });

describe("write lookups", () => {
  test("deny an equal write, a changed write under a known id, an unused id and an alias after a reduction to read, with one answer and zero lookups", () => {
    const { journal, lookups } = journalOf([[scope("k1"), committed]]);
    const reduced = current(owner, "read");
    const answers = [
      run(lookupWrite(reduced, { tool: send.name, account: "a1", intentId: "k1" }, journal)),
      run(lookupWrite(reduced, { tool: send.name, account: "a1", intentId: "k1" }, journal)),
      run(lookupWrite(reduced, { tool: send.name, account: "a1", intentId: "k9" }, journal)),
      run(lookupWrite(reduced, { tool: post.name, account: "a1", intentId: "k1" }, journal)),
    ].map(outcome);
    expect({ answers, lookups: lookups() }).toEqual({ answers: ["GrantDenied", "GrantDenied", "GrantDenied", "GrantDenied"], lookups: 0 });
  });

  test("withhold a held replay when the grant was reduced before delivery", () => {
    const { journal } = journalOf([[scope("k1"), committed]]);
    const call = { tool: send.name, account: "a1", intentId: "k1" };
    const held = run(lookupWrite(current(owner, "readWrite"), call, journal));
    expect([deliver(current(owner, "readWrite"), call, held), deliver(current(owner, "read"), call, held)]).toEqual([Result.succeed(held), Result.fail({ _tag: "GrantDenied" })]);
  });
});

describe("the attempt read by attempt id", () => {
  const handle = (attemptId: string, principal: Grant["principal"] = owner, tool = send.name): Scope => ({ ...scope(`k-${attemptId}`, principal), tool, attemptId });
  const both = (level: Level, a2: Level): Authorities => ({
    principal: principalIn(owner),
    grant: { principal: owner, selection: { kind: "namedAccounts" }, newTools: "level", known: [], entries: [{ kind: "account", account: "a1", integration: "site", level, exceptions: [] }, { kind: "account", account: "a2", integration: "site", level: a2, exceptions: [] }] },
    accounts: [{ kind: "account", account: "a1", integration: "site" }, { kind: "account", account: "a2", integration: "site" }],
    tools: [list, send, post],
  });
  const byHandle = (current: Authorities, attemptId: string, records: ReadonlyArray<readonly [Scope, AttemptRecord]>) => {
    const { journal, lookups } = journalOf(records);
    return { answer: outcome(run(readAttempt(reading(current), { attemptId }, journal))), lookups: lookups() };
  };

  test("returns the caller's committed write after one scoped lookup, and absence for a handle of another principal that the caller could write", () => {
    const foreign = byHandle({ ...current(other, "readWrite") }, "h1", [[handle("h1"), committed]]);
    expect({ own: byHandle(current(owner, "readWrite"), "h1", [[handle("h1"), committed]]), foreign }).toEqual({
      own: { answer: stated(committed), lookups: 1 },
      foreign: { answer: { state: "absent" }, lookups: 1 },
    });
  });

  test("denies the record when the recorded account lost write while another account kept it, and when the recorded tool is excepted beside an allowed alias", () => {
    const excepted: Authorities = {
      ...current(owner, "readWrite"),
      grant: { ...grantOf(owner, "readWrite"), entries: [{ kind: "account", account: "a1", integration: "site", level: "readWrite", exceptions: [send.name] }] },
    };
    expect({ reduced: byHandle(both("read", "readWrite"), "h1", [[handle("h1"), committed]]), excepted: byHandle(excepted, "h1", [[handle("h1"), committed]]) }).toEqual({
      reduced: { answer: "GrantDenied", lookups: 1 },
      excepted: { answer: "GrantDenied", lookups: 1 },
    });
  });

  test("denies a record without a recorded tool, and denies a caller without write anywhere before any lookup", () => {
    const unrecorded: Scope = { ...handle("h1"), unrecorded: true };
    const writeFirst: Authorities = { ...current(owner, "readWrite"), tools: [send, post, list] };
    expect({ unrecorded: byHandle(writeFirst, "h1", [[unrecorded, committed]]), revoked: byHandle(both("read", "none"), "h1", [[handle("h1"), committed]]) }).toEqual({
      unrecorded: { answer: "GrantDenied", lookups: 1 },
      revoked: { answer: "GrantDenied", lookups: 0 },
    });
  });
});

describe("the attempt read", () => {
  test("reports pending, then the committed receipt after a lost reply, and verified absence for an unused id and for a second principal", () => {
    const { journal, settle } = journalOf([[scope("k1"), { state: "pending" }]]);
    const read = (principal: Grant["principal"], intentId: string) => outcome(run(readAttempt(reading(current(principal, "readWrite")), { tool: send.name, account: "a1", intentId }, journal)));
    const pending = read(owner, "k1");
    settle(scope("k1"), committed);
    expect({ pending, settled: read(owner, "k1"), unused: read(owner, "k9"), second: read(other, "k1") }).toEqual({
      pending: { state: "pending", attemptId: "k1", principal: owner },
      settled: stated(committed),
      unused: { state: "absent" },
      second: { state: "absent" },
    });
  });

  test("names the attempt of a write whose outcome is unknown and the time from which a yes may repeat it", () => {
    const unclear: AttemptRecord = { state: "maybe_committed", retry: "check_first" };
    const { journal } = journalOf([[{ ...scope("k1"), attemptId: "h1" }, unclear]]);
    const read = (request: AttemptRequest) => outcome(run(readAttempt(reading(current(owner, "readWrite")), request, journal)));
    const known = { ...stated(unclear), attemptId: "h1", until: DateTime.makeUnsafe(settledAt + 60_000) };
    expect([read({ tool: send.name, account: "a1", intentId: "k1" }), read({ attemptId: "h1" })]).toEqual([known, known]);
  });

  test("says since when the journal knows writes, for an unused id and an unused attempt id alone, once it was started anew", () => {
    const { journal } = journalOf([[scope("k1"), committed]], { renewedAt: settledAt });
    const read = (request: AttemptRequest) => outcome(run(readAttempt(reading(current(owner, "readWrite")), request, journal)));
    const unknown = { state: "absent", journalSince: DateTime.makeUnsafe(settledAt) } as const;
    expect({ intent: read({ tool: send.name, account: "a1", intentId: "k9" }), attempt: read({ attemptId: "h9" }), known: read({ tool: send.name, account: "a1", intentId: "k1" }) }).toEqual({ intent: unknown, attempt: unknown, known: stated(committed) });
  });

  test("says for an unused intent id or attempt id up to when a write may be missing from an emptied record, with the later time after a new journal", () => {
    const read = (times: Parameters<typeof journalOf>[1], request: AttemptRequest = { tool: send.name, account: "a1", intentId: "k9" }, level: Level = "readWrite") => outcome(run(readAttempt(reading(current(owner, level)), request, journalOf([], times).journal)));
    const since = (at: number) => ({ state: "absent", journalSince: DateTime.makeUnsafe(at) }) as const;
    expect([read({ emptiedAt: 5 }), read({ emptiedAt: 5, renewedAt: 9 }), read({ emptiedAt: 9, renewedAt: 5 }), read({ emptiedAt: 5 }, { attemptId: "h9" }), read({ emptiedAt: 5 }, undefined, "read"), read({ emptiedAt: 5 }, { tool: list.name, account: "a1", intentId: "k9" }, "read")]).toEqual([since(5), since(9), since(9), since(5), "GrantDenied", "GrantDenied"]);
  });

  test("denies after revocation before the lookup and withholds the answer after revocation during delivery", () => {
    const { journal, lookups } = journalOf([[scope("k1"), committed]]);
    const request = { tool: send.name, account: "a1", intentId: "k1" };
    const before = [run(readAttempt(reading(current(owner, "read")), request, journal)), run(readAttempt(reading(current(owner, "none")), request, journal))].map(outcome);
    const lookupsBefore = lookups();
    const held = run(readAttempt(reading(current(owner, "readWrite")), request, journal));
    expect({ before, lookupsBefore, delivered: deliver(current(owner, "read"), request, held) }).toEqual({
      before: ["GrantDenied", "GrantDenied"],
      lookupsBefore: 0,
      delivered: Result.fail({ _tag: "GrantDenied" }),
    });
  });

  test("reads an unavailable journal as StoreLocked and a record the migration could not restore as OutcomeUnknown, never as absent", () => {
    const request = { tool: send.name, account: "a1", intentId: "k1" };
    const { journal } = journalOf([], { failure: { _tag: "StoreLocked" } });
    const restored = [recordOf(Option.some<StoredAttempt>({ state: "incomplete" })), recordOf(Option.none()), recordOf(Option.some(committed))].map((effect) => outcome(run(effect)));
    expect({ locked: outcome(run(readAttempt(reading(current(owner, "readWrite")), request, journal))), restored }).toEqual({
      locked: "StoreLocked",
      restored: ["OutcomeUnknown", Option.none(), Option.some(committed)],
    });
  });
});

describe("the attempt writer and settle time", () => {
  test("names the owner, desktop and each profile slug as the writer of its own scope", () => {
    const scopes: ReadonlyArray<JournalScope> = [scopeOf(ownerPrincipal), scopeOf({ _tag: "desktop" }), ...["default", "local", "local-user"].map((profile) => scopeOf(Result.getOrThrow(profileOf(profile))))];
    expect(scopes.map(writerOf)).toEqual([{ entry: "owner" }, { entry: "desktop" }, { entry: "stdio", profile: "default" }, { entry: "stdio", profile: "local" }, { entry: "stdio", profile: "local-user" }]);
  });

  test("names each kind of principal as the writer of its own scope, and a scope of none of them as unknown", () => {
    const issuer = "https://studio.tail1234.ts.net";
    const principals: ReadonlyArray<Grant["principal"]> = [
      { entry: "desktop" },
      { entry: "stdio", profile: "tailscale" },
      { entry: "tailscale", issuer, clientId: "A".repeat(22) },
      { entry: "tailscale", issuer: `${issuer}:8443`, clientId: "_-".repeat(11) },
    ];
    expect(principals.map((principal) => writerOf(scopeOf(principalIn(principal))))).toEqual([...principals]);
    const strange = [`tailscale/${issuer}`, `tailscale/${issuer}/short`, `tailscale/${issuer}/path/${"A".repeat(22)}`, `tailscale/${"A".repeat(22)}`, `${issuer}/${"A".repeat(22)}`, "tailscale/", "local-user/other", "Claude", ""];
    expect(strange.map(writerOf)).toEqual(strange.map(() => ({ entry: "unknown" })));
  });

  test("reports the time a write settled at a read one day later, and an outcome without a settle time as OutcomeUnknown", async () => {
    const request = { tool: send.name, account: "a1", intentId: "k1" };
    const read = (settled: Scope) => Effect.map(Effect.result(readAttempt(reading(current(owner, "readWrite")), request, journalOf([[settled, committed]]).journal)), outcome);
    const observed = await Effect.runPromise(
      Effect.andThen(TestClock.setTime(settledAt + 86_400_000), Effect.all({ timed: read(scope("k1")), untimed: read({ ...scope("k1"), settledAt: null }) })).pipe(Effect.provide(TestClock.layer())),
    );
    expect(observed).toEqual({ timed: stated(committed), untimed: "OutcomeUnknown" });
  });

  test("shows a committed value at the ceiling of a result, and above it by one byte or one row only that the value is too large, by intent and by handle", () => {
    const bare = JSON.stringify({ text: "" }).length;
    const bytes = (count: number) => ({ text: "x".repeat(count - bare) });
    const rows = (count: number) => ({ items: Array.from({ length: count }, () => 0) });
    const reads = (value: Schema.Json) => {
      const { journal } = journalOf([[{ ...scope("k1"), attemptId: "h1" }, { ...committed, value }]]);
      return [{ tool: send.name, account: "a1", intentId: "k1" }, { attemptId: "h1" }].map((request) => outcome(run(readAttempt(reading(current(owner, "readWrite")), request, journal))));
    };
    const [exactBytes, exactRows] = [bytes(ceilings.resultBytes), rows(ceilings.rows)];
    const twice = <A>(state: A) => [state, state];
    const withheld = { ...stated({ ...committed, value: null }), valueTooLarge: true as const };
    expect(reads(exactBytes)).toEqual(twice(stated({ ...committed, value: exactBytes })));
    expect(reads(exactRows)).toEqual(twice(stated({ ...committed, value: exactRows })));
    expect([reads(bytes(ceilings.resultBytes + 1)), reads(rows(ceilings.rows + 1))]).toEqual([twice(withheld), twice(withheld)]);
  });
});

describe("the attempt read under the current authority", () => {
  const ownerHeld: Authorities = { principal: ownerPrincipal, accounts: [{ kind: "account", account: "a1", integration: "site" }], tools: [list, send, post] };
  const request = { tool: send.name, account: "a1", intentId: "k1" };

  test("T1: gives the owner its own record with the owner as writer, by intent and by handle", () => {
    const owned: Scope = { principal: ownerPrincipal, account: "a1", integration: "site", tool: send.name, intentId: "k1", attemptId: "h1" };
    const { journal } = journalOf([[owned, committed]]);
    const read = (attempt: AttemptRequest) => outcome(run(readAttempt(reading(ownerHeld), attempt, journal)));
    const written = { ...committed, principal: { entry: "owner" } as const, settledAt: DateTime.makeUnsafe(settledAt) };
    expect({ byIntent: read(request), byHandle: read({ attemptId: "h1" }) }).toEqual({ byIntent: written, byHandle: written });
  });

  test("gives the owner the writes of the app as well, its own one first, and the app and an assistant neither", () => {
    const written = (principal: Scope["principal"], intentId: string, attemptId: string): Scope => ({ principal, account: "a1", integration: "site", tool: send.name, intentId, attemptId });
    const { journal } = journalOf([
      [written({ _tag: "desktop" }, "k1", "h1"), { ...committed, receipt: "app" }],
      [written({ _tag: "desktop" }, "k2", "h2"), { ...committed, receipt: "app" }],
      [written(ownerPrincipal, "k2", "h3"), { ...committed, receipt: "owner" }],
    ]);
    const receipts = (by: Authorities) =>
      [{ ...request, intentId: "k1" }, { ...request, intentId: "k2" }, { attemptId: "h1" }, { attemptId: "h3" }].map((attempt) => {
        const state = outcome(run(readAttempt(reading(by), attempt, journal)));
        return typeof state === "string" ? state : state.state === "committed" ? [state.receipt, state.principal.entry] : state.state;
      });
    expect({ owner: receipts(ownerHeld), app: receipts(current({ entry: "desktop" }, "readWrite")), assistant: receipts(current(owner, "readWrite")) }).toEqual({
      owner: [["app", "desktop"], ["owner", "owner"], ["app", "desktop"], ["owner", "owner"]],
      app: [["app", "desktop"], ["app", "desktop"], ["app", "desktop"], "absent"],
      assistant: ["absent", "absent", "absent", "absent"],
    });
  });

  test("tells the owner up to when a write of the app may be missing, and an assistant nothing of the app, by intent and by handle", () => {
    const { journal } = journalOf([]);
    const emptied = (scope: JournalScope, accounts: Array<string | undefined>): Journal => ({ ...journal, emptiedAt: (authority, asked) => Effect.sync(() => (accounts.push(authority?.account), asked === scope ? 2000 : undefined)) });
    const since = { state: "absent", journalSince: DateTime.makeUnsafe(2000) } as const;
    const [app, own] = [scopeOf({ _tag: "desktop" }), scopeOf(ownerPrincipal)];
    for (const [asked, account] of [[request, request.account], [{ attemptId: "h9" }, undefined]] as const) {
      const accounts: Array<string | undefined> = [];
      const read = (by: Authorities, scope: JournalScope) => outcome(run(readAttempt(reading(by), asked, emptied(scope, accounts))));
      expect([read(ownerHeld, app), read(ownerHeld, own), read(current(owner, "readWrite"), app)]).toEqual([since, since, { state: "absent" }]);
      expect(new Set(accounts)).toEqual(new Set([account]));
    }
  });

  test("T2: refuses the record when the grant is revoked inside the lookup, by intent and by handle", () => {
    const read = (attempt: AttemptRequest) => {
      let live = current(owner, "readWrite");
      const { journal, lookups } = journalOf([[{ ...scope("k1"), attemptId: "h1" }, committed]], { during: Effect.sync(() => void (live = current(owner, "read"))) });
      return { answer: outcome(run(readAttempt(fencedBy(Effect.sync(() => live)), attempt, journal))), lookups: lookups() };
    };
    expect({ byIntent: read(request), byHandle: read({ attemptId: "h1" }) }).toEqual({ byIntent: { answer: "GrantDenied", lookups: 1 }, byHandle: { answer: "GrantDenied", lookups: 1 } });
  });

  test("T3: reads one intent id written by the owner and by the profiles local, local-user and default as four records, each with its own writer", () => {
    const profiles = ["local", "local-user", "default"].map((profile) => Result.getOrThrow(profileOf(profile)));
    const receiptOf = (principal: Scope["principal"]) => `r-${scopeOf(principal)}`;
    const principals = [ownerPrincipal, ...profiles];
    const { journal } = journalOf(principals.map((principal) => [{ principal, account: "a1", integration: "site", tool: send.name, intentId: "k1" }, { ...committed, receipt: receiptOf(principal) }]));
    const held = (principal: Scope["principal"]): Authorities =>
      principal._tag === "owner" ? ownerHeld : current({ entry: "stdio", profile: scopeOf(principal) }, "readWrite");
    const reads = principals.map((principal) => outcome(run(readAttempt(reading(held(principal)), request, journal))));
    expect(reads).toEqual([
      { ...committed, receipt: "r-local-user/local", principal: { entry: "owner" } as const, settledAt: DateTime.makeUnsafe(settledAt) },
      ...["local", "local-user", "default"].map((profile) => stated({ ...committed, receipt: `r-${profile}` }, { entry: "stdio", profile })),
    ]);
  });
});

describe("the attempt of a registration", () => {
  const issuer = "https://studio.tail1234.ts.net";
  const first = { entry: "tailscale", issuer, clientId: "A".repeat(22) } as const;
  const second = { entry: "tailscale", issuer, clientId: "B".repeat(22) } as const;
  const named = { entry: "stdio", profile: "claude" } as const;

  test("T4: is read by that registration alone, and is absent for another one and for a stdio profile, by intent and by handle", () => {
    const { journal } = journalOf([[{ principal: principalIn(first), account: "a1", integration: "site", tool: send.name, intentId: "k1", attemptId: "h1" }, committed]]);
    const read = (principal: Grant["principal"]) =>
      [{ tool: send.name, account: "a1", intentId: "k1" }, { attemptId: "h1" }].map((request) => outcome(run(readAttempt(reading(current(principal, "readWrite")), request, journal))));
    const own = { ...committed, principal: first, settledAt: DateTime.makeUnsafe(settledAt) };
    const absent = { state: "absent" as const };
    expect({ first: read(first), second: read(second), named: read(named) }).toEqual({ first: [own, own], second: [absent, absent], named: [absent, absent] });
  });
});

describe("the attempt list under the current authority", () => {
  const profile = { entry: "stdio", profile: "default" } as const;
  const send: CurrentTool = { name: "site_message_send", effect: "write", integration: "site" };
  const show: CurrentTool = { name: "site_message_show", effect: "read", integration: "site" };
  const current = (level: Level): Authorities => ({
    principal: Result.getOrThrow(principalOf(profile)),
    grant: { principal: profile, selection: { kind: "namedAccounts" }, newTools: "level", known: [], entries: [{ kind: "account", account: "a1", integration: "site", level, exceptions: [] }] } satisfies Grant,
    accounts: [{ kind: "account", account: "a1", integration: "site" }],
    tools: [send, show],
  });
  const counting = (during: Effect.Effect<void>) => {
    let lookups = 0;
    const journal: Journal = {
      find: () => Effect.succeed(Option.none()),
      resolve: () => Effect.succeed(Option.none()),
      renewedAt: Effect.succeed(undefined),
      emptiedAt: () => Effect.succeed(undefined),
      list: () => Effect.andThen(during, Effect.sync(() => ((lookups += 1), [{ attemptId: "h1", state: "committed" as const }]))),
    };
    return { journal, lookups: () => lookups };
  };
  const listed = (authorities: Effect.Effect<Authorities>, journal: Journal, tool = send) => {
    const result = Effect.runSync(Effect.result(listAttempts(fencedBy(authorities), { tool: tool.name, account: "a1", limit: 20 }, journal)));
    return Result.isSuccess(result) ? result.success : result.failure._tag;
  };

  test("L6: needs the write grant on a write tool before the lookup and again after it", () => {
    const read = counting(Effect.void);
    const readOnly = listed(Effect.succeed(current("read")), read.journal);
    const reads = counting(Effect.void);
    const readTool = listed(Effect.succeed(current("readWrite")), reads.journal, show);
    let live = current("readWrite");
    const revoked = counting(Effect.sync(() => void (live = current("read"))));
    const duringLookup = listed(Effect.sync(() => live), revoked.journal);
    const granted = counting(Effect.void);
    const written = listed(Effect.succeed(current("readWrite")), granted.journal);
    expect({ readOnly: [readOnly, read.lookups()], readTool: [readTool, reads.lookups()], duringLookup: [duringLookup, revoked.lookups()], written: [written, granted.lookups()] }).toEqual({
      readOnly: ["GrantDenied", 0],
      readTool: ["GrantDenied", 0],
      duringLookup: ["GrantDenied", 1],
      written: [{ attempts: [{ attemptId: "h1", state: "committed" }] }, 1],
    });
  });
});

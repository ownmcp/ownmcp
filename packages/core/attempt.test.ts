import { describe, expect, test } from "bun:test";
import type { Grant, Level } from "@ownmcp/contracts/grant";
import { Effect, Option, Result } from "effect";
import { type AttemptRecord, type Authorities, deliver, lookupWrite, readAttempt, recordOf } from "./attempt.ts";
import type { CurrentTool } from "./grant.ts";
import type { StoredAttempt } from "./journal.ts";
import { journalOf, type Scope } from "./test/attempt-journal.ts";

const owner = { entry: "stdio", profile: "default" } as const;
const other = { entry: "stdio", profile: "other" } as const;
const send: CurrentTool = { name: "site_message_send", effect: "write", integration: "site" };
const post: CurrentTool = { name: "site_message_post", effect: "write", integration: "site" };
const list: CurrentTool = { name: "site_messages_list", effect: "read", integration: "site" };

const grantOf = (principal: Grant["principal"], level: Level): Grant => ({
  principal,
  selection: { kind: "allAccounts", defaultLevel: "readWrite" },
  tools: { kind: "all" },
  entries: [{ kind: "account", account: "a1", integration: "site", level, exceptions: [] }],
});

const current = (principal: Grant["principal"], level: Level): Authorities => ({ grant: grantOf(principal, level), accounts: [{ kind: "account", account: "a1", integration: "site" }], tools: [list, send, post] });

const scope = (intentId: string, principal: Grant["principal"] = owner): Scope => ({ principal, account: "a1", integration: "site", tool: send.name, intentId });

const committed: AttemptRecord = { state: "committed", receipt: "r-1", value: { id: "m-1" }, continuation: { read: "site_messages_list", id: "m-1" } };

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
    grant: { principal: owner, selection: { kind: "namedAccounts" }, tools: { kind: "all" }, entries: [{ kind: "account", account: "a1", integration: "site", level, exceptions: [] }, { kind: "account", account: "a2", integration: "site", level: a2, exceptions: [] }] },
    accounts: [{ kind: "account", account: "a1", integration: "site" }, { kind: "account", account: "a2", integration: "site" }],
    tools: [list, send, post],
  });
  const byHandle = (current: Authorities, attemptId: string, records: ReadonlyArray<readonly [Scope, AttemptRecord]>) => {
    const { journal, lookups } = journalOf(records);
    return { answer: outcome(run(readAttempt(current, { attemptId }, journal))), lookups: lookups() };
  };

  test("returns the caller's committed write after one scoped lookup, and absence for a handle of another principal that the caller could write", () => {
    const foreign = byHandle({ ...current(other, "readWrite") }, "h1", [[handle("h1"), committed]]);
    expect({ own: byHandle(current(owner, "readWrite"), "h1", [[handle("h1"), committed]]), foreign }).toEqual({
      own: { answer: committed, lookups: 1 },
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
    const read = (principal: Grant["principal"], intentId: string) => outcome(run(readAttempt(current(principal, "readWrite"), { tool: send.name, account: "a1", intentId }, journal)));
    const pending = read(owner, "k1");
    settle(scope("k1"), committed);
    expect({ pending, settled: read(owner, "k1"), unused: read(owner, "k9"), second: read(other, "k1") }).toEqual({
      pending: { state: "pending" },
      settled: committed,
      unused: { state: "absent" },
      second: { state: "absent" },
    });
  });

  test("denies after revocation before the lookup and withholds the answer after revocation during delivery", () => {
    const { journal, lookups } = journalOf([[scope("k1"), committed]]);
    const request = { tool: send.name, account: "a1", intentId: "k1" };
    const before = [run(readAttempt(current(owner, "read"), request, journal)), run(readAttempt(current(owner, "none"), request, journal))].map(outcome);
    const lookupsBefore = lookups();
    const held = run(readAttempt(current(owner, "readWrite"), request, journal));
    expect({ before, lookupsBefore, delivered: deliver(current(owner, "read"), request, held) }).toEqual({
      before: ["GrantDenied", "GrantDenied"],
      lookupsBefore: 0,
      delivered: Result.fail({ _tag: "GrantDenied" }),
    });
  });

  test("reads an unavailable journal as StoreLocked and a record the migration could not restore as OutcomeUnknown, never as absent", () => {
    const request = { tool: send.name, account: "a1", intentId: "k1" };
    const { journal } = journalOf([], { _tag: "StoreLocked" });
    const restored = [recordOf(Option.some<StoredAttempt>({ state: "incomplete" })), recordOf(Option.none()), recordOf(Option.some(committed))].map((effect) => outcome(run(effect)));
    expect({ locked: outcome(run(readAttempt(current(owner, "readWrite"), request, journal))), restored }).toEqual({
      locked: "StoreLocked",
      restored: ["OutcomeUnknown", Option.none(), Option.some(committed)],
    });
  });
});

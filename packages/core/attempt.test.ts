import { describe, expect, test } from "bun:test";
import { Effect, Result, Schema } from "effect";
import { type AttemptRecord, type Authorities, deliver, IntentId, lookupWrite, readAttempt } from "./attempt.ts";
import type { CurrentTool, Grant, Level } from "./grant.ts";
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
  entries: [{ account: "a1", integration: "site", level, exceptions: [] }],
});

const current = (principal: Grant["principal"], level: Level): Authorities => ({ grant: grantOf(principal, level), accounts: [{ account: "a1", integration: "site" }], tools: [list, send, post] });

const scope = (intentId: string, principal: Grant["principal"] = owner): Scope => ({ principal, account: "a1", integration: "site", tool: send.name, intentId });

const committed: AttemptRecord = { state: "committed", receipt: "r-1", value: { id: "m-1" }, continuation: { read: "site_messages_list", id: "m-1" } };

const run = <A, E>(effect: Effect.Effect<A, E>) => Effect.runSync(Effect.result(effect));

const outcome = <A, E extends { readonly _tag: string }>(result: Result.Result<A, E>) => Result.match(result, { onFailure: (error): A | string => error._tag, onSuccess: (value): A | string => value });

describe("write lookups", () => {
  test("deny an equal write, a changed write under a known id, an unused id and an alias after a reduction to read, with one answer and zero lookups (rows 1419, 1421)", () => {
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

  test("withhold a held replay when the grant was reduced before delivery (row 1419)", () => {
    const { journal } = journalOf([[scope("k1"), committed]]);
    const call = { tool: send.name, account: "a1", intentId: "k1" };
    const held = run(lookupWrite(current(owner, "readWrite"), call, journal));
    expect([deliver(current(owner, "readWrite"), call, held), deliver(current(owner, "read"), call, held)]).toEqual([Result.succeed(held), Result.fail({ _tag: "GrantDenied" })]);
  });
});

describe("the attempt read", () => {
  test("reports pending, then the committed receipt after a lost reply, and verified absence for an unused id and for a second principal (row 1422)", () => {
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

  test("denies after revocation before the lookup and withholds the answer after revocation during delivery (row 1422)", () => {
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

  test("takes intent ids of 1 to 128 ASCII letters, digits, underscores and hyphens", () => {
    const valid = Schema.is(IntentId);
    expect(["a", "A-z_09", "x".repeat(128), "", "x".repeat(129), "é", "a b", "a.b"].map(valid)).toEqual([true, true, true, false, false, false, false, false]);
  });
});

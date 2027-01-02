import { describe, expect, test } from "bun:test";
import { createDecipheriv } from "node:crypto";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { AttemptRecord } from "@ownmcp.dev/contracts/attempt";
import { Cause, Effect, Equal, Exit, Option, Result, Schema } from "effect";
import { TestClock } from "effect/testing";
import { ArrivedCall, type Call, calling } from "./call-order.ts";
import type { Cooldown } from "./executor.ts";
import { owner, profileOf, scopeOf } from "./grant.ts";
import { type Admission, type Budget, type Budgets, type Journal, type Settlement, journalMigrations, type ListedAttempt, markRenewed, type RoleReservation, sealedSpan, type Step } from "./journal.ts";
import { advance, budgetOf, carrier, day, hour, journalKey, migrationsBefore, readOf, runAt, sealed, start, withJournal, withOlderJournal, withSql, writeOf } from "./test/journal-store.ts";
import { dataVersion, offsetAt, offsetChanges, type TimeZone } from "./time.ts";
import { periodWindow, zonedBudget } from "./windows.ts";

const scratch = async <A>(use: (file: string) => Promise<A>) => {
  const directory = await mkdtemp(path.join(tmpdir(), "ownmcp-journal-test-"));
  try {
    return await use(path.join(directory, "dispatch.sqlite"));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
};

const fresh = { generation: "fresh" } as const;
const names = { class: "message", route: "send" };
const sent = (journal: Journal, claim: string) => journal.handoff(claim, Effect.void);
const committed = (journal: Journal, claim: string) => Effect.andThen(sent(journal, claim), journal.settle(claim, { outcome: "committed" }, "succeeded"));

describe("multi-key admission", () => {
  test("each key one unit short refuses with every balance unchanged, and a full budget holds one claim with the vector 2, 3, 3", async () => {
    await scratch((file) =>
      runAt(
        withJournal(
          file,
          (journal) =>
            Effect.gen(function* () {
              const task = writeOf({ weight: 2, requests: 3 });
              const short = [budgetOf({ classLimit: 1, routeLimit: 3, dayLimit: 3 }), budgetOf({ classLimit: 2, routeLimit: 2, dayLimit: 3 }), budgetOf({ classLimit: 2, routeLimit: 3, dayLimit: 2 })];
              const refusals = yield* Effect.forEach(short, (budget) => Effect.flip(journal.admit(budget, task)));
              expect(refusals).toMatchObject([{ _tag: "LimitReached", key: "class" }, { _tag: "LimitReached", key: "route" }, { _tag: "LimitReached", key: "day" }]);
              const exact = budgetOf({ classLimit: 2, routeLimit: 3, dayLimit: 3 });
              expect(yield* journal.balances("account-a", exact, names)).toMatchObject({ class: { spent: 0 }, route: { spent: 0 }, day: { spent: 0 } });
              expect(yield* journal.claims).toEqual([]);
              expect((yield* journal.admit(exact, task))._tag).toBe("Claimed");
              expect(yield* journal.balances("account-a", exact, names)).toMatchObject({ class: { spent: 2 }, route: { spent: 3 }, day: { spent: 3 } });
              expect((yield* journal.claims).length).toBe(1);
            }),
          fresh,
        ),
      ),
    );
  });

  test("two contenders for the last route slot and for the last day unit: one claim each time", async () => {
    await scratch((file) =>
      runAt(
        Effect.gen(function* () {
          const yielding = { options: { at: (step: Step) => (step === "class" ? Effect.yieldNow : Effect.void) } };
          const race = (journal: Journal, budget: ReturnType<typeof budgetOf>, account: string) =>
            Effect.map(
              Effect.all(
                [journal.admit(budget, writeOf({ account, identity: `${account}-1` })), journal.admit(budget, writeOf({ account, identity: `${account}-2` }))].map((admission) => Effect.result(admission)),
                { concurrency: 2 },
              ),
              (results) => results.map((result) => (result._tag === "Success" ? result.success._tag : `${result.failure._tag}`)).toSorted(),
            );
          const slot = yield* withJournal(file, (journal) => race(journal, budgetOf({ routeLimit: 1 }), "account-a"), { ...fresh, ...yielding });
          const unit = yield* withJournal(file, (journal) => race(journal, budgetOf({ dayLimit: 1 }), "account-b"), yielding);
          expect({ slot, unit }).toEqual({ slot: ["Claimed", "LimitReached"], unit: ["Claimed", "LimitReached"] });
          expect(yield* withJournal(file, (journal) => Effect.map(journal.claims, (claims) => claims.map(({ account }) => account).toSorted()))).toEqual(["account-a", "account-b"]);
        }),
      ),
    );
  });

  test("class limit 2 refuses the third call with the window end, a share of one half of 8 refuses the fifth with share, both after a reopen", async () => {
    await scratch((file) =>
      runAt(
        Effect.gen(function* () {
          const two = budgetOf({ classLimit: 2 });
          yield* withJournal(file, (journal) => Effect.forEach([1, 2], () => journal.admit(two, readOf({ class: "two" }))).pipe(Effect.asVoid), fresh);
          const third = yield* withJournal(file, (journal) => Effect.flip(journal.admit(two, readOf({ class: "two" }))));
          expect(third).toMatchObject({ _tag: "LimitReached", key: "class", resetAt: start + hour, share: false });
          const eight = budgetOf({ classLimit: 8 });
          yield* withJournal(file, (journal) =>
            Effect.gen(function* () {
              yield* journal.setShare("account-a", "class", "message", 1, 2);
              yield* Effect.forEach([1, 2, 3, 4], (n) => journal.admit(eight, writeOf({ identity: `share-${n}` })));
            }),
          );
          const fifth = yield* withJournal(file, (journal) => Effect.flip(journal.admit(eight, writeOf({ identity: "share-5" }))));
          expect(fifth).toMatchObject({ _tag: "LimitReached", key: "class", resetAt: start + hour, share: true });
          expect(yield* withJournal(file, (journal) => journal.balances("account-a", eight, names))).toMatchObject({ class: { limit: 8, effective: 4, shared: true, spent: 4 } });
        }),
      ),
    );
  });

  test("a settled slot is reused 60 s after its last use and not 1 ms earlier", async () => {
    await scratch((file) =>
      runAt(
        withJournal(
          file,
          (journal) =>
            Effect.gen(function* () {
              const one = budgetOf({ routeLimit: 1 });
              const first = yield* journal.admit(one, readOf());
              yield* journal.handoff(first.claim.id, journal.spend(first.claim.id));
              yield* journal.settle(first.claim.id, { outcome: "committed" }, "succeeded");
              yield* advance(59_999);
              expect(yield* Effect.flip(journal.admit(one, readOf()))).toMatchObject({ _tag: "LimitReached", key: "route", resetAt: start + 60_000 });
              yield* advance(1);
              expect((yield* journal.admit(one, readOf()))._tag).toBe("Claimed");
            }),
          fresh,
        ),
      ),
    );
  });

  test("a day total reached over two routes below their own limits refuses the next call with key day after a reopen, counters unchanged", async () => {
    await scratch((file) =>
      runAt(
        Effect.gen(function* () {
          const budget = budgetOf({ dayLimit: 2, routeLimit: 10 });
          const routes = { a: { class: "message", route: "send" }, b: { class: "message", route: "post" } };
          yield* withJournal(file, (journal) => Effect.forEach(Object.values(routes), ({ route }) => journal.admit(budget, writeOf({ route, identity: route }))), fresh);
          const counters = (journal: Journal) => Effect.all([journal.balances("account-a", budget, routes.a), journal.balances("account-a", budget, routes.b), Effect.map(journal.claims, (claims) => claims.length)]);
          const [before, refusal, after] = yield* withJournal(file, (journal) => Effect.all([counters(journal), Effect.flip(journal.admit(budget, writeOf({ route: routes.a.route, identity: "third" }))), counters(journal)]));
          expect(refusal).toMatchObject({ _tag: "LimitReached", key: "day" });
          expect(before).toMatchObject([{ class: { spent: 2 }, route: { spent: 1 }, day: { spent: 2 } }, { route: { spent: 1 }, day: { spent: 2 } }, 2]);
          expect(after).toEqual(before);
        }),
      ),
    );
  });

  test("a stored cooldown refuses a write 1 s before its deadline with no claim, survives a reopen and admits at the deadline", async () => {
    await scratch((file) =>
      runAt(
        Effect.gen(function* () {
          const until = start + 60_000;
          yield* withJournal(file, (journal) => journal.coolDown("account-a", "https://fixture.test", { until: until, untilOrigin: "provider" }), fresh);
          yield* advance(59_000);
          const refused = yield* withJournal(file, (journal) => Effect.all([Effect.flip(journal.admit(budgetOf(), writeOf())), journal.claims]));
          expect(refused).toEqual([expect.objectContaining({ _tag: "CoolingDown", until }), []]);
          yield* advance(1_000);
          expect(yield* withJournal(file, (journal) => Effect.map(journal.admit(budgetOf(), readOf()), ({ _tag }) => _tag))).toBe("Claimed");
        }),
      ),
    );
  });

  test("two running calls that end with a hold of one hour and one of 60 s, in either order, keep the next call waiting for the whole hour, with the source of the hour", async () => {
    const waiting = (holds: ReadonlyArray<Cooldown>) =>
      scratch((file) =>
        runAt(
          withJournal(
            file,
            (journal) =>
              Effect.gen(function* () {
                const running = yield* Effect.forEach(holds, (hold) => Effect.map(journal.admit(budgetOf(), writeOf({ identity: `held ${hold.until}` })), ({ claim }) => ({ id: claim.id, hold })));
                yield* Effect.forEach(running, ({ id, hold }) => Effect.andThen(sent(journal, id), journal.settle(id, { outcome: "rejected", cooldown: hold }, "cooldown")));
                yield* advance(hour - 1);
                const refused = yield* Effect.flip(journal.admit(budgetOf(), readOf()));
                yield* advance(1);
                return [refused._tag === "CoolingDown" && [refused.until - start, refused.untilOrigin], (yield* journal.admit(budgetOf(), readOf()))._tag];
              }),
            fresh,
          ),
        ),
      );
    const [long, short]: readonly [Cooldown, Cooldown] = [{ until: start + hour, untilOrigin: "core" }, { until: start + 60_000, untilOrigin: "provider" }];
    expect([await waiting([long, short]), await waiting([short, long])]).toEqual([[[hour, "core"], "Claimed"], [[hour, "core"], "Claimed"]]);
  });

  test("a cooldown from before its source was stored still refuses until its end with an unknown source, and a longer one brings its own", async () => {
    const before = migrationsBefore("7_cooldown_source");
    const observed = await scratch((file) =>
      runAt(
        Effect.gen(function* () {
          yield* withSql(file, before, (sql) => sql`INSERT INTO cooldown (account, origin, until) VALUES ('account-a', 'https://fixture.test', ${start + 60_000})`, "fresh");
          const asked = (journal: Journal) => Effect.map(Effect.flip(journal.admit(budgetOf(), readOf())), (failure) => failure._tag === "CoolingDown" && [failure.until - start, failure.untilOrigin]);
          yield* advance(59_999);
          const kept = yield* withJournal(file, asked);
          const longer = yield* withJournal(file, (journal) => Effect.andThen(journal.coolDown("account-a", "https://fixture.test", { until: start + hour, untilOrigin: "provider" }), asked(journal)));
          return { kept, longer };
        }),
      ),
    );
    expect(observed).toEqual({ kept: [60_000, "unknown"], longer: [hour, "provider"] });
  });
});

describe("write identity", () => {
  test("an intent resolves to its first record per scope and account, and a changed identity under it conflicts", async () => {
    await scratch((file) =>
      runAt(
        withJournal(
          file,
          (journal) =>
            Effect.gen(function* () {
              const budget = budgetOf();
              const first = yield* journal.admit(budget, writeOf({ intent: "i-1" }));
              yield* committed(journal, first.claim.id);
              const again = yield* journal.admit(budget, writeOf({ intent: "i-1" }));
              expect(again).toMatchObject({ _tag: "Duplicate", claim: { id: first.claim.id, outcome: "committed" } });
              expect(yield* Effect.flip(journal.admit(budget, writeOf({ intent: "i-1", identity: "identity-2" })))).toMatchObject({ _tag: "IntentConflict", claim: first.claim.id });
              const tags = yield* Effect.forEach([writeOf({ intent: "i-2" }), writeOf({ intent: "i-1", scope: "profile-2" }), writeOf({ intent: "i-1", account: "account-b" })], (admission) =>
                Effect.map(journal.admit(budget, admission), ({ _tag }) => _tag),
              );
              expect(tags).toEqual(["Claimed", "Claimed", "Claimed"]);
              expect(yield* journal.balances("account-a", budget, names)).toMatchObject({ class: { spent: 3 } });
            }),
          fresh,
        ),
      ),
    );
  });

  test("equal content without an intent is a duplicate 599 s after settlement and a new claim at 600 s, and another profile never sees it", async () => {
    await scratch((file) =>
      runAt(
        withJournal(
          file,
          (journal) =>
            Effect.gen(function* () {
              const budget = budgetOf();
              const first = yield* journal.admit(budget, writeOf());
              yield* committed(journal, first.claim.id);
              yield* advance(599_000);
              expect(yield* journal.admit(budget, writeOf())).toMatchObject({ _tag: "Duplicate", claim: { id: first.claim.id } });
              expect((yield* journal.admit(budget, writeOf({ scope: "profile-2" })))._tag).toBe("Claimed");
              yield* advance(1_000);
              const later = yield* journal.admit(budget, writeOf());
              expect(later._tag).toBe("Claimed");
              expect(later.claim.id).not.toBe(first.claim.id);
            }),
          fresh,
        ),
      ),
    );
  });

  test("a maybe_committed write later settled as committed keeps equal content a duplicate until 600 s after that commit, not after its dispatch", async () => {
    await scratch((file) =>
      runAt(
        withJournal(
          file,
          (journal) =>
            Effect.gen(function* () {
              const budget = budgetOf();
              const first = yield* journal.admit(budget, writeOf());
              yield* sent(journal, first.claim.id);
              yield* journal.settle(first.claim.id, { outcome: "maybe_committed" }, "outcomeUnknown");
              yield* advance(900_000);
              yield* journal.settle(first.claim.id, { outcome: "committed" }, "succeeded");
              yield* advance(599_000);
              const duplicate = yield* journal.admit(budget, writeOf());
              const counted = { claims: (yield* journal.claims).length, balances: yield* journal.balances("account-a", budget, names) };
              expect({ duplicate, counted }).toMatchObject({ duplicate: { _tag: "Duplicate", claim: { id: first.claim.id } }, counted: { claims: 1, balances: { class: { spent: 1 }, day: { spent: 1 } } } });
              yield* advance(1_000);
              const later = yield* journal.admit(budget, writeOf());
              expect(later._tag).toBe("Claimed");
              expect(later.claim.id).not.toBe(first.claim.id);
            }),
          fresh,
        ),
      ),
    );
  });

  test("equal content without an intent stays a duplicate of an in-flight, maybe_committed or recovered write 600 s later, with no new claim or debit", async () => {
    await scratch((file) =>
      runAt(
        Effect.gen(function* () {
          const budget = budgetOf();
          const sentAs = (journal: Journal, identity: string) => Effect.tap(Effect.map(journal.admit(budget, writeOf({ identity })), ({ claim }) => claim.id), (claim) => sent(journal, claim));
          const reopened = yield* withJournal(
            file,
            (journal) =>
              Effect.gen(function* () {
                const unknown = yield* sentAs(journal, "unknown");
                yield* journal.settle(unknown, { outcome: "maybe_committed" }, "outcomeUnknown");
                return [
                  ["unknown", unknown],
                  ["recovered", yield* sentAs(journal, "recovered")],
                ] as const;
              }),
            fresh,
          );
          const retried = yield* withJournal(file, (journal) =>
            Effect.gen(function* () {
              yield* journal.recover;
              const originals = [...reopened, ["in-flight", yield* sentAs(journal, "in-flight")] as const];
              yield* advance(600_000);
              const entries = yield* Effect.forEach(originals, ([identity, id]) => Effect.map(journal.admit(budget, writeOf({ identity })), ({ _tag, claim }) => ({ identity, _tag, same: claim.id === id })));
              return { entries, claims: (yield* journal.claims).length, balances: yield* journal.balances("account-a", budget, names) };
            }),
          );
          expect(retried).toMatchObject({
            entries: ["unknown", "recovered", "in-flight"].map((identity) => ({ identity, _tag: "Duplicate", same: true })),
            claims: 3,
            balances: { class: { spent: 3 }, day: { spent: 3 } },
          });
        }),
      ),
    );
  });

  test("repeatOf naming a claimed, in-flight or just lost write refuses as open with no claim or debit, names a settled one and one lost a minute ago, and is invalid for a released one", async () => {
    await scratch((file) =>
      runAt(
        withJournal(
          file,
          (journal) =>
            Effect.gen(function* () {
              const budget = budgetOf();
              const original = yield* journal.admit(budget, writeOf());
              const repeat = writeOf({ repeatOf: original.claim.id });
              const refused = () => Effect.map(Effect.flip(journal.admit(budget, repeat)), ({ _tag }) => _tag);
              const pending = yield* refused();
              yield* sent(journal, original.claim.id);
              const inFlight = yield* refused();
              yield* journal.settle(original.claim.id, { outcome: "maybe_committed" }, "outcomeUnknown");
              const unknown = yield* refused();
              expect({ pending, inFlight, unknown }).toEqual({ pending: "RepeatOpen", inFlight: "RepeatOpen", unknown: "RepeatOpen" });
              expect((yield* journal.claims).map(({ id }) => id)).toEqual([original.claim.id]);
              expect(yield* journal.balances("account-a", budget, names)).toMatchObject({ class: { spent: 1 }, day: { spent: 1 } });
              yield* advance(60_000);
              const yes = yield* journal.admit(budget, repeat);
              expect(yes).toMatchObject({ _tag: "Claimed", claim: { repeatOf: original.claim.id } });
              yield* journal.release(yes.claim.id, "sessionLost");
              yield* journal.settle(original.claim.id, { outcome: "committed" }, "succeeded");
              expect(yield* journal.admit(budget, repeat)).toMatchObject({ claim: { repeatOf: original.claim.id } });
              const unsent = yield* journal.admit(budget, writeOf({ identity: "identity-2" }));
              yield* journal.release(unsent.claim.id, "sessionLost");
              expect(yield* Effect.flip(journal.admit(budget, writeOf({ identity: "identity-2", repeatOf: unsent.claim.id })))).toMatchObject({ _tag: "RepeatInvalid" });
            }),
          fresh,
        ),
      ),
    );
  });

  test("an ordinary retry resolves to the original and never to its repeat, and ages out with the original's window", async () => {
    await scratch((file) =>
      runAt(
        withJournal(
          file,
          (journal) =>
            Effect.gen(function* () {
              const budget = budgetOf();
              const original = yield* journal.admit(budget, writeOf());
              yield* committed(journal, original.claim.id);
              yield* advance(1_000);
              const repeat = yield* journal.admit(budget, writeOf({ repeatOf: original.claim.id }));
              yield* committed(journal, repeat.claim.id);
              yield* advance(1_000);
              expect(yield* journal.admit(budget, writeOf())).toMatchObject({ _tag: "Duplicate", claim: { id: original.claim.id } });
              yield* advance(598_000);
              const later = yield* journal.admit(budget, writeOf());
              expect(later._tag).toBe("Claimed");
              expect([original.claim.id, repeat.claim.id]).not.toContain(later.claim.id);
              expect(yield* journal.admit(budget, writeOf({ repeatOf: original.claim.id }))).toMatchObject({ _tag: "Duplicate", claim: { id: repeat.claim.id } });
            }),
          fresh,
        ),
      ),
    );
  });

  test("repeatOf admits one further claim, concurrent equal repeats share it, and foreign or forged references refuse", async () => {
    await scratch((file) =>
      runAt(
        withJournal(
          file,
          (journal) =>
            Effect.gen(function* () {
              const budget = budgetOf();
              const original = yield* journal.admit(budget, writeOf());
              yield* committed(journal, original.claim.id);
              const repeat = yield* journal.admit(budget, writeOf({ repeatOf: original.claim.id }));
              expect(repeat._tag).toBe("Claimed");
              yield* committed(journal, repeat.claim.id);
              expect(yield* journal.admit(budget, writeOf({ repeatOf: original.claim.id }))).toMatchObject({ _tag: "Duplicate", claim: { id: repeat.claim.id, repeatOf: original.claim.id } });
              const other = yield* journal.admit(budget, writeOf({ identity: "identity-3" }));
              yield* committed(journal, other.claim.id);
              const both = yield* Effect.all([journal.admit(budget, writeOf({ identity: "identity-3", repeatOf: other.claim.id })), journal.admit(budget, writeOf({ identity: "identity-3", repeatOf: other.claim.id }))], { concurrency: 2 });
              expect(new Set(both.map(({ claim }) => claim.id)).size).toBe(1);
              const before = (yield* journal.claims).length;
              const invalid = yield* Effect.forEach(
                [writeOf({ scope: "profile-2", repeatOf: original.claim.id }), writeOf({ operation: "post.create", repeatOf: original.claim.id }), writeOf({ identity: "identity-9", repeatOf: original.claim.id }), writeOf({ repeatOf: "forged" })],
                (admission) => Effect.map(Effect.flip(journal.admit(budget, admission)), ({ _tag }) => _tag),
              );
              expect(invalid).toEqual(["RepeatInvalid", "RepeatInvalid", "RepeatInvalid", "RepeatInvalid"]);
              expect((yield* journal.claims).length).toBe(before);
            }),
          fresh,
        ),
      ),
    );
  });
});

describe("the hint that a copy arrived", () => {
  test("lets a yes send only if its call came after the hint was answered", async () => {
    const handed = (journal: Journal, call: Call, controls: { readonly intent?: string; readonly repeatOf?: string }) =>
      Effect.gen(function* () {
        const { claim } = yield* journal.admit(budgetOf(), writeOf(controls));
        const outcome = yield* Effect.result(journal.handoff(claim.id, Effect.void, { rules: { content: { call, key: "content", unique: {}, repeatOf: controls.repeatOf } } }));
        if (Result.isFailure(outcome)) yield* journal.release(claim.id, "platformRefused");
        return { id: claim.id, tag: Result.isFailure(outcome) ? outcome.failure._tag : "sent" };
      });
    await scratch(async (file) => {
      const seen = await runAt(
        withJournal(file, (journal) => Effect.gen(function* () {
          const { id: repeatOf } = yield* calling((call) => handed(journal, call, { intent: "one" }));
          yield* journal.settle(repeatOf, { outcome: "committed", value: null }, "succeeded");
          const yes = Effect.provideService(calling((call) => handed(journal, call, { repeatOf })), ArrivedCall, undefined);
          const [hinted, during] = yield* calling((call) => Effect.all([handed(journal, call, { intent: "two" }), yes]));
          return [hinted, during, yield* yes].map(({ tag }) => tag);
        }), fresh),
      );
      expect(seen).toEqual(["AttemptHeld", "AttemptHeld", "sent"]);
    });
  });
});

describe("the search for open calls", () => {
  test("reads the indexes of open calls alone, at the start and before a read is saved", async () => {
    await scratch(async (file) => {
      const prepared = new Set<string>();
      const listening = { ...carrier, prepare: (...[handle, statement]: Parameters<typeof carrier.prepare>) => (prepared.add(statement), carrier.prepare(handle, statement)) };
      const asking = (journal: Journal) =>
        Effect.gen(function* () {
          yield* journal.recover;
          yield* journal.storable("account-a", "conversation:1", 0);
          yield* journal.fences([{ account: "account-a", entity: "conversation:1" }]);
        });
      await runAt(withJournal(file, asking, { ...fresh, carrier: listening }));
      const searches = [...prepared].filter((statement) => /^\s*(?:SELECT|WITH)\b.*\bFROM claim\b/su.test(statement));
      const plans = await runAt(
        withSql(file, journalMigrations, (sql) =>
          Effect.forEach(searches, (search) =>
            Effect.map(sql.unsafe<{ readonly detail: string }>(`EXPLAIN QUERY PLAN ${search}`, Array.from(search.matchAll(/\?/gu), () => null)), (steps) => steps.flatMap(({ detail }) => detail.match(/\b(?:SCAN|SEARCH) claim\b.*/u) ?? [])),
          ),
        ),
      );
      const search = "SEARCH claim USING INDEX claim_running (account=?)";
      expect(plans.flat().toSorted()).toEqual(["SCAN claim USING INDEX claim_running", "SCAN claim USING INDEX claim_waiting", search, search]);
    });
  });
});

const fullAfter = (pages: number) => ({
  ...carrier,
  openExisting: (...[file, key]: Parameters<typeof carrier.openExisting>) => {
    const connection = carrier.openExisting(file, key);
    const first = (query: string) => {
      const statement = carrier.prepare(connection, query);
      try {
        return Number(carrier.values(statement)[0]?.[0]);
      } finally {
        carrier.finalize(statement);
      }
    };
    first(`PRAGMA max_page_count = ${first("PRAGMA page_count") + pages}`);
    return connection;
  },
});

describe("the migration to the indexes of open calls", () => {
  test.each([0, 1])("on a disk that is full after %s more pages keeps the old journal, and runs once there is space", async (pages) => {
    await scratch((file) =>
      runAt(
        Effect.gen(function* () {
          const before = migrationsBefore("10_open_calls");
          const indexes = (migrations: typeof before) =>
            withSql(file, migrations, (sql) => Effect.map(sql<{ readonly name: string }>`SELECT name FROM sqlite_master WHERE name IN ('claim_running', 'claim_waiting') ORDER BY name`, (rows) => rows.map(({ name }) => name)));
          const claim = yield* withOlderJournal(
            file,
            before,
            (journal) => Effect.flatMap(journal.admit(budgetOf(), writeOf({ invalidates: ["conversation:1"] })), ({ claim: { id } }) => Effect.as(sent(journal, id), id)),
          );
          const full = yield* Effect.exit(withJournal(file, () => Effect.void, { carrier: fullAfter(pages) }));
          const kept = yield* indexes(before);
          const recovered = yield* withJournal(file, (journal) => journal.recover);
          expect({ full: Exit.isFailure(full), kept, recovered, indexes: yield* indexes(journalMigrations) }).toEqual({ full: true, kept: [], recovered: { unknown: [claim], eligible: [] }, indexes: ["claim_running", "claim_waiting"] });
        }),
      ),
    );
  });
});

describe("the record of a deleted account", () => {
  const [text, person] = ["Lunch-at-noon", "pat-ray"];
  const write = (identity: string, overrides: Partial<Admission> = {}) => writeOf({ identity: `${person}-${identity}`, intent: `to-${person}-${identity}`, invalidates: [`conversation:${person}`], ...overrides });
  const answered = { outcome: "committed", value: { to: person, text }, continuation: { id: person } } as const;
  const arrived = (journal: Journal, admission: Admission, occurrence?: string, settlement: Settlement = answered) =>
    Effect.gen(function* () {
      const { claim } = yield* journal.admit(budgetOf({ classLimit: 5_000, routeLimit: 5_000, dayLimit: 5_000 }), admission);
      yield* journal.handoff(claim.id, Effect.void, occurrence === undefined ? {} : { occurrence: { source: "feed", place: occurrence } });
      yield* journal.settle(claim.id, settlement, "succeeded");
      return claim.id;
    });
  const tellingCells = (file: string, words: ReadonlyArray<string> = [text, person]) =>
    withSql(file, journalMigrations, (sql) =>
      Effect.gen(function* () {
        const tables = yield* sql<{ readonly name: string }>`SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name`;
        const cells = yield* Effect.forEach(tables, ({ name }) =>
          Effect.map(sql.unsafe<Readonly<Record<string, unknown>>>(`SELECT * FROM "${name}"`), (rows) => rows.flatMap((row) => Object.entries(row).flatMap(([column, value]) => (words.some((told) => String(value).includes(told)) ? [`${name}.${column}`] : [])))),
        );
        return [...new Set(cells.flat())].toSorted();
      }),
    );
  const everything = ["claim.attempt", "claim.identity", "claim.intent", "fence.entity", "invalidation.entity"];

  const [pageSize, kept] = [4096, 4016];
  const clear = (page: Buffer, first: boolean) => {
    const cipher = createDecipheriv("aes-256-cbc", journalKey, page.subarray(kept, kept + 16)).setAutoPadding(false);
    return Buffer.concat([cipher.update(page.subarray(first ? 16 : 0, kept)), cipher.final()]).toString("latin1");
  };
  const pagesOf = async (file: string) => {
    const [stored, log] = [await readFile(file), await readFile(`${file}-wal`)];
    const pages = Array.from({ length: stored.length / pageSize }, (_, index) => clear(stored.subarray(index * pageSize, (index + 1) * pageSize), index === 0));
    const frames = Array.from({ length: Math.floor((log.length - 32) / (pageSize + 24)) }, (_, index) => log.subarray(32 + index * (pageSize + 24)));
    return [...pages, ...frames.map((frame) => clear(frame.subarray(24, 24 + pageSize), frame.readUInt32BE(0) === 1))].join("\n");
  };
  const tracesIn = async (file: string) => {
    const pages = await pagesOf(file);
    return { other: pages.includes("conversation:sam-lee"), person: pages.split(person).length - 1, text: pages.split(text).length - 1 };
  };
  const many = (journal: Journal) =>
    Effect.gen(function* () {
      yield* arrived(journal, writeOf({ account: "account-b", identity: "other", intent: "other", invalidates: ["conversation:sam-lee"] }), undefined, { outcome: "committed", value: { to: "sam-lee" } });
      for (const index of Array.from({ length: 900 }, (_, place) => place)) yield* arrived(journal, write(String(index), { account: `account-${index % 3}` }));
    });
  const deleted = ["account-0", "account-1", "account-2"];
  const withoutVacuum = {
    ...carrier,
    prepare: (...[handle, statement]: Parameters<typeof carrier.prepare>) => {
      if (statement === "VACUUM") throw new Error("the engine ended");
      return carrier.prepare(handle, statement);
    },
  };

  test("has neither the text nor the recipient in any column, and keeps what happened when", async () => {
    await scratch(async (file) => {
      const seen = await runAt(
        withJournal(file, (journal) => Effect.gen(function* () {
          const id = yield* arrived(journal, write("one"), "42");
          const before = yield* journal.writesOf({ limit: 5 });
          yield* journal.release((yield* journal.admit(budgetOf(), write("two"))).claim.id, "platformRefused");
          const all = yield* Effect.promise(() => runAt(tellingCells(file)));
          yield* journal.forget(["account-a"]);
          yield* journal.forget(["account-a"]);
          const after = yield* journal.writesOf({ limit: 5 });
          return { all, kept: after.writes.find(({ attemptId }) => attemptId === id), was: before.writes[0], attempt: yield* journal.attemptOf(id), history: (yield* journal.extract("account-a")).length, occurrences: yield* journal.occurrences, id };
        }), fresh),
      );
      expect(seen.all).toEqual(everything);
      expect(seen.kept).toEqual(seen.was);
      expect({ attempt: seen.attempt, history: seen.history, occurrences: seen.occurrences.map(({ place }) => place) }).toEqual({ attempt: Option.some({ state: "committed", receipt: seen.id, value: null, continuation: null }), history: 1, occurrences: ["42"] });
      expect(await runAt(tellingCells(file))).toEqual([]);
    });
  });

  const mark = (of: string) => `content-${of}`;
  const messaged = (journal: Journal, account: string, name: string, settlement: Settlement) =>
    Effect.gen(function* () {
      const { claim } = yield* journal.admit(budgetOf(), write(`${name}-${account}`, { account }));
      const answer = yield* Effect.exit(calling((call) => journal.handoff(claim.id, Effect.void, { rules: { content: { call, key: mark(name), unique: { own: `unique-${name}` } } } })));
      yield* Exit.isSuccess(answer) ? journal.settle(claim.id, settlement, "succeeded") : journal.release(claim.id, "platformRefused");
      return Exit.isSuccess(answer);
    });

  test("has nothing of a send that may have arrived 30 days after the deletion, and the one of a kept account stays", async () => {
    await scratch(async (file) => {
      const seen = await runAt(
        withJournal(file, (journal) => Effect.gen(function* () {
          const cells = (...words: ReadonlyArray<string>) => Effect.promise(() => runAt(tellingCells(file, words)));
          const left = Effect.map(Effect.all([cells(sealed(mark("lost")), "unique-lost"), cells(sealed(mark("other")))]), ([lost, other]) => [...lost, ...other.map((cell) => `other ${cell}`)]);
          yield* messaged(journal, "account-a", "lost", { outcome: "maybe_committed" });
          yield* messaged(journal, "account-c", "other", { outcome: "maybe_committed" });
          yield* journal.forget(["account-a"]);
          yield* journal.takeOver("account-b", ["account-a"]);
          yield* messaged(journal, "account-b", "lost", answered);
          yield* advance(sealedSpan - 1);
          yield* journal.forget(["account-a"]);
          const before = yield* left;
          yield* advance(1);
          yield* journal.forget([]);
          return { before, after: yield* left };
        }), fresh),
      );
      expect(seen).toEqual({ before: ["claim.content", "claim.unique_values", "other claim.content"], after: ["other claim.content"] });
    });
  });

  test("keeps the content of a send that may have arrived for the account that took over, until that account is deleted too", async () => {
    await scratch(async (file) => {
      const seen = await runAt(
        withJournal(file, (journal) => Effect.gen(function* () {
          const cells = (...words: ReadonlyArray<string>) => Effect.promise(() => runAt(tellingCells(file, words)));
          const went = [yield* messaged(journal, "account-a", "arrived", answered), yield* messaged(journal, "account-a", "lost", { outcome: "maybe_committed" })];
          yield* journal.forget(["account-a"]);
          const left = { arrived: yield* cells(sealed(mark("arrived")), "unique-arrived"), lost: yield* cells(sealed(mark("lost")), "unique-lost") };
          yield* journal.takeOver("account-b", ["account-a"]);
          went.push(yield* messaged(journal, "account-b", "lost", answered));
          yield* journal.forget(["account-b"]);
          return { went, left, after: yield* cells(person) };
        }), fresh),
      );
      expect(seen).toEqual({ went: [true, true, false], left: { arrived: [], lost: ["claim.content", "claim.unique_values"] }, after: [] });
    });
  });

  const recordedIn = (journal: Journal, account: string, settlement: Settlement = { outcome: "committed", value: { page: text } }) =>
    Effect.gen(function* () {
      const own = { account, scope: scopeOf(owner) };
      const session = yield* journal.openSession(own);
      const marked: Array<string> = [];
      let last: string = session;
      const began = (after: string) =>
        Effect.gen(function* () {
          const [id, fingerprint] = [crypto.randomUUID(), crypto.randomUUID()];
          marked.push(fingerprint);
          yield* journal.markAction(id, { ...own, session, after, tool: "page_click", fingerprint }, { origin: account, capture: `capture-${id}`, invalidates: [] });
          return { id, settles: Effect.asVoid(journal.settle(id, settlement, "succeeded")) };
        });
      const steps = Effect.gen(function* () {
        const first = yield* began(last);
        yield* first.settles;
        const second = yield* began(first.id);
        yield* second.settles;
        last = second.id;
        return [first.id, second.id];
      });
      return { session, marked, began, steps, ends: journal.endSession(own, session), isKept: (id: string) => Effect.map(journal.receiptOf(session, id), (receipt) => receipt !== undefined) };
    });

  const removals = [
    ["an account", "account-a", "forget"],
    ["a website without an account", "website:0a1b", "drop"],
  ] as const;

  for (const [what, account, remove] of removals) {
    test(`keeps no recording of ${what}: ended, open at the deletion, and with an action that runs`, async () => {
      await scratch(async (file) => {
        const seen = await runAt(
          withJournal(file, (journal) => Effect.gen(function* () {
            const [ended, open, running, other] = [yield* recordedIn(journal, account), yield* recordedIn(journal, account), yield* recordedIn(journal, account), yield* recordedIn(journal, `${account}-other`)];
            for (const recording of [ended, open, other]) yield* recording.steps;
            const action = yield* running.began(running.session);
            yield* ended.ends;
            yield* running.ends;
            const cells = (words: ReadonlyArray<string>) => Effect.promise(() => runAt(tellingCells(file, words)));
            yield* journal[remove]([account]);
            const atOnce = { ended: yield* cells([ended.session]), isRunning: yield* running.isKept(action.id) };
            yield* open.ends;
            yield* action.settles;
            return { atOnce, later: yield* cells([open.session, running.session]), told: (yield* cells([text])).length, other: (yield* cells([other.session])).length > 0 };
          }), fresh),
        );
        expect(seen).toEqual({ atOnce: { ended: [], isRunning: true }, later: [], told: 1, other: true });
      });
    });
  }

  for (const [what, account, remove] of removals) {
    const recorded = (journal: Journal) =>
      Effect.gen(function* () {
        const [gone, other] = [yield* recordedIn(journal, account, { outcome: "maybe_committed" }), yield* recordedIn(journal, `${account}-other`)];
        for (const _ of Array.from({ length: 60 })) yield* gone.steps;
        yield* gone.ends;
        yield* other.steps;
        return { gone: [...gone.marked, gone.session], other: other.marked };
      });
    const foundIn = (file: string, words: ReadonlyArray<string>) => Effect.promise(async () => {
      const pages = await pagesOf(file);
      return words.filter((word) => pages.includes(word)).length;
    });

    test(`leaves no mark of a step of ${what} in the pages and in the log of the file`, async () => {
      await scratch(async (file) => {
        const seen = await runAt(
          withJournal(file, (journal) => Effect.gen(function* () {
            const { gone, other } = yield* recorded(journal);
            const before = yield* foundIn(file, gone);
            yield* journal[remove]([account]);
            return { told: before === gone.length, after: yield* foundIn(file, gone), other: yield* foundIn(file, other) };
          }), fresh),
        );
        expect(seen).toEqual({ told: true, after: 0, other: 2 });
      });
    });

    test(`leaves no mark of a step of ${what} after an end in the middle either, once it is removed again`, async () => {
      await scratch(async (file) => {
        const words: Array<string> = [];
        const ended = await runAt(withJournal(file, (journal) => Effect.flatMap(recorded(journal), ({ gone }) => (words.push(...gone), Effect.exit(journal[remove]([account])))), { ...fresh, carrier: withoutVacuum }));
        const after = await runAt(withJournal(file, (journal) => Effect.andThen(journal[remove]([account]), Effect.all([foundIn(file, words), Effect.promise(() => runAt(tellingCells(file, words)))]))));
        expect({ ended: Exit.isFailure(ended), words: words.length, after }).toEqual({ ended: true, words: 121, after: [0, []] });
      });
    });
  }

  test("is no emptied record when an account has recordings alone", async () => {
    await scratch(async (file) => {
      const seen = await runAt(
        withJournal(file, (journal) => Effect.gen(function* () {
          yield* (yield* recordedIn(journal, "account-a")).steps;
          const recorded = yield* journal.emptiedAt("account-a", scopeOf(owner));
          yield* journal.forget(["account-a"]);
          return { recorded, forgotten: yield* journal.emptiedAt("account-a", scopeOf(owner)) };
        }), fresh),
      );
      expect(seen).toEqual({ recorded: undefined, forgotten: undefined });
    });
  });

  test("leaves no row of a website and no list names it, and a later recording of the same website keeps its steps", async () => {
    await scratch(async (file) => {
      const website = "website:0a1b";
      const seen = await runAt(
        withJournal(file, (journal) => Effect.gen(function* () {
          const cells = Effect.promise(() => runAt(tellingCells(file, [website])));
          const [first, running] = [yield* recordedIn(journal, website), yield* recordedIn(journal, website)];
          yield* journal.record({ account: website, operation: "page_click", requests: 1, result: "succeeded" });
          yield* journal.setShare(website, "day", "", 1, 2);
          yield* first.steps;
          yield* first.ends;
          yield* journal.drop([website]);
          const action = yield* running.began(running.session);
          yield* journal.drop([website]);
          const again = yield* recordedIn(journal, website);
          const steps = yield* again.steps;
          yield* action.settles;
          yield* running.ends;
          const kept = yield* Effect.forEach(steps, again.isKept);
          const listed = (yield* journal.writesOf({ limit: 5 })).writes.map(({ attemptId }) => attemptId).toSorted();
          yield* again.ends;
          yield* journal.drop([website]);
          return { kept, listed, steps: steps.toSorted(), after: yield* cells };
        }), fresh),
      );
      expect(seen).toMatchObject({ kept: [true, true], listed: seen.steps, after: [] });
    });
  });

  test("still names the account for the intent of a message that arrived or may have, to the caller that sent it alone, until 30 days after the deletion", async () => {
    await scratch(async (file) => {
      const named = (journal: Journal) =>
        Effect.all({
          arrived: journal.accountsOf("profile-1", "arrived"),
          unclear: journal.accountsOf("profile-1", "unclear"),
          late: journal.accountsOf("profile-1", "late"),
          refused: journal.accountsOf("profile-1", "refused"),
          stranger: journal.accountsOf("profile-2", "arrived"),
        });
      const seen = await runAt(
        Effect.gen(function* () {
          const before = yield* withJournal(file, (journal) =>
            Effect.gen(function* () {
              yield* arrived(journal, write("arrived", { intent: "arrived" }));
              yield* arrived(journal, write("unclear", { intent: "unclear" }), undefined, { outcome: "maybe_committed" });
              yield* arrived(journal, write("refused", { intent: "refused" }), undefined, { outcome: "rejected" });
              const { claim } = yield* journal.admit(budgetOf(), write("late", { intent: "late" }));
              yield* journal.handoff(claim.id, Effect.void);
              yield* journal.forget(["account-a"]);
              yield* journal.settle(claim.id, answered, "succeeded");
              yield* arrived(journal, write("other", { account: "account-b", intent: "arrived" }));
              return yield* named(journal);
            }), fresh);
          yield* advance(sealedSpan - 1);
          const last = yield* withJournal(file, (journal) => Effect.andThen(journal.forget(["account-a"]), named(journal)));
          yield* advance(1);
          const after = yield* withJournal(file, named);
          yield* withJournal(file, (journal) => journal.forget([]));
          const rows = yield* withSql(file, journalMigrations, (sql) => sql`SELECT * FROM deleted_intent`);
          return { before, last, after, rows };
        }),
      );
      const held = { arrived: ["account-a", "account-b"], unclear: ["account-a"], late: ["account-a"], refused: [], stranger: [] };
      expect(seen).toEqual({ before: held, last: held, after: { arrived: ["account-b"], unclear: [], late: [], refused: [], stranger: [] }, rows: [] });
    });
  });

  test("leaves no trace in the pages and in the log of the file, and the record of another account stays", async () => {
    await scratch(async (file) => {
      const seen = await runAt(
        withJournal(file, (journal) => Effect.gen(function* () {
          yield* many(journal);
          const before = yield* Effect.promise(() => tracesIn(file));
          yield* journal.forget(deleted);
          return { told: before.person > 0 && before.text > 0, after: yield* Effect.promise(() => tracesIn(file)) };
        }), fresh),
      );
      expect(seen).toEqual({ told: true, after: { other: true, person: 0, text: 0 } });
    });
  });

  test("leaves no trace after an end in the middle either, once it is emptied again", async () => {
    await scratch(async (file) => {
      const ended = await runAt(withJournal(file, (journal) => Effect.andThen(many(journal), Effect.exit(journal.forget(deleted))), { ...fresh, carrier: withoutVacuum }));
      const after = await runAt(withJournal(file, (journal) => Effect.andThen(journal.forget(deleted), Effect.promise(() => tracesIn(file)))));
      expect({ ended: Exit.isFailure(ended), after }).toEqual({ ended: true, after: { other: true, person: 0, text: 0 } });
    });
  });

  test("knows the time of its last write that may have arrived, for that account and that caller alone", async () => {
    await scratch(async (file) => {
      const seen = await runAt(
        withJournal(file, (journal) => Effect.gen(function* () {
          const admission = write("one");
          const id = yield* arrived(journal, admission);
          yield* arrived(journal, write("one", { account: "account-b" }));
          yield* journal.release((yield* journal.admit(budgetOf(), write("one", { account: "account-c" }))).claim.id, "platformRefused");
          yield* arrived(journal, write("two", { account: "account-c" }), undefined, { outcome: "rejected", retry: "as_is" });
          const asked = (account: string, scope = admission.scope) => journal.emptiedAt(account, scope);
          const before = yield* asked("account-a");
          yield* journal.forget(["account-a", "account-c"]);
          const settled = (yield* journal.writesOf({ limit: 5 })).writes.find(({ attemptId }) => attemptId === id)?.settledAt;
          return { before, known: settled !== undefined && settled !== null, same: (yield* asked("account-a")) === settled, others: [yield* asked("account-b"), yield* asked("account-a", "stdio/other"), yield* asked("account-c")] };
        }), fresh),
      );
      expect(seen).toEqual({ before: undefined, known: true, same: true, others: [undefined, undefined, undefined] });
    });
  });

  test("has no row of any call and no used limit 30 days after the deletion, and keeps alone who wrote there and when the account was deleted", async () => {
    await scratch(async (file) => {
      const seen = await runAt(
        withJournal(file, (journal) => Effect.gen(function* () {
          const named = (account: string) => Effect.promise(() => runAt(tellingCells(file, [account])));
          for (const account of ["account-a", "account-b"]) {
            yield* arrived(journal, write(`one-${account}`, { account }), `place-${account}`);
            yield* messaged(journal, account, "lost", { outcome: "maybe_committed" });
            yield* arrived(journal, write(`refused-${account}`, { account, scope: "profile-2" }), undefined, { outcome: "rejected" });
            yield* journal.settle((yield* Effect.tap(journal.admit(budgetOf(), readOf({ account, scope: "profile-3" })), ({ claim }) => sent(journal, claim.id))).claim.id, { outcome: "committed" }, "succeeded");
            yield* (yield* recordedIn(journal, account)).steps;
            yield* journal.setShare(account, "class", "message", 1, 2);
          }
          const roles = () => Effect.promise(() => runAt(withSql(file, journalMigrations, (sql) => Effect.map(sql<{ readonly held: number }>`SELECT COUNT(*) AS held FROM claim_role`, ([row]) => row?.held))));
          const reserved = yield* roles();
          const other = yield* named("account-b");
          yield* advance(hour);
          yield* journal.forget(["account-a"]);
          yield* advance(sealedSpan - 1);
          yield* journal.forget(["account-a"]);
          const last = (yield* journal.writesOf({ account: "account-a", limit: 9 })).writes.length;
          yield* advance(1);
          yield* journal.forget(["account-a"]);
          const times = yield* Effect.forEach(["profile-1", "profile-2", "profile-3"], (scope) => journal.emptiedAt("account-a", scope));
          return { last, writes: (yield* journal.writesOf({ account: "account-a", limit: 9 })).writes.length, left: yield* named("account-a"), times, same: Equal.equals(other, yield* named("account-b")), half: (yield* roles()) === (reserved ?? 0) / 2 };
        }), fresh),
      );
      expect(seen).toEqual({ last: 5, writes: 0, left: ["deleted_writer.account"], times: [start + hour, undefined, undefined], same: true, half: true });
    });
  });

  test("keeps the rows of its calls past the 30 days while the device has no room to clear them, and has neither them nor a trace after the next run with room", async () => {
    await scratch(async (file) => {
      const room = { from: 31, today: 0 };
      const full = {
        ...carrier,
        prepare: (...[handle, statement]: Parameters<typeof carrier.prepare>) => {
          if (statement === "VACUUM" && room.today < room.from) throw new Error("database or disk is full");
          return carrier.prepare(handle, statement);
        },
      };
      const seen = await runAt(
        withJournal(file, (journal) => Effect.gen(function* () {
          yield* many(journal);
          const held = new Map<number, number>();
          for (; room.today <= 32; room.today += 1) {
            yield* Effect.exit(journal.forget(deleted));
            held.set(room.today, (yield* journal.claims).length);
            yield* advance(day);
          }
          return { held: [30, 31, 32].map((at) => held.get(at)), traces: yield* Effect.promise(() => tracesIn(file)) };
        }), { ...fresh, carrier: full }),
      );
      expect(seen).toEqual({ held: [901, 901, 1], traces: { other: true, person: 0, text: 0 } });
    });
  });

  test("has its waiting time until that is over, and no used limit after 30 days, also without a call", async () => {
    await scratch(async (file) => {
      const seen = await runAt(
        withJournal(file, (journal) => Effect.gen(function* () {
          const left = () => Effect.promise(() => runAt(tellingCells(file, ["account-a"])));
          yield* arrived(journal, write("one"), undefined, { outcome: "rejected", cooldown: { until: start + sealedSpan + day, untilOrigin: "provider" } });
          yield* journal.drop(["account-a"]);
          const before = yield* left();
          yield* journal.forget(["account-a"]);
          yield* advance(sealedSpan);
          yield* journal.forget(["account-a"]);
          const waiting = yield* left();
          yield* advance(day);
          yield* journal.forget(["account-a"]);
          return { before, waiting, after: yield* left() };
        }), fresh),
      );
      expect(seen).toEqual({ before: ["cooldown.account", "counter.account"], waiting: ["cooldown.account", "deleted_account.account"], after: [] });
    });
  });

  test("tells a caller that names no account the latest deletion of an account it wrote in, and nothing of the writes of others", async () => {
    await scratch(async (file) => {
      const seen = await runAt(
        withJournal(file, (journal) => Effect.gen(function* () {
          for (const [account, scope] of [["account-a", "profile-1"], ["account-b", "profile-1"], ["account-c", "profile-2"]] as const) {
            yield* arrived(journal, write(account, { account, scope }));
            yield* journal.forget([account]);
            yield* advance(hour);
          }
          return yield* Effect.forEach(["profile-1", "profile-2", "profile-3"], (scope) => journal.emptiedAt(undefined, scope));
        }), fresh),
      );
      expect(seen).toEqual([start + hour, start + 2 * hour, undefined]);
    });
  });

  test("forgets with a removed assistant that it wrote in a deleted account, and keeps that of the others", async () => {
    await scratch(async (file) => {
      const seen = await runAt(
        withJournal(file, (journal) => Effect.gen(function* () {
          const scopes = ["profile-1", "profile-2"];
          for (const scope of scopes) yield* arrived(journal, write(scope, { scope }));
          yield* journal.forget(["account-a"]);
          yield* journal.forgetWriters((scope) => scope === "profile-2");
          yield* journal.forget(["account-a"]);
          return yield* Effect.forEach(scopes, (scope) => journal.emptiedAt("account-a", scope));
        }), fresh),
      );
      expect(seen).toEqual([start, undefined]);
    });
  });

  test("keeps the fence of a write that is still on its way until it ends, then has nothing of it", async () => {
    await scratch(async (file) => {
      const seen = await runAt(
        withJournal(file, (journal) => Effect.gen(function* () {
          yield* arrived(journal, write("before"));
          const { claim } = yield* journal.admit(budgetOf(), write("open"));
          yield* sent(journal, claim.id);
          yield* journal.forget(["account-a"]);
          const open = { fence: yield* journal.storable("account-a", `conversation:${person}`, yield* journal.fenceOf("account-a", `conversation:${person}`)), cells: yield* Effect.promise(() => runAt(tellingCells(file))) };
          yield* journal.settle(claim.id, answered, "succeeded");
          return { open, outcome: (yield* journal.claims).map(({ outcome }) => outcome) };
        }), fresh),
      );
      expect(seen).toEqual({ open: { fence: false, cells: ["claim.identity", "claim.intent", "fence.entity", "invalidation.entity"] }, outcome: ["committed", "committed"] });
      expect(await runAt(tellingCells(file))).toEqual([]);
    });
  });

  test("has nothing of a write that was on its way when the engine ended, once the journal is open again", async () => {
    await scratch(async (file) => {
      await runAt(
        withJournal(file, (journal) => Effect.gen(function* () {
          yield* sent(journal, (yield* journal.admit(budgetOf(), write("open"))).claim.id);
          yield* journal.forget(["account-a"]);
        }), fresh),
      );
      const left = await runAt(tellingCells(file));
      const outcomes = await runAt(withJournal(file, (journal) => Effect.gen(function* () {
        yield* journal.recover;
        yield* journal.forget(["account-a"]);
        return (yield* journal.claims).map(({ outcome }) => outcome);
      })));
      expect({ left: left.length > 0, outcomes, cells: await runAt(tellingCells(file)) }).toEqual({ left: true, outcomes: ["maybe_committed"], cells: [] });
    });
  });
});

describe("the migration to the author chain", () => {
  const before = migrationsBefore("11_author_chain");
  const rowsIn = (file: string, migrations: typeof before) =>
    withSql(file, migrations, (sql) =>
      Effect.gen(function* () {
        const tables = yield* sql<{ readonly name: string }>`SELECT name FROM sqlite_master WHERE type = 'table' AND name <> 'effect_sql_migrations' ORDER BY name`;
        const rows = yield* Effect.forEach(tables, ({ name }) => Effect.map(sql.unsafe<Readonly<Record<string, unknown>>>(`SELECT rowid AS place, * FROM "${name}" ORDER BY rowid`), (found) => [name, found] as const));
        return new Map(rows);
      }),
    );

  const seeded = (file: string) =>
    withOlderJournal(
      file,
      before,
      (journal) =>
        Effect.gen(function* () {
          const admitted = (identity: string, more: Partial<Admission> = {}) => Effect.map(journal.admit(budgetOf(), writeOf({ identity, invalidates: [`conversation:${identity}`], ...more })), ({ claim }) => claim.id);
          yield* admitted("claimed", { intent: "i-claimed" });
          yield* journal.release(yield* admitted("released"), "sessionLost");
          const running = yield* admitted("running", { roles: [roleOf("token", "csrf.token", { class: "read", route: "read" }, 1, 1), roleOf("write", "message.send", names, 2, 2)] });
          yield* journal.handoff(running, Effect.void, { occurrence: { source: "source", place: "1" } });
          const uncertain = yield* admitted("uncertain");
          yield* sent(journal, uncertain);
          yield* journal.settle(uncertain, { outcome: "maybe_committed", cooldown: { until: start + hour, untilOrigin: "provider" } }, "outcomeUnknown");
          yield* advance(hour);
          const done = yield* admitted("committed", { intent: "i-committed" });
          yield* committed(journal, done);
          yield* journal.consumeDuplicate({ source: "source", place: "2" }, done);
          const refused = yield* admitted("committed", { repeatOf: done });
          yield* sent(journal, refused);
          yield* journal.settle(refused, { outcome: "rejected" }, "platformRefused");
          yield* journal.setShare("account-a", "class", "message", 1, 2);
        }),
    );

  test.each([0, 1, 4])("keeps every row as it was, also after a disk that is full after %s more pages, and starts without a session", async (pages) => {
    await scratch((file) =>
      runAt(
        Effect.gen(function* () {
          yield* seeded(file);
          const old = yield* rowsIn(file, before);
          const full = yield* Effect.exit(withJournal(file, () => Effect.void, { carrier: fullAfter(pages) }));
          const kept = yield* rowsIn(file, before);
          const migrated = yield* rowsIn(file, migrationsBefore("12_unit"));
          const empty = [...old].flatMap(([name, rows]) => (rows.length === 0 ? [name] : []));
          const states = [...new Set(old.get("claim")?.map(({ state, outcome }) => `${String(state)} ${String(outcome)}`))].toSorted();
          expect({ full: Exit.isFailure(full), empty, states }).toEqual({ full: true, empty: ["renewal"], states: ["claimed null", "dispatched maybe_committed", "dispatched null", "released not_sent", "settled committed", "settled rejected"] });
          expect(kept).toEqual(old);
          expect(migrated).toEqual(new Map([["author_action", []], ["author_session", []], ...old]));
        }),
      ),
    );
  });

  test("the migration to units keeps every row and reads it as requests", async () => {
    await scratch((file) =>
      runAt(
        Effect.gen(function* () {
          const chained = migrationsBefore("12_unit");
          yield* seeded(file);
          const old = yield* rowsIn(file, chained);
          const migrated = yield* rowsIn(file, migrationsBefore("13_executor"));
          const counted = ["claim_role", "history"];
          expect(counted.map((name) => (old.get(name)?.length ?? 0) > 0)).toEqual([true, true]);
          expect(migrated).toEqual(new Map([...old].map(([name, rows]) => [name, counted.includes(name) ? rows.map((row) => ({ ...row, unit: "request" })) : rows])));
        }),
      ),
    );
  });

  test("the migration to a named browser keeps every row without a name, and an open claim from before it is sent and settled with one", async () => {
    await scratch((file) =>
      runAt(
        Effect.gen(function* () {
          yield* seeded(file);
          const old = yield* rowsIn(file, migrationsBefore("13_executor"));
          const migrated = yield* rowsIn(file, migrationsBefore("14_content"));
          expect(old.get("claim")?.length).toBeGreaterThan(0);
          expect(migrated).toEqual(new Map([...old].map(([name, rows]) => [name, name === "claim" ? rows.map((row) => ({ ...row, executor: null })) : rows])));
          const observed = yield* withJournal(file, (journal) =>
            Effect.gen(function* () {
              const named = (intent: string) => Effect.map(journal.attemptByIntent("account-a", "profile-1", intent), Option.map(({ attempt, executor }) => [attempt.state, executor]));
              const { claim } = yield* journal.admit(budgetOf(), writeOf({ identity: "claimed", intent: "i-claimed" }));
              yield* journal.resume(claim.id, budgetOf(), 1, () => Effect.void, () => true);
              yield* journal.handoff(claim.id, Effect.void, { executor: "companion" });
              yield* journal.settle(claim.id, { outcome: "committed" }, "succeeded");
              return [yield* named("i-claimed"), yield* named("i-committed")];
            }),
          );
          expect(observed).toEqual([Option.some(["committed", "companion"]), Option.some(["committed", undefined])]);
          const repeats = (old.get("claim") ?? []).flatMap(({ id, repeat_of, account, scope }) => (repeat_of === null ? [] : [expect.objectContaining({ attempt: repeat_of, account, scope, claim: id })]));
          expect(repeats).toHaveLength(1);
          expect(yield* withSql(file, journalMigrations, (sql) => sql`SELECT * FROM repeated_send`)).toEqual(repeats);
        }),
      ),
    );
  });

  test("an open claim from before the units resumes and is recorded as requests", async () => {
    await scratch((file) =>
      runAt(
        Effect.gen(function* () {
          yield* seeded(file);
          const observed = yield* withJournal(file, (journal) =>
            Effect.gen(function* () {
              const { _tag, claim } = yield* journal.admit(budgetOf(), writeOf({ identity: "claimed", intent: "i-claimed" }));
              yield* journal.resume(claim.id, budgetOf(), 1, () => Effect.void, () => true);
              yield* committed(journal, claim.id);
              return { _tag, last: (yield* journal.extract("account-a")).at(-1) };
            }),
          );
          expect(observed).toEqual({ _tag: "Resumed", last: { account: "account-a", operation: "message.send", requests: 1, at: start + hour, result: "succeeded" } });
        }),
      ),
    );
  });
});

describe("an author session", () => {
  test("is open until its end, for its own account and scope alone, and one that never began is not open", async () => {
    const mine = { account: "a", scope: scopeOf(owner) };
    const seen = await scratch((file) =>
      runAt(
        withJournal(
          file,
          (journal) =>
            Effect.gen(function* () {
              const [first, second] = [yield* journal.openSession(mine), yield* journal.openSession(mine)];
              const open = yield* Effect.forEach([journal.isSessionOpen(mine, first), journal.isSessionOpen({ ...mine, account: "b" }, first), journal.isSessionOpen({ ...mine, scope: "other" }, first), journal.isSessionOpen(mine, "never")], (asked) => asked);
              yield* journal.endSession(mine, first);
              return { open, ended: [yield* journal.isSessionOpen(mine, first), yield* journal.isSessionOpen(mine, second)] };
            }),
          fresh,
        ),
      ),
    );
    expect(seen).toEqual({ open: [true, false, false, false], ended: [false, true] });
  });

  test("gives back its actions whose recording has no end yet, with their owner and their attempt, also after the session ended", async () => {
    const owners = [{ account: "a", scope: scopeOf(owner) }, { account: "b", scope: "other" }];
    const seen = await scratch((file) =>
      runAt(
        withJournal(
          file,
          (journal) =>
            Effect.gen(function* () {
              for (const own of owners) {
                const chain = yield* journal.openSession(own);
                for (const [after, id] of [[chain, `${own.account}-first`], [`${own.account}-first`, `${own.account}-second`]] as const) {
                  yield* journal.markAction(id, { ...own, session: chain, after, tool: "page_click", fingerprint: id }, { origin: "https://fixture.test", capture: `capture-of-${id}`, invalidates: [] });
                  yield* journal.settle(id, { outcome: "maybe_committed" }, "outcomeUnknown");
                }
                yield* journal.captureEnded(own, `${own.account}-first`, "complete");
                yield* journal.endSession(own, chain);
              }
              return yield* journal.pendingCaptures;
            }),
          fresh,
        ),
      ),
    );
    expect(seen.toSorted((one, other) => one.receipt.id.localeCompare(other.receipt.id))).toEqual(
      owners.map((own) => ({ owner: own, receipt: { id: `${own.account}-second`, after: `${own.account}-first`, attempt: { state: "maybe_committed", retry: "check_first" }, capture: { id: `capture-of-${own.account}-second`, disposition: "pending" } } })),
    );
  });
});

describe("dispatch marker and fences", () => {
  test("the marker transition happens once, commits the fence bump with it, and a read from before it is never storable", async () => {
    await scratch((file) =>
      runAt(
        withJournal(
          file,
          (journal) =>
            Effect.gen(function* () {
              const entity = "conversation:1";
              const write = yield* journal.admit(budgetOf(), writeOf({ invalidates: [entity] }));
              const before = yield* journal.fenceOf("account-a", entity);
              expect(yield* journal.storable("account-a", entity, before)).toBe(true);
              const during = yield* journal.handoff(write.claim.id, Effect.all([journal.fenceOf("account-a", entity), journal.storable("account-a", entity, before)]));
              expect(during).toEqual([before + 1, false]);
              expect(yield* Effect.flip(sent(journal, write.claim.id))).toMatchObject({ _tag: "NotDispatchable", state: "dispatched" });
              const afterMarker = yield* journal.fenceOf("account-a", entity);
              expect(yield* journal.storable("account-a", entity, afterMarker)).toBe(false);
              yield* journal.settle(write.claim.id, { outcome: "committed" }, "succeeded");
              expect(yield* journal.storable("account-a", entity, afterMarker)).toBe(false);
              expect(yield* journal.storable("account-a", entity, yield* journal.fenceOf("account-a", entity))).toBe(true);
              expect(yield* journal.storable("account-b", entity, 0)).toBe(true);
            }),
          fresh,
        ),
      ),
    );
  });

  test("a cut after each key update leaves every balance unchanged and costs nothing on the next admission", async () => {
    await scratch((file) =>
      runAt(
        Effect.gen(function* () {
          const budget = budgetOf();
          const cut = (target: Step) => ({ options: { at: (step: Step) => (step === target ? Effect.die(new Error(`cut at ${target}`)) : Effect.void) } });
          yield* withJournal(file, (journal) => journal.claims, fresh);
          for (const step of ["class", "route", "day", "claim"] as const) {
            const exit = yield* withJournal(file, (journal) => Effect.exit(journal.admit(budget, writeOf())), cut(step));
            expect(Exit.isFailure(exit)).toBe(true);
            const after = yield* withJournal(file, (journal) => Effect.all([journal.balances("account-a", budget, names), journal.claims]));
            expect(after).toEqual([expect.objectContaining({ class: expect.objectContaining({ spent: 0 }), route: expect.objectContaining({ spent: 0 }), day: expect.objectContaining({ spent: 0 }) }), []]);
          }
          yield* withJournal(file, (journal) => journal.admit(budget, writeOf()));
          expect(yield* withJournal(file, (journal) => journal.balances("account-a", budget, names))).toMatchObject({ class: { spent: 1 }, route: { spent: 1 }, day: { spent: 1 } });
        }),
      ),
    );
  });

  test("after a restart a marked claim reads maybe_committed and never dispatches again, and a markerless claim resumes without a second reservation", async () => {
    await scratch((file) =>
      runAt(
        Effect.gen(function* () {
          const budget = budgetOf();
          const [marked, unmarked] = yield* withJournal(
            file,
            (journal) =>
              Effect.gen(function* () {
                const a = yield* journal.admit(budget, writeOf({ intent: "a", identity: "a" }));
                yield* sent(journal, a.claim.id);
                const b = yield* journal.admit(budget, writeOf({ intent: "b", identity: "b" }));
                return [a.claim.id, b.claim.id] as const;
              }),
            fresh,
          );
          yield* withJournal(file, (journal) =>
            Effect.gen(function* () {
              expect(yield* journal.recover).toEqual({ unknown: [marked], eligible: [unmarked] });
              expect(yield* journal.admit(budget, writeOf({ intent: "a", identity: "a" }))).toMatchObject({ _tag: "Duplicate", claim: { id: marked, state: "dispatched", outcome: "maybe_committed" } });
              expect(yield* Effect.flip(sent(journal, marked))).toMatchObject({ _tag: "NotDispatchable" });
              expect(yield* journal.admit(budget, writeOf({ intent: "b", identity: "b" }))).toMatchObject({ _tag: "Resumed", claim: { id: unmarked } });
              yield* committed(journal, unmarked);
              expect(yield* journal.balances("account-a", budget, names)).toMatchObject({ class: { spent: 2 }, day: { spent: 2 } });
            }),
          );
        }),
      ),
    );
  });

  test("a read and a write claimed and never sent give back their places and day units at the next start, and only the write resumes, in the room that is left", async () => {
    await scratch((file) =>
      runAt(
        Effect.gen(function* () {
          const budget = budgetOf({ routeLimit: 3 });
          const read = readOf({ route: "send", requests: 1 });
          const write = writeOf({ intent: "i-1", requests: 2 });
          const spent = (journal: Journal) => Effect.map(journal.balances("account-a", budget, names), ({ route, day }) => ({ route: route.spent, day: day.spent }));
          const [before, claim] = yield* withJournal(
            file,
            (journal) =>
              Effect.gen(function* () {
                yield* journal.admit(budget, read);
                const { claim } = yield* journal.admit(budget, write);
                return [yield* spent(journal), claim.id] as const;
              }),
            fresh,
          );
          const after = yield* withJournal(file, (journal) =>
            Effect.gen(function* () {
              yield* journal.recover;
              const recovered = yield* spent(journal);
              yield* Effect.forEach([1, 2], () => Effect.flatMap(journal.admit(budget, read), ({ claim }) => Effect.andThen(journal.handoff(claim.id, journal.spend(claim.id)), journal.settle(claim.id, { outcome: "committed" }, "succeeded"))));
              const entry = yield* journal.admit(budget, write);
              const refused = yield* Effect.flip(journal.resume(claim, budget, 2));
              yield* advance(60_000);
              yield* journal.resume(claim, budget, 2);
              const resumed = yield* spent(journal);
              yield* sent(journal, claim);
              return { recovered, entry: [entry._tag, entry.claim.id === claim], refused, resumed, again: (yield* Effect.flip(sent(journal, claim)))._tag };
            }),
          );
          expect({ before, after }).toMatchObject({
            before: { route: 3, day: 3 },
            after: { recovered: { route: 0, day: 0 }, entry: ["Resumed", true], refused: { _tag: "LimitReached", key: "route", resetAt: start + 60_000 }, resumed: { route: 2, day: 4 }, again: "NotDispatchable" },
          });
        }),
      ),
    );
  });

  test("recovery frees an unsettled slot 60 s after its stamp and moves the fence past every epoch read before it", async () => {
    await scratch((file) =>
      runAt(
        Effect.gen(function* () {
          const entity = "conversation:1";
          const one = budgetOf({ routeLimit: 1 });
          const sampled = yield* withJournal(
            file,
            (journal) =>
              Effect.gen(function* () {
                const write = yield* journal.admit(one, writeOf({ invalidates: [entity] }));
                yield* sent(journal, write.claim.id);
                return yield* journal.fenceOf("account-a", entity);
              }),
            fresh,
          );
          yield* advance(30_000);
          yield* withJournal(file, (journal) =>
            Effect.gen(function* () {
              yield* journal.recover;
              expect(yield* journal.storable("account-a", entity, sampled)).toBe(false);
              expect(yield* journal.storable("account-a", entity, yield* journal.fenceOf("account-a", entity))).toBe(true);
              yield* advance(59_999);
              expect(yield* Effect.flip(journal.admit(one, writeOf({ identity: "next" })))).toMatchObject({ _tag: "LimitReached", key: "route", resetAt: start + 90_000 });
              yield* advance(1);
              expect((yield* journal.admit(one, writeOf({ identity: "next" })))._tag).toBe("Claimed");
            }),
          );
        }),
      ),
    );
  });

  test("an occurrence selected with the marker resumes until consumed, and a duplicate occurrence is consumed when recorded", async () => {
    await scratch((file) =>
      runAt(
        Effect.gen(function* () {
          const claim = yield* withJournal(
            file,
            (journal) =>
              Effect.gen(function* () {
                const write = yield* journal.admit(budgetOf(), writeOf({ account: "account-b" }));
                yield* journal.handoff(write.claim.id, Effect.void, { occurrence: { source: "timer", place: "t1" } });
                yield* journal.consumeDuplicate({ source: "timer", place: "t2" }, write.claim.id);
                return write.claim.id;
              }),
            fresh,
          );
          yield* withJournal(file, (journal) =>
            Effect.gen(function* () {
              yield* journal.recover;
              expect(yield* journal.resumable).toEqual([{ source: "timer", place: "t1", claim }]);
              yield* journal.settle(claim, { outcome: "committed" }, "succeeded");
              expect(yield* journal.resumable).toEqual([]);
              expect((yield* journal.occurrences).map(({ place, disposition }) => [place, disposition])).toEqual([
                ["t1", "dispatched"],
                ["t2", "duplicate"],
              ]);
            }),
          );
        }),
      ),
    );
  });
});

describe("request history", () => {
  test("rows of two accounts keep account, operation, count, time and result, an extract holds one account's last 30 days, and a reopen keeps them", async () => {
    await scratch((file) =>
      runAt(
        Effect.gen(function* () {
          yield* withJournal(file, (journal) => journal.record({ account: "account-a", operation: "conversation.read", requests: 1, result: "succeeded" }), fresh);
          yield* advance(30 * day + 1);
          const now = start + 30 * day + 1;
          yield* withJournal(file, (journal) =>
            Effect.forEach(
              [
                { account: "account-a", operation: "conversation.read", requests: 2, result: "succeeded" },
                { account: "account-a", operation: "message.send", requests: 1, result: "platformRefused" },
                { account: "account-b", operation: "message.send", requests: 1, result: "cooldown" },
                { account: "account-a", operation: "conversation.read", requests: 1, result: "sessionLost" },
              ] as const,
              (row) => journal.record(row),
            ),
          );
          const extract = yield* withJournal(file, (journal) => journal.extract("account-a"));
          expect(extract).toEqual([
            { account: "account-a", operation: "conversation.read", requests: 2, at: now, result: "succeeded" },
            { account: "account-a", operation: "message.send", requests: 1, at: now, result: "platformRefused" },
            { account: "account-a", operation: "conversation.read", requests: 1, at: now, result: "sessionLost" },
          ]);
          expect(yield* withJournal(file, (journal) => journal.extract("account-b"))).toEqual([{ account: "account-b", operation: "message.send", requests: 1, at: now, result: "cooldown" }]);
        }),
      ),
    );
  });
});

describe("the attempt record", () => {
  test("follows each transition in the claim row and survives a reopen with recovery", async () => {
    await scratch((file) =>
      runAt(
        Effect.gen(function* () {
          const budget = budgetOf();
          const stateOf = (journal: Journal, intent: string) => Effect.map(journal.attemptByIntent("account-a", "profile-1", intent), (found) => Option.getOrUndefined(Option.map(found, ({ attempt }) => attempt)));
          const intents = ["c", "r", "z", "u", "l", "e", "never-used"];
          const timesOf = (journal: Journal) => Effect.forEach(intents, (intent) => Effect.map(journal.attemptByIntent("account-a", "profile-1", intent), (found) => Option.getOrUndefined(Option.map(found, ({ settledAt }) => settledAt))));
          const recovered = (journal: Journal) => Effect.andThen(TestClock.adjust(1000), Effect.andThen(journal.recover, timesOf(journal)));
          const before = yield* withJournal(
            file,
            (journal) =>
              Effect.gen(function* () {
                const admitted = yield* journal.admit(budget, writeOf({ intent: "c", identity: "c" }));
                const claimed = yield* stateOf(journal, "c");
                yield* sent(journal, admitted.claim.id);
                const marked = yield* stateOf(journal, "c");
                yield* journal.settle(admitted.claim.id, { outcome: "committed", value: { id: "m-1" } }, "succeeded");
                const released = yield* journal.admit(budget, writeOf({ intent: "r", identity: "r" }));
                yield* journal.release(released.claim.id, "sessionLost", "never");
                const rejected = yield* journal.admit(budget, writeOf({ intent: "z", identity: "z" }));
                yield* sent(journal, rejected.claim.id);
                yield* journal.settle(rejected.claim.id, { outcome: "rejected", retry: "as_is" }, "cooldown");
                const unknown = yield* journal.admit(budget, writeOf({ intent: "u", identity: "u" }));
                yield* sent(journal, unknown.claim.id);
                yield* journal.settle(unknown.claim.id, { outcome: "maybe_committed" }, "outcomeUnknown");
                const lost = yield* journal.admit(budget, writeOf({ intent: "l", identity: "l" }));
                yield* sent(journal, lost.claim.id);
                yield* journal.admit(budget, writeOf({ intent: "e", identity: "e" }));
                return { claimed, marked, receipt: admitted.claim.id };
              }),
            fresh,
          );
          const [after, times] = yield* withJournal(file, (journal) => Effect.flatMap(recovered(journal), (times) => Effect.map(Effect.forEach(intents, (intent) => stateOf(journal, intent)), (states) => [states, times] as const)));
          const again = yield* withJournal(file, recovered);
          const settled = [start, start, start, start];
          expect({ times, again }).toEqual({ times: [...settled, start + 1000, start + 1000, undefined], again: [...settled, start + 1000, start + 1000, undefined] });
          expect({ claimed: before.claimed, marked: before.marked, after }).toEqual({
            claimed: { state: "pending" },
            marked: { state: "pending" },
            after: [
              { state: "committed", receipt: before.receipt, value: { id: "m-1" }, continuation: null },
              { state: "not_sent", retry: "never" },
              { state: "rejected", retry: "as_is" },
              { state: "maybe_committed", retry: "check_first" },
              { state: "maybe_committed", retry: "check_first" },
              { state: "not_sent", retry: "as_is" },
              undefined,
            ],
          });
        }),
      ),
    );
  });

  test("stamps the settle time on a committed, a rejected, an uncertain and a released write, and replays only the committed and the uncertain content without an intent", async () => {
    await scratch((file) =>
      runAt(
        withJournal(
          file,
          (journal) =>
            Effect.gen(function* () {
              const budget = budgetOf();
              const outcomes = ["committed", "rejected", "uncertain", "released"];
              const committed = yield* journal.admit(budget, writeOf({ intent: "committed", identity: "committed" }));
              yield* sent(journal, committed.claim.id);
              yield* journal.settle(committed.claim.id, { outcome: "committed", value: { id: "m-1" } }, "succeeded");
              const rejected = yield* journal.admit(budget, writeOf({ intent: "rejected", identity: "rejected" }));
              yield* sent(journal, rejected.claim.id);
              yield* journal.settle(rejected.claim.id, { outcome: "rejected", retry: "as_is" }, "platformRefused");
              const uncertain = yield* journal.admit(budget, writeOf({ intent: "uncertain", identity: "uncertain" }));
              yield* sent(journal, uncertain.claim.id);
              yield* journal.settle(uncertain.claim.id, { outcome: "maybe_committed" }, "outcomeUnknown");
              const released = yield* journal.admit(budget, writeOf({ intent: "released", identity: "released" }));
              yield* journal.release(released.claim.id, "sessionLost", "as_is");
              yield* TestClock.adjust(1000);
              const times = yield* Effect.forEach(outcomes, (intent) => Effect.map(journal.attemptByIntent("account-a", "profile-1", intent), (found) => Option.getOrUndefined(Option.map(found, ({ settledAt }) => settledAt))));
              const replays = yield* Effect.forEach(outcomes, (identity) => Effect.map(journal.admit(budget, writeOf({ identity })), ({ _tag }) => _tag));
              expect({ times, replays }).toEqual({ times: [start, start, start, start], replays: ["Duplicate", "Claimed", "Duplicate", "Claimed"] });
            }),
          fresh,
        ),
      ),
    );
  });

  test("an owner attempt resolves only in the owner scope, and profiles named local, local-user and default find nothing under its intent", async () => {
    await scratch((file) =>
      runAt(
        withJournal(
          file,
          (journal) =>
            Effect.gen(function* () {
              const budget = budgetOf();
              const scopes: ReadonlyArray<string> = [owner, ...["local", "local-user", "default"].map((profile) => Result.getOrThrow(profileOf(profile)))].map(scopeOf);
              yield* journal.admit(budget, writeOf({ scope: scopeOf(owner), intent: "k1" }));
              const found = yield* Effect.forEach(scopes, (scope) => Effect.map(journal.attemptByIntent("account-a", scope, "k1"), Option.isSome));
              const tags = yield* Effect.forEach(scopes.slice(1), (scope) => Effect.map(journal.admit(budget, writeOf({ scope, intent: "k1" })), ({ _tag }) => _tag));
              expect({ scopes, found, tags }).toEqual({
                scopes: ["local-user/local", "local", "local-user", "default"],
                found: [true, false, false, false],
                tags: ["Claimed", "Claimed", "Claimed"],
              });
            }),
          fresh,
        ),
      ),
    );
  });

  test("an attempt id resolves to its tool, account and record inside its own scope and to nothing in another scope", async () => {
    await scratch((file) =>
      runAt(
        withJournal(
          file,
          (journal) =>
            Effect.gen(function* () {
              const budget = budgetOf();
              const first = yield* journal.admit(budget, writeOf({ scope: "p1", tool: "send_message", identity: "i-1" }));
              const second = yield* journal.admit(budget, writeOf({ scope: "p2", tool: "post_message", identity: "i-2" }));
              const at = (scope: string, id: string) => Effect.map(journal.attemptInScope(scope, id), Option.map(({ tool, account, attempt }) => [tool, account, attempt.state]));
              expect({
                own: [yield* at("p1", first.claim.id), yield* at("p2", second.claim.id)],
                other: [yield* at("p2", first.claim.id), yield* at("p1", second.claim.id)],
              }).toEqual({
                own: [Option.some(["send_message", "account-a", "pending"]), Option.some(["post_message", "account-a", "pending"])],
                other: [Option.none(), Option.none()],
              });
            }),
          fresh,
        ),
      ),
    );
  });

  test("L4: three writes of one tool a second apart list newest first beside a write of another tool and a read, and limit 2 gives the two newest", async () => {
    await scratch((file) =>
      runAt(
        withJournal(
          file,
          (journal) =>
            Effect.gen(function* () {
              const budget = budgetOf();
              const first = yield* journal.admit(budget, writeOf({ intent: "w1", identity: "w1" }));
              yield* committed(journal, first.claim.id);
              yield* TestClock.adjust("1 second");
              const second = yield* journal.admit(budget, writeOf({ intent: "w2", identity: "w2" }));
              yield* sent(journal, second.claim.id);
              yield* journal.settle(second.claim.id, { outcome: "maybe_committed" }, "outcomeUnknown");
              yield* TestClock.adjust("1 second");
              const third = yield* journal.admit(budget, writeOf({ intent: "w3", identity: "w3" }));
              yield* journal.admit(budget, writeOf({ tool: "message_post", intent: "w4", identity: "w4" }));
              yield* journal.admit(budget, readOf());
              const newest: Array<ListedAttempt> = [
                { attemptId: third.claim.id, state: "pending" },
                { attemptId: second.claim.id, state: "maybe_committed" },
                { attemptId: first.claim.id, state: "committed" },
              ];
              expect({ all: yield* journal.attemptsOf("account-a", "profile-1", "message_send", 20), two: yield* journal.attemptsOf("account-a", "profile-1", "message_send", 2) }).toEqual({ all: newest, two: newest.slice(0, 2) });
            }),
          fresh,
        ),
      ),
    );
  });

  test("the written tools of an account in one scope are each write tool once, without a read, a row that names no tool, another scope or another account", async () => {
    await scratch((file) =>
      runAt(
        Effect.gen(function* () {
          yield* withJournal(
            file,
            (journal) =>
              Effect.gen(function* () {
                const writes: ReadonlyArray<Parameters<typeof writeOf>[0]> = [{}, {}, { tool: "message_post" }, { tool: "unnamed" }, { tool: "profile_edit", scope: "profile-2" }, { tool: "post_delete", account: "account-b" }];
                for (const [at, named] of writes.entries()) yield* committed(journal, (yield* journal.admit(budgetOf(), writeOf({ intent: `w${at}`, identity: `w${at}`, ...named }))).claim.id);
                yield* journal.admit(budgetOf(), readOf());
              }),
            fresh,
          );
          yield* withSql(file, journalMigrations, (sql) => sql`UPDATE claim SET tool = NULL WHERE tool = 'unnamed'`);
          const written = yield* withJournal(file, (journal) =>
            Effect.all([journal.writtenTools("account-a", "profile-1"), journal.writtenTools("account-a", "profile-2"), journal.writtenTools("account-b", "profile-1"), journal.writtenTools("account-b", "profile-2")]),
          );
          expect(written).toEqual([["message_post", "message_send"], ["profile_edit"], ["post_delete"], []]);
        }),
      ),
    );
  });

  test("the writes of every caller and account list newest first without a read, a write between two pages moves none of them, and a cursor that names no write is CursorExpired", async () => {
    await scratch((file) =>
      runAt(
        withJournal(
          file,
          (journal) =>
            Effect.gen(function* () {
              const budget = budgetOf();
              const written = (admission: Partial<Admission> & { readonly intent: string }) => Effect.andThen(TestClock.adjust("1 second"), Effect.map(journal.admit(budget, writeOf({ ...admission, identity: admission.intent })), ({ claim }) => claim.id));
              const first = yield* written({ scope: "p1", intent: "w1" });
              yield* sent(journal, first);
              yield* journal.settle(first, { outcome: "committed", value: { text: "hi" } }, "succeeded");
              const read = yield* journal.admit(budget, readOf());
              const second = yield* written({ scope: "p2", account: "account-b", tool: "message_post", intent: "w2" });
              const third = yield* written({ scope: "p1", intent: "w3" });
              const newest = yield* journal.writesOf({ limit: 2 });
              const between = yield* written({ scope: "p2", intent: "w4" });
              const rest = yield* journal.writesOf({ limit: 2, cursor: newest.cursor ?? "" });
              const one = yield* journal.writesOf({ account: "account-a", limit: 2 });
              expect({ newest, rest, one: one.writes.map(({ attemptId }) => attemptId), last: yield* journal.writesOf({ account: "account-a", limit: 2, cursor: one.cursor ?? "" }) }).toEqual({
                newest: {
                  writes: [
                    { attemptId: third, tool: "message_send", account: "account-a", scope: "p1", state: "pending", at: start + 3000, settledAt: null },
                    { attemptId: second, tool: "message_post", account: "account-b", scope: "p2", state: "pending", at: start + 2000, settledAt: null },
                  ],
                  cursor: expect.any(String),
                },
                rest: { writes: [{ attemptId: first, tool: "message_send", account: "account-a", scope: "p1", state: "committed", at: start + 1000, settledAt: start + 1000 }], cursor: null },
                one: [between, third],
                last: rest,
              });
              expect(yield* Effect.forEach(["w1", `${start}_w1`, `${start}_${read.claim.id}`], (cursor) => Effect.flip(journal.writesOf({ limit: 2, cursor })))).toEqual([1, 2, 3].map(() => ({ _tag: "CursorExpired" })));
            }),
          fresh,
        ),
      ),
    );
  });

  test("writes of one moment stand in the order of their calls over two pages, and one that leaves between them takes no other with it", async () => {
    await scratch((file) =>
      runAt(
        withJournal(
          file,
          (journal) =>
            Effect.gen(function* () {
              const claimed = (intent: string) => Effect.map(journal.admit(budgetOf(), writeOf({ intent, identity: intent })), ({ claim }) => claim.id);
              const [first, second, third] = [yield* claimed("w1"), yield* claimed("w2"), yield* claimed("w3")];
              const page = yield* journal.writesOf({ limit: 2 });
              yield* TestClock.adjust("1 second");
              yield* sent(journal, second);
              const rest = yield* journal.writesOf({ limit: 2, cursor: page.cursor ?? "" });
              expect([page, rest].map(({ writes }) => writes.map(({ attemptId }) => attemptId))).toEqual([[third, second], [first]]);
            }),
          fresh,
        ),
      ),
    );
  });

  test("a write that a restart held back and that goes out later stands at the time of its send, and the page after it stays the same", async () => {
    await scratch((file) =>
      runAt(
        withJournal(
          file,
          (journal) =>
            Effect.gen(function* () {
              const budget = budgetOf();
              const claimed = (intent: string) => Effect.andThen(TestClock.adjust("1 second"), Effect.map(journal.admit(budget, writeOf({ intent, identity: intent })), ({ claim }) => claim.id));
              const first = yield* claimed("w1");
              yield* sent(journal, first);
              const held = yield* claimed("w2");
              const third = yield* claimed("w3");
              yield* sent(journal, third);
              yield* journal.recover;
              const listed = (cursor?: string) => Effect.map(journal.writesOf({ limit: 2, ...(cursor === undefined ? {} : { cursor }) }), (page) => ({ ...page, writes: page.writes.map(({ attemptId, state, at }) => [attemptId, state, at - start]) }));
              const before = yield* listed();
              const again = yield* claimed("w2");
              yield* sent(journal, again);
              expect({ again, before: before.writes, rest: (yield* listed(before.cursor ?? "")).writes, after: (yield* listed()).writes }).toEqual({
                again: held,
                before: [
                  [third, "maybe_committed", 3000],
                  [held, "not_sent", 2000],
                ],
                rest: [[first, "maybe_committed", 1000]],
                after: [
                  [held, "pending", 4000],
                  [third, "maybe_committed", 3000],
                ],
              });
            }),
          fresh,
        ),
      ),
    );
  });

  test("a write released before its send or stopped before the site is claimed anew under its intent or its repeat, and every other write under an intent stays the one claim", async () => {
    await scratch((file) =>
      runAt(
        withJournal(
          file,
          (journal) =>
            Effect.gen(function* () {
              const budget = budgetOf();
              const original = yield* journal.admit(budget, writeOf());
              yield* committed(journal, original.claim.id);
              const again = (admission: Admission, end: (claim: string) => Effect.Effect<unknown, unknown>) =>
                Effect.gen(function* () {
                  const first = yield* journal.admit(budget, admission);
                  yield* Effect.orDie(end(first.claim.id));
                  const second = yield* journal.admit(budget, admission);
                  return [second._tag, second.claim.id === first.claim.id ? "same" : "new"] as const;
                });
              const named = (intent: string) => writeOf({ intent, identity: intent });
              const settled = (outcome: "committed" | "rejected" | "maybe_committed") => (claim: string) => Effect.andThen(sent(journal, claim), journal.settle(claim, { outcome }, "succeeded"));
              const observed = {
                unsent: yield* again(named("i-1"), (claim) => journal.release(claim, "sessionLost")),
                repeat: yield* again(writeOf({ repeatOf: original.claim.id }), (claim) => journal.release(claim, "sessionLost")),
                never: yield* again(named("i-2"), (claim) => journal.release(claim, "sessionLost", "never")),
                dispatched: yield* again(named("i-3"), (claim) => sent(journal, claim)),
                committed: yield* again(named("i-4"), settled("committed")),
                rejected: yield* again(named("i-5"), settled("rejected")),
                stopped: yield* again(named("i-8"), (claim) => Effect.andThen(sent(journal, claim), journal.settle(claim, { outcome: "rejected", retry: "as_is" }, "sessionLost"))),
                uncertain: yield* again(named("i-6"), settled("maybe_committed")),
                recovered: yield* again(named("i-7"), () => journal.recover),
              };
              expect(observed).toEqual({
                unsent: ["Claimed", "new"],
                repeat: ["Claimed", "new"],
                never: ["Duplicate", "same"],
                dispatched: ["Duplicate", "same"],
                committed: ["Duplicate", "same"],
                rejected: ["Duplicate", "same"],
                stopped: ["Claimed", "new"],
                uncertain: ["Duplicate", "same"],
                recovered: ["Resumed", "same"],
              });
            }),
          fresh,
        ),
      ),
    );
  });

  test("a new attempt that is refused, changed or cut off keeps the record of the unsent one under the intent", async () => {
    await scratch((file) =>
      runAt(
        Effect.gen(function* () {
          const budget = budgetOf();
          const task = writeOf({ intent: "i-1" });
          const cut = { options: { at: (step: Step) => (step === "claim" ? Effect.die(new Error("cut at claim")) : Effect.void) } };
          const first = yield* withJournal(file, (journal) => Effect.tap(Effect.map(journal.admit(budget, task), ({ claim }) => claim.id), (claim) => journal.release(claim, "sessionLost")), fresh);
          const refused = yield* withJournal(file, (journal) => Effect.flip(journal.admit({ ...budget, dayLimit: 0 }, task)));
          const changed = yield* withJournal(file, (journal) => Effect.flip(journal.admit(budget, { ...task, identity: "identity-2" })));
          const exit = yield* withJournal(file, (journal) => Effect.exit(journal.admit(budget, task)), cut);
          const held = yield* withJournal(file, (journal) => Effect.all([journal.attemptByIntent("account-a", "profile-1", "i-1"), Effect.map(journal.claims, (claims) => claims.map(({ id }) => id)), Effect.map(journal.balances("account-a", budget, names), ({ day }) => day.spent)]));
          expect({ refused: refused._tag, changed: changed._tag, cut: Exit.isFailure(exit), attempt: Option.map(held[0], ({ attempt }) => attempt), claims: held[1], day: held[2] }).toEqual({
            refused: "LimitReached",
            changed: "IntentConflict",
            cut: true,
            attempt: Option.some({ state: "not_sent", retry: "as_is" }),
            claims: [first],
            day: 0,
          });
        }),
      ),
    );
  });

  test("the call that gave its claim back can neither send nor give back again once a new attempt runs, and the balances stay those of one write", async () => {
    await scratch((file) =>
      runAt(
        withJournal(
          file,
          (journal) =>
            Effect.gen(function* () {
              const budget = budgetOf();
              const task = writeOf({ intent: "i-1", requests: 3 });
              const first = yield* journal.admit(budget, task);
              yield* journal.release(first.claim.id, "sessionLost");
              const second = yield* journal.admit(budget, task);
              let reached = 0;
              const late = yield* Effect.flip(journal.handoff(first.claim.id, Effect.sync(() => (reached += 1))));
              const twice = yield* Effect.flip(journal.release(first.claim.id, "sessionLost"));
              const balances = yield* journal.balances("account-a", budget, names);
              yield* sent(journal, second.claim.id);
              expect({ late: late._tag, twice: twice._tag, reached, spent: [balances.class.spent, balances.route.spent, balances.day.spent] }).toEqual({ late: "NotDispatchable", twice: "NotSettleable", reached: 0, spent: [1, 3, 3] });
            }),
          fresh,
        ),
      ),
    );
  });

  test("the accounts of an intent are those of its attempts in one scope, and an unsent attempt keeps its account through a new attempt, a refused one and one cut off", async () => {
    await scratch((file) =>
      runAt(
        Effect.gen(function* () {
          const budget = budgetOf();
          const task = writeOf({ intent: "i-1" });
          const cut = { options: { at: (step: Step) => (step === "claim" ? Effect.die(new Error("cut at claim")) : Effect.void) } };
          const accounts = (journal: Journal) => journal.accountsOf("profile-1", "i-1");
          const release = (journal: Journal) => Effect.flatMap(journal.admit(budget, task), ({ claim }) => journal.release(claim.id, "sessionLost"));
          const unsent = yield* withJournal(file, (journal) => Effect.andThen(release(journal), accounts(journal)), fresh);
          const refused = yield* withJournal(file, (journal) => Effect.andThen(Effect.flip(journal.admit({ ...budget, dayLimit: 0 }, task)), accounts(journal)));
          yield* withJournal(file, (journal) => Effect.exit(journal.admit(budget, task)), cut);
          const cutOff = yield* withJournal(file, accounts);
          const again = yield* withJournal(file, (journal) => Effect.andThen(release(journal), accounts(journal)));
          const several = yield* withJournal(file, (journal) =>
            Effect.gen(function* () {
              yield* journal.admit(budget, { ...task, account: "account-c", scope: "profile-2" });
              yield* journal.admit(budget, { ...task, account: "account-b" });
              return [yield* accounts(journal), yield* journal.accountsOf("profile-2", "i-1"), yield* journal.accountsOf("profile-1", "i-2")];
            }),
          );
          expect({ unsent, refused, cutOff, again, several }).toEqual({ unsent: ["account-a"], refused: ["account-a"], cutOff: ["account-a"], again: ["account-a"], several: [["account-a", "account-b"], ["account-c"], []] });
        }),
      ),
    );
  });

  test("a write refused by a throttle cools its origin down with its end, its record reads as any refusal, and only an equal write is told of it until its own time ends", async () => {
    await scratch((file) =>
      runAt(
        withJournal(
          file,
          (journal) =>
            Effect.gen(function* () {
              const budget = budgetOf();
              const ended = (identity: string, end: (claim: string) => Effect.Effect<unknown, unknown>) =>
                Effect.flatMap(journal.admit(budget, writeOf({ identity, intent: identity })), ({ claim }) => Effect.as(Effect.orDie(end(claim.id)), claim.id));
              const rejected = (settlement: { readonly retry?: "as_is"; readonly cooldown?: { readonly until: number; readonly untilOrigin: "provider" } }) => (claim: string) => Effect.andThen(sent(journal, claim), journal.settle(claim, { outcome: "rejected", ...settlement }, "cooldown"));
              yield* ended("refused", rejected({}));
              yield* ended("stopped", rejected({ retry: "as_is" }));
              yield* ended("unsent", (claim) => journal.release(claim, "sessionLost"));
              const claim = yield* ended("throttled", rejected({ cooldown: { until: start + 120_000, untilOrigin: "provider" } }));
              const asked = (admission: Admission) => Effect.map(Effect.flip(journal.admit(budget, admission)), (failure) => (failure._tag === "CoolingDown" ? [failure.until - start, failure.attempted ?? false] : [failure._tag]));
              const throttled = writeOf({ identity: "throttled" });
              const kept = yield* journal.admit(budget, { ...throttled, intent: "throttled" });
              const atOnce = yield* asked(throttled);
              yield* journal.coolDown("account-b", "https://fixture.test", { until: start + 120_000, untilOrigin: "provider" });
              const during = {
                newId: yield* asked({ ...throttled, intent: "i-2" }),
                otherContent: yield* asked(writeOf({ identity: "other" })),
                otherOperation: yield* asked({ ...throttled, operation: "message.post" }),
                otherAccount: yield* asked({ ...throttled, account: "account-b" }),
                otherCaller: yield* asked({ ...throttled, scope: "profile-2" }),
                read: yield* asked(readOf()),
                refused: yield* asked(writeOf({ identity: "refused" })),
                stopped: yield* asked(writeOf({ identity: "stopped" })),
                stoppedAgain: yield* asked(writeOf({ identity: "stopped", intent: "stopped" })),
                unsent: yield* asked(writeOf({ identity: "unsent" })),
              };
              const record = yield* journal.attemptOf(claim);
              yield* journal.coolDown("account-a", "https://fixture.test", { until: start + 300_000, untilOrigin: "provider" });
              yield* advance(119_999);
              const last = yield* asked(throttled);
              yield* advance(1);
              const plain = [120_000, false];
              expect({ kept: [kept._tag, kept.claim.id === claim], atOnce, ...during, record, last, over: yield* asked(throttled) }).toEqual({
                kept: ["Duplicate", true],
                atOnce: [120_000, true],
                newId: [120_000, true],
                otherContent: plain,
                otherOperation: plain,
                otherAccount: plain,
                otherCaller: plain,
                read: plain,
                refused: plain,
                stopped: plain,
                stoppedAgain: plain,
                unsent: plain,
                record: Option.some({ state: "rejected", retry: "never" }),
                last: [300_000, true],
                over: [300_000, false],
              });
            }),
          fresh,
        ),
      ),
    );
  });

  test("an unknown write settled later during its cooldown reads as found, and an equal write with a new intent is told only to wait", async () => {
    const found = (outcome: "committed" | "rejected") =>
      scratch((file) =>
        runAt(
          withJournal(
            file,
            (journal) =>
              Effect.gen(function* () {
                const { claim } = yield* journal.admit(budgetOf(), writeOf({ intent: "i-1" }));
                yield* sent(journal, claim.id);
                yield* journal.settle(claim.id, { outcome: "maybe_committed", cooldown: { until: start + 120_000, untilOrigin: "provider" } }, "outcomeUnknown");
                const asked = Effect.map(Effect.flip(journal.admit(budgetOf(), writeOf({ intent: "i-2" }))), (failure) => failure._tag === "CoolingDown" && [failure.until - start, failure.attempted ?? false]);
                const unknown = yield* asked;
                yield* journal.settle(claim.id, { outcome }, "succeeded");
                return { unknown, state: Option.map(yield* journal.attemptOf(claim.id), ({ state }) => state), known: yield* asked };
              }),
            fresh,
          ),
        ),
      );
    const expected = (state: "committed" | "rejected") => ({ unknown: [120_000, true], state: Option.some(state), known: [120_000, false] });
    expect([await found("committed"), await found("rejected")]).toEqual([expected("committed"), expected("rejected")]);
  });

  test("an engine without the stored cooldown reads the record of a throttled write as before", async () => {
    const onMain = Schema.fromJsonString(
      Schema.Struct({ v: Schema.Literal(1), attempt: Schema.Union([AttemptRecord, Schema.Struct({ state: Schema.Literal("absent") }), Schema.Struct({ state: Schema.Literal("incomplete") })]) }),
    );
    const texts = await scratch((file) =>
      runAt(
        Effect.gen(function* () {
          const throttled = (outcome: "rejected" | "maybe_committed") => (journal: Journal) =>
            Effect.flatMap(journal.admit(budgetOf(), writeOf({ account: outcome, identity: outcome })), ({ claim }) => Effect.andThen(sent(journal, claim.id), journal.settle(claim.id, { outcome, cooldown: { until: start + 1000, untilOrigin: "provider" } }, "cooldown")));
          yield* withJournal(file, (journal) => Effect.andThen(throttled("rejected")(journal), throttled("maybe_committed")(journal)), fresh);
          return yield* withSql(file, journalMigrations, (sql) => sql<{ readonly attempt: string }>`SELECT attempt FROM claim ORDER BY account DESC`);
        }),
      ),
    );
    expect(texts.map(({ attempt }) => [attempt, Schema.decodeUnknownSync(onMain)(attempt)])).toEqual([
      [`{"v":1,"attempt":{"state":"rejected","retry":"never"},"cooldownUntil":${start + 1000}}`, { v: 1, attempt: { state: "rejected", retry: "never" } }],
      [`{"v":1,"attempt":{"state":"maybe_committed","retry":"check_first"},"cooldownUntil":${start + 1000}}`, { v: 1, attempt: { state: "maybe_committed", retry: "check_first" } }],
    ]);
  });

  test("an intent under another operation conflicts like changed content", async () => {
    await scratch((file) =>
      runAt(
        withJournal(
          file,
          (journal) =>
            Effect.gen(function* () {
              const budget = budgetOf();
              yield* journal.admit(budget, writeOf({ intent: "k1" }));
              expect(yield* Effect.flip(journal.admit(budget, writeOf({ intent: "k1", operation: "message.post" })))).toMatchObject({ _tag: "IntentConflict" });
            }),
          fresh,
        ),
      ),
    );
  });
});

describe("the attempt migration", () => {
  const legacy = { "1_journal": journalMigrations["1_journal"], "2_spent": journalMigrations["2_spent"] };
  const seeded = (file: string) =>
    withSql(
      file,
      legacy,
      (sql) =>
        Effect.forEach(
          [
            ["c", "settled", "committed", 0],
            ["k", "claimed", null, 1],
            ["r", "released", "not_sent", 0],
            ["m", "dispatched", null, 1],
          ] as const,
          ([intent, state, outcome, held]) =>
            sql`INSERT INTO claim (id, account, scope, operation, effect, identity, intent, origin, class, route, weight, requests, held, class_start, day_start, state, outcome, created_at, settled_at)
              VALUES (${`claim-${intent}`}, 'account-a', 'profile-1', 'message.send', 'write', ${intent}, ${intent}, 'https://fixture.test', 'message', 'send', 1, 1, ${held}, ${start}, ${start - (start % day)}, ${state}, ${outcome}, ${start}, ${state === "settled" ? start : null})`,
          { discard: true },
        ),
      "fresh",
    );
  const cut = { ...journalMigrations, [`${Math.max(...Object.keys(journalMigrations).map((name) => Number.parseInt(name, 10))) + 1}_cut`]: Effect.die(new Error("cut after the attempt migration ran")) };

  test("a cut before the commit keeps the old schema, and the store after the commit finds every original intent, answers incomplete and sends nothing again", async () => {
    await scratch((file) =>
      runAt(
        Effect.gen(function* () {
          yield* seeded(file);
          const interrupted = yield* Effect.exit(withSql(file, cut, () => Effect.void));
          const columns = yield* withSql(file, legacy, (sql) => sql<{ readonly name: string }>`SELECT name FROM pragma_table_info('claim') WHERE name IN ('attempt', 'tool')`);
          const tables = yield* withSql(file, legacy, (sql) => sql<{ readonly name: string }>`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'claim_role'`);
          const observed = yield* withJournal(file, (journal) =>
            Effect.gen(function* () {
              yield* journal.recover;
              const budget = budgetOf();
              const states = yield* Effect.forEach(["c", "k", "r", "m", "never-used"], (intent) => Effect.map(journal.attemptByIntent("account-a", "profile-1", intent), (found) => Option.getOrUndefined(Option.map(found, ({ attempt }) => attempt))));
              const again = yield* Effect.forEach(["c", "r", "m"], (intent) => Effect.map(journal.admit(budget, writeOf({ intent, identity: intent })), ({ _tag, claim }) => [_tag, claim.id]));
              const tagOf = <A, E extends { readonly _tag: string }>(effect: Effect.Effect<A, E>) => Effect.map(Effect.result(effect), (result) => (Result.isFailure(result) ? result.failure._tag : "Sent"));
              const resumed = yield* tagOf(journal.resume("claim-k", budget, 1));
              const dispatched = yield* tagOf(sent(journal, "claim-m"));
              return { states, again, resumed, dispatched, claims: (yield* journal.claims).length };
            }),
          );
          const roles = yield* withSql(file, journalMigrations, (sql) => sql<{ readonly claim: string; readonly role: string; readonly class_units: number; readonly attempts: number }>`SELECT claim, role, class_units, attempts FROM claim_role ORDER BY claim`);
          expect({ interrupted: Exit.isFailure(interrupted) && Cause.pretty(interrupted.cause).includes("cut after the attempt migration ran"), columns, tables, roles, ...observed }).toEqual({
            interrupted: true,
            columns: [],
            tables: [],
            roles: ["c", "k", "m", "r"].map((intent) => ({ claim: `claim-${intent}`, role: "operation", class_units: 1, attempts: 1 })),
            states: [{ state: "incomplete" }, { state: "incomplete" }, { state: "incomplete" }, { state: "incomplete" }, undefined],
            again: [
              ["Duplicate", "claim-c"],
              ["Duplicate", "claim-r"],
              ["Duplicate", "claim-m"],
            ],
            resumed: "NotDispatchable",
            dispatched: "NotDispatchable",
            claims: 4,
          });
        }),
      ),
    );
  });
});

const roleOf = (role: string, operation: string, keys: { readonly class: string; readonly route: string }, weight: number, attempts: number): RoleReservation => ({
  role,
  operation,
  ...keys,
  weight,
  multiplicity: 1,
  attempts,
  handoffs: 1,
});
const tokenRole = roleOf("token", "csrf.token", { class: "read", route: "read" }, 1, 1);
const writeRole = roleOf("write", "message.send", { class: "message", route: "send" }, 2, 2);
const vectorOf = (overrides: Partial<Admission> = {}) => writeOf({ roles: [tokenRole, writeRole], ...overrides });

type Caps = { readonly read: number; readonly message: number; readonly readRoute: number; readonly sendRoute: number; readonly day: number };
const roomy: Caps = { read: 10, message: 10, readRoute: 10, sendRoute: 10, day: 100 };
const capped =
  (caps: Caps, overrides: Partial<Budget> = {}): Budgets =>
  (keys) =>
    budgetOf({ classLimit: keys.class === "read" ? caps.read : caps.message, routeLimit: keys.route === "read" ? caps.readRoute : caps.sendRoute, dayLimit: caps.day, ...overrides });
const keyed = [tokenRole, writeRole] as const;
const vectorSpent = (journal: Journal, budgets: Budgets) =>
  Effect.map(
    Effect.forEach(keyed, (keys) => journal.balances("account-a", typeof budgets === "function" ? budgets(keys) : budgets, keys)),
    ([read, message]) => ({ read: read?.class.spent, message: message?.class.spent, readRoute: read?.route.spent, sendRoute: message?.route.spent, day: read?.day.spent }),
  );
const none = { read: 0, message: 0, readRoute: 0, sendRoute: 0, day: 0 };
const taipei = (at: number) => {
  const begin = Math.floor((at + 8 * hour) / day) * day - 8 * hour;
  return { start: begin, end: begin + day };
};

describe("the reservation vector", () => {
  test("each key of a two-class, two-route vector one unit short refuses with every balance unchanged, and the exact budget debits every key once", async () => {
    const observed = await scratch((file) =>
      runAt(
        withJournal(
          file,
          (journal) =>
            Effect.gen(function* () {
              const exact: Caps = { read: 1, message: 2, readRoute: 1, sendRoute: 2, day: 3 };
              const shortKeys = ["read", "message", "readRoute", "sendRoute", "day"] as const;
              const refusals = yield* Effect.forEach(shortKeys, (key) =>
                Effect.map(Effect.flip(journal.admit(capped({ ...exact, [key]: exact[key] - 1 }), vectorOf())), (failure) => (failure._tag === "LimitReached" ? failure.key : failure._tag)),
              );
              const untouched = yield* vectorSpent(journal, capped(exact));
              const before = (yield* journal.claims).length;
              const entry = yield* journal.admit(capped(exact), vectorOf());
              return { refusals, untouched, before, entry: entry._tag, after: yield* vectorSpent(journal, capped(exact)), claims: (yield* journal.claims).length };
            }),
          fresh,
        ),
      ),
    );
    expect(observed).toEqual({
      refusals: ["class", "class", "route", "route", "day"],
      untouched: none,
      before: 0,
      entry: "Claimed",
      after: { read: 1, message: 2, readRoute: 1, sendRoute: 2, day: 3 },
      claims: 1,
    });
  });

  test("two routes that both hand out place 0 stamp only the route a request used", async () => {
    const observed = await scratch((file) =>
      runAt(
        withJournal(
          file,
          (journal) =>
            Effect.gen(function* () {
              const alpha = roleOf("lookup", "conversation.lookup", { class: "read", route: "alpha" }, 1, 1);
              const beta = roleOf("read", "conversation.read", { class: "read", route: "beta" }, 1, 1);
              const budget = budgetOf({ routeLimit: 1 });
              const first = yield* journal.admit(budget, readOf({ roles: [alpha, beta] }));
              yield* journal.spend(first.claim.id, "lookup", 1);
              yield* committed(journal, first.claim.id);
              const tagOf = (role: RoleReservation) => Effect.map(Effect.result(journal.admit(budget, readOf({ roles: [role] }))), (result) => (Result.isSuccess(result) ? result.success._tag : result.failure._tag));
              return { beta: yield* tagOf(beta), alpha: yield* tagOf(alpha) };
            }),
          fresh,
        ),
      ),
    );
    expect(observed).toEqual({ beta: "Claimed", alpha: "LimitReached" });
  });

  test("a vector spends each class in its own window, a UTC day for one and a UTC week for another, and a release refunds both into the admission windows", async () => {
    const observed = await scratch((file) =>
      runAt(
        withJournal(
          file,
          (journal) =>
            Effect.gen(function* () {
              const daily = roleOf("write", "message.send", { class: "message", route: "send" }, 1, 1);
              const weekly = roleOf("invite", "invite.send", { class: "invite", route: "send" }, 1, 1);
              const budgets = (keys: { readonly class: string }) => budgetOf({ classWindow: periodWindow(keys.class === "invite" ? "utcWeek" : "utcDay") });
              const classes = Effect.map(
                Effect.forEach([daily, weekly], (role) => journal.balances("account-a", budgets(role), role)),
                (balances) => balances.map((balance) => balance.class.spent),
              );
              const entry = yield* journal.admit(budgets, writeOf({ roles: [daily, weekly] }));
              const admitted = yield* classes;
              yield* advance(day);
              const nextDay = yield* classes;
              yield* journal.release(entry.claim.id, "sessionLost");
              const released = yield* classes;
              yield* TestClock.setTime(start);
              return { admitted, nextDay, released, admissionDay: yield* classes };
            }),
          fresh,
        ),
      ),
    );
    expect(observed).toEqual({ admitted: [1, 1], nextDay: [0, 1], released: [0, 0], admissionDay: [0, 0] });
  });

  test("a cut after each debit of a two-class, two-route vector leaves every key unchanged, and the next admission debits the vector once", async () => {
    const observed = await scratch((file) =>
      runAt(
        Effect.gen(function* () {
          const budgets = capped(roomy);
          const cut = (target: Step) => ({ options: { at: (step: Step) => (step === target ? Effect.die(new Error(`cut at ${target}`)) : Effect.void) } });
          yield* withJournal(file, (journal) => journal.claims, fresh);
          const cuts = yield* Effect.forEach(["class", "route", "day", "claim"] as const, (step) =>
            Effect.gen(function* () {
              const exit = yield* withJournal(file, (journal) => Effect.exit(journal.admit(budgets, vectorOf())), cut(step));
              const [spent, claims] = yield* withJournal(file, (journal) => Effect.all([vectorSpent(journal, budgets), journal.claims]));
              return { step, failed: Exit.isFailure(exit), spent, claims: claims.length };
            }),
          );
          yield* withJournal(file, (journal) => journal.admit(budgets, vectorOf()));
          return { cuts, after: yield* withJournal(file, (journal) => vectorSpent(journal, budgets)) };
        }),
      ),
    );
    expect(observed).toEqual({
      cuts: [
        { step: "class", failed: true, spent: none, claims: 0 },
        { step: "route", failed: true, spent: none, claims: 0 },
        { step: "day", failed: true, spent: none, claims: 0 },
        { step: "claim", failed: true, spent: none, claims: 0 },
      ],
      after: { read: 1, message: 2, readRoute: 1, sendRoute: 2, day: 3 },
    });
  });

  test("a vector claim resumed after local midnight moves its day units into the new local day and keeps its class and route reservations", async () => {
    const observed = await scratch((file) =>
      runAt(
        withJournal(
          file,
          (journal) =>
            Effect.gen(function* () {
              const budgets = capped(roomy, { classWindow: periodWindow("utcWeek"), dayWindow: taipei });
              const admission = vectorOf({ intent: "late", identity: "late" });
              yield* journal.admit(budgets, admission);
              const admitted = yield* vectorSpent(journal, budgets);
              yield* advance(8 * hour);
              const entry = yield* journal.admit(budgets, admission);
              yield* journal.resume(entry.claim.id, budgets, 3);
              const resumed = yield* vectorSpent(journal, budgets);
              yield* TestClock.setTime(start);
              return { entry: entry._tag, admitted, resumed, firstDay: (yield* vectorSpent(journal, budgets)).day };
            }),
          fresh,
        ),
      ),
    );
    expect(observed).toEqual({
      entry: "Resumed",
      admitted: { read: 1, message: 2, readRoute: 1, sendRoute: 2, day: 3 },
      resumed: { read: 1, message: 2, readRoute: 1, sendRoute: 2, day: 3 },
      firstDay: 0,
    });
  });

  test("a vector claim reopened after a cut takes no second class reservation, and a repeated prerequisite spends its route and day units", async () => {
    const reopened = (repeat: boolean) =>
      scratch((file) =>
        runAt(
          Effect.gen(function* () {
            const budgets = capped(roomy, { classWindow: periodWindow("utcWeek") });
            const admission = vectorOf({ intent: "cut", identity: "cut" });
            yield* withJournal(
              file,
              (journal) =>
                Effect.gen(function* () {
                  const entry = yield* journal.admit(budgets, admission);
                  yield* journal.spend(entry.claim.id, "token", 1);
                }),
              fresh,
            );
            return yield* withJournal(file, (journal) =>
              Effect.gen(function* () {
                const { eligible } = yield* journal.recover;
                const entry = yield* journal.admit(budgets, admission);
                yield* journal.resume(entry.claim.id, budgets, 3);
                const resumed = yield* vectorSpent(journal, budgets);
                if (repeat) yield* journal.spend(entry.claim.id, "token", 1);
                yield* sent(journal, entry.claim.id);
                yield* journal.settle(entry.claim.id, { outcome: "committed", classes: { read: 1, message: 2 } }, "succeeded");
                return { eligible: eligible.length, entry: entry._tag, resumed, settled: yield* vectorSpent(journal, budgets) };
              }),
            );
          }),
        ),
      );
    const observed = { again: await reopened(true), once: await reopened(false) };
    const resumed = { read: 1, message: 2, readRoute: 2, sendRoute: 2, day: 4 };
    expect(observed).toEqual({
      again: { eligible: 1, entry: "Resumed", resumed, settled: { read: 1, message: 2, readRoute: 2, sendRoute: 2, day: 4 } },
      once: { eligible: 1, entry: "Resumed", resumed, settled: { read: 1, message: 2, readRoute: 1, sendRoute: 2, day: 3 } },
    });
  });
});

describe("the charge of a write that Chrome may send twice", () => {
  const budgets = capped(roomy, { classWindow: periodWindow("utcWeek") });

  test("both reserved requests stay charged after the handoff for each outcome and after a restart, and a release before the handoff charges none", async () => {
    const charged = (end: (journal: Journal, claim: string) => Effect.Effect<void, unknown>) =>
      scratch((file) =>
        runAt(
          Effect.gen(function* () {
            yield* withJournal(file, (journal) => Effect.flatMap(journal.admit(budgets, vectorOf()), ({ claim }) => Effect.orDie(end(journal, claim.id))), fresh);
            const { sendRoute, day: units } = yield* withJournal(file, (journal) => vectorSpent(journal, budgets));
            return { sendRoute, units };
          }),
        ),
      );
    const settled = (outcome: "committed" | "rejected" | "maybe_committed") => charged((journal, claim) => Effect.andThen(sent(journal, claim), journal.settle(claim, { outcome }, "succeeded")));
    const observed = { committed: await settled("committed"), rejected: await settled("rejected"), unknown: await settled("maybe_committed"), released: await charged((journal, claim) => journal.release(claim, "sessionLost")) };
    const both = { sendRoute: 2, units: 2 };
    expect(observed).toEqual({ committed: both, rejected: both, unknown: both, released: { sendRoute: 0, units: 0 } });
  });

  test("a write role that reserves no handoff fails before the send and leaves its claim and its charge unchanged", async () => {
    const observed = await scratch((file) =>
      runAt(
        withJournal(
          file,
          (journal) =>
            Effect.gen(function* () {
              const { claim } = yield* journal.admit(budgets, vectorOf({ roles: [tokenRole, { ...writeRole, handoffs: 0 }] }));
              const before = yield* vectorSpent(journal, budgets);
              let sends = 0;
              const exit = yield* Effect.exit(journal.handoff(claim.id, Effect.sync(() => (sends += 1))));
              const after = yield* vectorSpent(journal, budgets);
              return { died: Exit.isFailure(exit) && Cause.hasDies(exit.cause), sends, state: yield* journal.stateOf(claim.id), unchanged: Bun.deepEquals(before, after) };
            }),
          fresh,
        ),
      ),
    );
    expect(observed).toEqual({ died: true, sends: 0, state: "claimed", unchanged: true });
  });
});

describe("a new account of a site with deleted ones", () => {
  const { origin } = writeOf();
  const spend = (journal: Journal, account: string, identity: string, weight: number, requests: number) => journal.admit(budgetOf(), writeOf({ account, identity, weight, requests }));
  const countsOf = (journal: Journal, account: string) =>
    Effect.map(journal.balances(account, budgetOf(), names), ({ class: inClass, route, day: inDay }) => ({ class: [inClass.spent, inClass.taken], route: route.spent, day: [inDay.spent, inDay.taken] }));
  const holdOf = (journal: Journal, account: string) => Effect.map(Effect.result(journal.cooled(account, origin)), (result) => (Result.isFailure(result) ? result.failure : "no hold"));

  test("starts with the sum of what they have spent in each window that still runs and with their latest hold, the same after a second takeover, and counts its own use on top", async () => {
    await scratch((file) =>
      runAt(
        withJournal(
          file,
          (journal) =>
            Effect.gen(function* () {
              yield* spend(journal, "gone-1", "i-1", 2, 3);
              yield* advance(hour);
              yield* spend(journal, "gone-1", "i-2", 1, 1);
              yield* spend(journal, "gone-2", "i-1", 1, 1);
              yield* spend(journal, "other", "i-1", 4, 4);
              const now = start + hour;
              yield* journal.coolDown("gone-1", origin, { until: now + hour, untilOrigin: "provider" });
              yield* journal.coolDown("gone-2", origin, { until: now + 2 * hour, untilOrigin: "core" });
              yield* journal.takeOver("new", ["gone-1", "gone-2"]);
              yield* journal.takeOver("new", ["gone-1", "gone-2"]);
              const taken = { counts: yield* countsOf(journal, "new"), hold: yield* holdOf(journal, "new"), other: yield* countsOf(journal, "other") };
              yield* advance(2 * hour);
              yield* spend(journal, "new", "i-1", 1, 1);
              expect({ taken, later: { counts: yield* countsOf(journal, "new"), hold: yield* holdOf(journal, "new") } }).toEqual({
                taken: { counts: { class: [2, 2], route: 0, day: [5, 5] }, hold: expect.objectContaining({ _tag: "CoolingDown", until: now + 2 * hour, untilOrigin: "core" }), other: { class: [4, 0], route: 4, day: [4, 0] } },
                later: { counts: { class: [1, 0], route: 1, day: [6, 5] }, hold: "no hold" },
              });
            }),
          fresh,
        ),
      ),
    );
  });

  test("keeps its own use and its own longer wait when it takes over again", async () => {
    await scratch((file) =>
      runAt(
        withJournal(
          file,
          (journal) =>
            Effect.gen(function* () {
              yield* spend(journal, "gone", "i-1", 1, 3);
              yield* journal.coolDown("gone", origin, { until: start + hour, untilOrigin: "core" });
              yield* spend(journal, "new", "i-1", 1, 2);
              yield* journal.coolDown("new", origin, { until: start + 2 * hour, untilOrigin: "provider" });
              for (const _ of [1, 2]) yield* journal.takeOver("new", ["gone"]);
              expect({ counts: yield* countsOf(journal, "new"), hold: yield* holdOf(journal, "new") }).toEqual({
                counts: { class: [2, 1], route: 2, day: [5, 3] },
                hold: expect.objectContaining({ until: start + 2 * hour, untilOrigin: "provider" }),
              });
            }),
          fresh,
        ),
      ),
    );
  });

  test("counts nothing twice when the account that took over is deleted as well", async () => {
    await scratch((file) =>
      runAt(
        withJournal(
          file,
          (journal) =>
            Effect.gen(function* () {
              yield* spend(journal, "gone-1", "i-1", 1, 3);
              yield* journal.takeOver("gone-2", ["gone-1"]);
              yield* journal.passedOn(["gone-1"]);
              yield* spend(journal, "gone-2", "i-1", 1, 1);
              yield* journal.takeOver("new", ["gone-1", "gone-2"]);
              expect(yield* countsOf(journal, "new")).toEqual({ class: [2, 2], route: 0, day: [4, 4] });
            }),
          fresh,
        ),
      ),
    );
  });
});

describe("fence readers", () => {
  test("J1 invalidated lists the fence strings of a write claim sorted and none for a read", async () => {
    await scratch((file) =>
      runAt(
        withJournal(
          file,
          (journal) =>
            Effect.gen(function* () {
              const write = yield* journal.admit(budgetOf(), writeOf({ invalidates: ["message:k", "conversation:c"] }));
              const read = yield* journal.admit(budgetOf(), readOf());
              expect({ write: yield* journal.invalidated(write.claim.id), read: yield* journal.invalidated(read.claim.id) }).toEqual({ write: ["conversation", "conversation:c", "message", "message:k"], read: [] });
            }),
          fresh,
        ),
      ),
    );
  });

  test("J2 fences agree with fenceOf and storable per key, in input order, through every claim state", async () => {
    await scratch((file) =>
      runAt(
        withJournal(
          file,
          (journal) =>
            Effect.gen(function* () {
              const { claim } = yield* journal.admit(budgetOf(), writeOf({ invalidates: ["message:k"] }));
              const keys = [
                { account: "account-a", entity: "message:k" },
                { account: "account-b", entity: "message:k" },
                { account: "account-a", entity: "message:never" },
                { account: "account-a", entity: "message:k" },
              ];
              const observed = [];
              for (const step of [Effect.void, sent(journal, claim.id), journal.settle(claim.id, { outcome: "maybe_committed" }, "outcomeUnknown"), journal.settle(claim.id, { outcome: "committed" }, "succeeded")]) {
                yield* step;
                const rows = yield* journal.fences(keys);
                const expected = yield* Effect.forEach(keys, ({ account, entity }) =>
                  Effect.gen(function* () {
                    const epoch = yield* journal.fenceOf(account, entity);
                    return { account, entity, epoch, open: !(yield* journal.storable(account, entity, epoch)) };
                  }),
                );
                expect(rows).toEqual(expected);
                observed.push(rows.map(({ epoch, open }) => [epoch, open]));
              }
              expect(observed).toEqual([
                [[0, false], [0, false], [0, false], [0, false]],
                [[1, true], [0, false], [0, false], [1, true]],
                [[2, false], [0, false], [0, false], [2, false]],
                [[3, false], [0, false], [0, false], [3, false]],
              ]);
            }),
          fresh,
        ),
      ),
    );
  });
});

describe("a renewed journal", () => {
  const names = { class: "message", route: "send" };
  const renewedAt = (file: string) => withSql(file, journalMigrations, markRenewed, "fresh");
  const asked = (journal: Journal, budget: Budget, account: string) =>
    Effect.map(Effect.result(journal.admit(budget, writeOf({ account, identity: crypto.randomUUID() }))), (result) => (Result.isFailure(result) ? [result.failure._tag, "resetAt" in result.failure ? result.failure.resetAt - start : undefined] : result.success._tag));

  test("refuses each account until the window that began before it ends and the next one is an hour old, and counts from zero then", async () => {
    await scratch((file) =>
      runAt(
        Effect.gen(function* () {
          yield* advance(50 * 60_000);
          yield* renewedAt(file);
          const budget = budgetOf({ classLimit: 2, dayWindow: periodWindow("utcDay") });
          const observed = yield* withJournal(file, (journal) =>
            Effect.gen(function* () {
              const shown = Effect.map(journal.balances("account-a", budget, names), ({ class: inClass, route, day: inDay }) => ({ class: [inClass.spent, inClass.renewedUntil], route: route.spent, day: [inDay.spent, inDay.renewedUntil] }));
              const first = [yield* asked(journal, budget, "account-a"), yield* asked(journal, budget, "account-b"), yield* shown];
              yield* advance(hour - 1);
              const raised = yield* asked(journal, budgetOf({ classLimit: 100, dayLimit: 1_000, dayWindow: periodWindow("utcDay") }), "account-a");
              yield* advance(1);
              const byDay = [yield* asked(journal, budget, "account-a"), yield* shown];
              yield* advance(day - 9 * hour - 110 * 60_000);
              return { first, raised, byDay, next: [yield* asked(journal, budget, "account-a"), yield* asked(journal, budget, "account-a"), yield* asked(journal, budget, "account-a"), yield* shown] };
            }),
          );
          const [hold, midnight] = [110 * 60_000, day - 9 * hour];
          expect(observed).toEqual({
            first: [["LimitReached", hold], ["LimitReached", hold], { class: [2, start + hold], route: 0, day: [100, start + midnight] }],
            raised: ["LimitReached", hold],
            byDay: [["LimitReached", midnight], { class: [0, undefined], route: 0, day: [100, start + midnight] }],
            next: ["Claimed", "Claimed", ["LimitReached", midnight + hour], { class: [2, undefined], route: 2, day: [2, undefined] }],
          });
        }),
      ),
    );
  });

  test("refuses a day until it ends in the time zone of the device, also in a zone that the device changed to since", async () => {
    const reader = { dataVersion, offsetAt, offsetChanges };
    const inZone = (zone: TimeZone) => zonedBudget(reader, zone, { classLimit: 5, classPeriod: "utcDay", routeLimit: 5, dayLimit: 5 });
    const waits = (journal: Journal, zone: TimeZone, account: string) =>
      Effect.gen(function* () {
        const found: Array<string> = [];
        while (true) {
          const answer = yield* asked(journal, inZone(zone), account);
          if (typeof answer === "string") return [...found, answer];
          const reset = start + Number(answer[1]);
          found.push(new Date(reset).toISOString().slice(0, 13));
          yield* TestClock.setTime(reset);
        }
      });
    const observed = await Promise.all(
      ([["Etc/UTC"], ["America/Los_Angeles"], ["Etc/UTC", "America/Los_Angeles"]] as const).map((zones) =>
        scratch((file) =>
          runAt(
            Effect.andThen(
              renewedAt(file),
              withJournal(file, (journal) =>
                Effect.gen(function* () {
                  const found = [];
                  for (const zone of zones) found.push(yield* waits(journal, zone, zone));
                  return found;
                }),
              ),
            ),
          ),
        ),
      ),
    );
    expect(observed).toEqual([[["2026-12-11T00", "Claimed"]], [["2026-12-11T00", "2026-12-11T08", "Claimed"]], [["2026-12-11T00", "Claimed"], ["2026-12-11T08", "Claimed"]]]);
  });

  test("is not what a journal from before renewals becomes: it keeps what each account has spent and taken over, and counts on", async () => {
    const before = migrationsBefore("9_renewal");
    const observed = await scratch((file) =>
      runAt(
        Effect.gen(function* () {
          yield* withSql(file, before, (sql) => sql`INSERT INTO counter (account, kind, name, starts, spent, taken) VALUES ('account-a', 'class', 'message', ${start}, 3, 2), ('account-a', 'day', '', ${start - 9 * hour}, 5, 4)`, "fresh");
          const shown = (journal: Journal) => Effect.map(journal.balances("account-a", budgetOf(), names), ({ class: inClass, day: inDay }) => [inClass.spent, inClass.taken, inDay.spent, inDay.taken]);
          const first = yield* withJournal(file, (journal) => Effect.all([journal.renewedAt, shown(journal), asked(journal, budgetOf(), "account-a")]));
          return { first, again: yield* withJournal(file, (journal) => Effect.all([journal.renewedAt, shown(journal)])) };
        }),
      ),
    );
    expect(observed).toEqual({ first: [undefined, [3, 2, 5, 4], "Claimed"], again: [undefined, [4, 2, 6, 4]] });
  });

  test("gives every entity a fence that no earlier journal gave", async () => {
    await scratch((file) =>
      runAt(
        Effect.gen(function* () {
          yield* renewedAt(file);
          yield* advance(2 * day);
          const observed = yield* withJournal(file, (journal) =>
            Effect.gen(function* () {
              const before = [yield* journal.fenceOf("account-a", "message:k"), ...(yield* journal.fences([{ account: "account-b", entity: "message" }])).map(({ epoch }) => epoch)];
              const { claim } = yield* journal.admit(budgetOf(), writeOf({ invalidates: ["message:k"] }));
              yield* sent(journal, claim.id);
              return { before, after: yield* journal.fenceOf("account-a", "message:k") };
            }),
          );
          expect(observed).toEqual({ before: [start, start], after: start + 1 });
        }),
      ),
    );
  });
});

describe("the scope fence migration", () => {
  test("a write claimed before the migration raises the scope fence of its entity when it is marked", async () => {
    await scratch((file) =>
      runAt(
        Effect.gen(function* () {
          const before = migrationsBefore("6_scope_fence");
          yield* withSql(file, before, (sql) => Effect.all([sql`ALTER TABLE cooldown ADD COLUMN until_origin TEXT`, sql`ALTER TABLE counter ADD COLUMN taken INTEGER NOT NULL DEFAULT 0`, sql`CREATE TABLE renewal (id INTEGER PRIMARY KEY, at INTEGER NOT NULL)`, sql`ALTER TABLE claim_role ADD COLUMN unit TEXT NOT NULL DEFAULT 'request'`, sql`ALTER TABLE history ADD COLUMN unit TEXT NOT NULL DEFAULT 'request'`], { discard: true }), "fresh");
          const claim = yield* withJournal(file, (journal) => Effect.map(journal.admit(budgetOf(), writeOf({ invalidates: ["message:k"] })), ({ claim }) => claim.id), { migrations: before });
          yield* withSql(file, before, (sql) =>
            Effect.all([sql`ALTER TABLE cooldown DROP COLUMN until_origin`, sql`ALTER TABLE counter DROP COLUMN taken`, sql`DROP TABLE renewal`, sql`ALTER TABLE claim_role DROP COLUMN unit`, sql`ALTER TABLE history DROP COLUMN unit`, sql`DELETE FROM invalidation WHERE instr(entity, ':') = 0`], { discard: true }),
          );
          const observed = yield* withJournal(file, (journal) =>
            Effect.gen(function* () {
              yield* sent(journal, claim);
              return { invalidated: yield* journal.invalidated(claim), scope: yield* journal.fenceOf("account-a", "message"), key: yield* journal.fenceOf("account-a", "message:k") };
            }),
          );
          expect(observed).toEqual({ invalidated: ["message", "message:k"], scope: 1, key: 1 });
        }),
      ),
    );
  });
});

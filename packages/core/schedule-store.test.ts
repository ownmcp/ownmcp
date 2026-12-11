import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Deferred, Effect, Fiber } from "effect";
import type { Change, ScheduleStore } from "./schedule-store.ts";
import { advance, day, runAt } from "./test/journal-store.ts";
import type { Rule } from "./schedule.ts";
import { owner, ruleOf, type RuleInput, withSchedule } from "./test/schedule-store.ts";

const scratch = async <A>(use: (directory: string) => Promise<A>) => {
  const directory = await mkdtemp(path.join(tmpdir(), "ownmcp-schedule-test-"));
  try {
    return await use(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
};

type Store = ScheduleStore<Rule, RuleInput>;

const account = "account-a";
const fresh = { generation: "fresh" } as const;
const wednesday = ruleOf({ weekdays: ["wednesday"], start: "08:00", end: "18:00" });

const withTwoRules = (store: Store) =>
  Effect.gen(function* () {
    const empty = yield* store.show(account);
    yield* store.replace({ account, rules: [{ rule: ruleOf() }, { rule: wednesday }], expectedRevision: empty.revision, closedDates: ["2027-01-13"] }, owner);
    return yield* store.show(account);
  });

const run = <A, E>(use: (store: Store) => Effect.Effect<A, E>, session: { readonly pairLimit?: number; readonly beforeRules?: Effect.Effect<void> } = {}) =>
  scratch((directory) => runAt(withSchedule(path.join(directory, "settings.sqlite"), use, { ...fresh, ...session })));

const ends = (store: Store) => Effect.map(store.show(account), (view) => view.rules.map(({ id, rule }) => `${id} ${rule.end}`));

describe("schedule store", () => {
  test("an empty schedule shows its initial revision, and a replacement assigns ids and keeps an omitted state and closed dates", async () => {
    await run((store) =>
      Effect.gen(function* () {
        const empty = yield* store.show(account);
        expect({ on: empty.on, closedDates: empty.closedDates, rules: empty.rules }).toEqual({ on: true, closedDates: [], rules: [] });
        const shown = yield* withTwoRules(store);
        expect(shown.rules.map(({ id }) => id)).toEqual(["r1", "r2"]);
        expect(shown.closedDates).toEqual(["2027-01-13"]);
        expect(shown.revision).not.toBe(empty.revision);
        const switched = yield* store.replace({ account, rules: [{ id: "r1", rule: ruleOf() }, { id: "r2", rule: wednesday }], expectedRevision: shown.revision, on: false }, owner);
        expect(switched.status).toBe("applied");
        const after = yield* store.show(account);
        expect({ on: after.on, closedDates: after.closedDates, revisions: after.rules.map(({ revision }) => revision) }).toEqual({ on: false, closedDates: ["2027-01-13"], revisions: shown.rules.map(({ revision }) => revision) });
      }),
    );
  });

  test("a show returns one committed state while a replacement commits from another fiber between its reads", async () => {
    const gate = { armed: false, reached: Effect.runSync(Deferred.make<void>()), go: Effect.runSync(Deferred.make<void>()) };
    const beforeRules = Effect.suspend(() => {
      if (!gate.armed) return Effect.void;
      gate.armed = false;
      return Effect.andThen(Deferred.succeed(gate.reached, undefined), Deferred.await(gate.go));
    });
    const observed = await run(
      (store) =>
        Effect.gen(function* () {
          const before = yield* withTwoRules(store);
          gate.armed = true;
          const reading = yield* Effect.forkChild(store.show(account));
          yield* Deferred.await(gate.reached);
          const [first, second] = before.rules;
          const replacing = yield* Effect.forkChild(
            store.replace({ account, rules: [{ id: first?.id ?? "", rule: ruleOf({ end: "17:00" }) }, { id: second?.id ?? "", rule: wednesday }], expectedRevision: before.revision, closedDates: ["2027-01-14"] }, owner),
          );
          yield* Effect.race(Effect.asVoid(Fiber.await(replacing)), Effect.forEach(Array.from({ length: 500 }), () => Effect.yieldNow, { discard: true }));
          yield* Deferred.succeed(gate.go, undefined);
          const shown = yield* Fiber.join(reading);
          const replaced = yield* Fiber.join(replacing);
          return { before, shown, replaced: replaced.status, after: yield* store.show(account) };
        }),
      { beforeRules },
    );
    expect(observed.shown).toEqual(observed.before);
    expect(observed.replaced).toBe("applied");
    expect(observed.after.closedDates).toEqual(["2027-01-14"]);
  });

  test("a rule edit compares the rule revision before the value and advances only what changed", async () => {
    await run((store) =>
      Effect.gen(function* () {
        const shown = yield* withTwoRules(store);
        const [first, second] = shown.rules;
        if (first === undefined || second === undefined) return expect(shown.rules.length).toBe(2);
        expect(yield* store.setRule({ account, ruleId: first.id, rule: ruleOf(), expectedRevision: first.revision }, owner)).toEqual({ status: "unchanged", revision: first.revision });
        const changed = yield* store.setRule({ account, ruleId: first.id, rule: ruleOf({ end: "17:00" }), expectedRevision: first.revision }, owner);
        expect(changed.status).toBe("applied");
        expect(changed.revision).not.toBe(first.revision);
        const staleEqual = yield* Effect.flip(store.setRule({ account, ruleId: first.id, rule: ruleOf({ end: "17:00" }), expectedRevision: first.revision }, owner));
        expect(staleEqual).toMatchObject({ _tag: "SettingsConflict", read: "schedule show" });
        const after = yield* store.show(account);
        expect(after.rules.map(({ revision }) => revision)).toEqual([changed.revision, second.revision]);
        expect(after.revision).not.toBe(shown.revision);
        yield* store.off({ account, expectedRevision: after.revision }, owner);
        yield* store.setRule({ account, ruleId: second.id, rule: ruleOf({ weekdays: ["wednesday"], start: "08:00", end: "17:30" }), expectedRevision: second.revision }, owner);
        expect((yield* store.show(account)).on).toBe(false);
      }),
    );
  });

  test("a replacement keeps rule revisions on reorder, refuses unknown or repeated ids and never reuses a retired id", async () => {
    await run((store) =>
      Effect.gen(function* () {
        const shown = yield* withTwoRules(store);
        const reordered = yield* store.replace({ account, rules: [{ id: "r2", rule: wednesday }, { id: "r1", rule: ruleOf() }], expectedRevision: shown.revision }, owner);
        const view = yield* store.show(account);
        expect(view.rules.map(({ id, revision }) => `${id} ${revision}`)).toEqual([`r2 ${shown.rules[1]?.revision}`, `r1 ${shown.rules[0]?.revision}`]);
        expect(view.revision).toBe(reordered.revision);
        const repeated = yield* Effect.flip(store.replace({ account, rules: [{ id: "r1", rule: ruleOf() }, { id: "r1", rule: ruleOf() }], expectedRevision: view.revision }, owner));
        const unknown = yield* Effect.flip(store.replace({ account, rules: [{ id: "r9", rule: ruleOf() }], expectedRevision: view.revision }, owner));
        expect([repeated, unknown]).toMatchObject([
          { _tag: "InputInvalid", paths: ["/rules/1/id"] },
          { _tag: "InputInvalid", paths: ["/rules/0/id"] },
        ]);
        const removed = yield* store.replace({ account, rules: [{ id: "r1", rule: ruleOf() }], expectedRevision: view.revision }, owner);
        yield* store.replace({ account, rules: [{ id: "r1", rule: ruleOf() }, { rule: wednesday }], expectedRevision: removed.revision }, owner);
        expect((yield* store.show(account)).rules.map(({ id }) => id)).toEqual(["r1", "r3"]);
        const stale = yield* Effect.flip(store.replace({ account, rules: [], expectedRevision: removed.revision }, owner));
        expect(stale._tag).toBe("SettingsConflict");
      }),
    );
  });

  test("a contested rule has one winner, one conflict and one receipt in both orders, and disjoint edits keep both values", async () => {
    await run((store) =>
      Effect.gen(function* () {
        const shown = yield* withTwoRules(store);
        const [first, second] = shown.rules;
        if (first === undefined || second === undefined) return expect(shown.rules.length).toBe(2);
        const contest = (ruleId: string, revision: string, ends: readonly [string, string], start: string) =>
          Effect.forEach(ends, (end) => Effect.result(store.setRule({ account, ruleId, rule: ruleOf({ start, end }), expectedRevision: revision }, owner)), { concurrency: 2 });
        const one = yield* contest(first.id, first.revision, ["17:00", "18:00"], "09:00");
        const other = yield* contest(second.id, second.revision, ["18:00", "17:00"], "08:00");
        const outcomes = [...one, ...other].map((result) => (result._tag === "Success" ? result.success.status : result.failure._tag));
        expect(outcomes.toSorted()).toEqual(["SettingsConflict", "SettingsConflict", "applied", "applied"]);
        const receipts = yield* store.receipts(account);
        expect([first.id, second.id].map((ruleId) => receipts.filter((receipt) => receipt.ruleId === ruleId).length)).toEqual([1, 1]);
        const view = yield* store.show(account);
        const third = view.rules[0];
        const fourth = view.rules[1];
        if (third === undefined || fourth === undefined) return expect(view.rules.length).toBe(2);
        yield* store.setRule({ account, ruleId: third.id, rule: ruleOf({ end: "15:00" }), expectedRevision: third.revision }, owner);
        yield* store.setRule({ account, ruleId: fourth.id, rule: ruleOf({ start: "08:00", end: "15:30" }), expectedRevision: fourth.revision }, owner);
        expect(yield* ends(store)).toEqual(["r1 15:00", "r2 15:30"]);
      }),
    );
  });

  test("off keeps the rules and dates, and an invalid rule or date in either setter leaves the stored schedule unchanged", async () => {
    await run((store) =>
      Effect.gen(function* () {
        const shown = yield* withTwoRules(store);
        const switched = yield* store.off({ account, expectedRevision: shown.revision }, owner);
        expect(switched.status).toBe("applied");
        const off = yield* store.show(account);
        expect({ on: off.on, closedDates: off.closedDates, rules: off.rules }).toEqual({ on: false, closedDates: shown.closedDates, rules: shown.rules });
        expect(yield* store.off({ account, expectedRevision: off.revision }, owner)).toEqual({ status: "unchanged", revision: off.revision });
        const first = off.rules[0];
        if (first === undefined) return expect(off.rules.length).toBe(2);
        const refusals = yield* Effect.all([
          Effect.flip(store.setRule({ account, ruleId: first.id, rule: ruleOf({ start: "10:00", end: "09:00" }), expectedRevision: first.revision }, owner)),
          Effect.flip(store.replace({ account, rules: [{ rule: ruleOf({ zone: "Factory" as RuleInput["zone"] }) }], expectedRevision: off.revision }, owner)),
          Effect.flip(store.replace({ account, rules: [], expectedRevision: off.revision, closedDates: ["2027-02-30"] }, owner)),
        ]);
        expect(refusals.map((refusal) => (refusal._tag === "InputInvalid" ? refusal.paths : refusal._tag))).toEqual([["/rule/end"], ["/rules/0/rule/zone"], ["/closedDates/0"]]);
        expect(yield* store.show(account)).toEqual(off);
      }),
    );
  });

  test("a restore takes the retained prior value at a fresh revision and refuses a stale, foreign or mismatching source", async () => {
    await run((store) =>
      Effect.gen(function* () {
        yield* withTwoRules(store);
        const current = (ruleId: string) => Effect.map(store.show(account), (view) => view.rules.find((rule) => rule.id === ruleId)?.revision ?? "");
        const edit = (ruleId: string, fields: Partial<RuleInput>) => Effect.flatMap(current(ruleId), (revision) => store.setRule({ account, ruleId, rule: ruleOf(fields), expectedRevision: revision }, owner));
        const receiptOf = (change: Change) => (change.status === "applied" ? change.receipt.change : "");
        const restore = (ruleId: string, reverses: string, rule?: RuleInput) =>
          Effect.flatMap(current(ruleId), (revision) => store.restore({ account, ruleId, expectedRevision: revision, reverses, ...(rule === undefined ? {} : { rule }) }, owner));
        const seventeen = receiptOf(yield* edit("r1", { end: "17:00" }));
        const sibling = receiptOf(yield* edit("r2", { weekdays: ["wednesday"], start: "08:00", end: "17:30" }));
        const restored = yield* restore("r1", seventeen);
        expect(restored.status === "applied" ? { reverses: restored.receipt.reverses, history: restored.receipt.history } : restored).toEqual({ reverses: seventeen, history: "retained" });
        expect(yield* ends(store)).toEqual(["r1 16:00", "r2 17:30"]);
        const eighteen = receiptOf(yield* edit("r1", { end: "18:00" }));
        const mismatching = yield* Effect.flip(restore("r1", eighteen, ruleOf({ end: "17:00" })));
        const foreign = yield* Effect.flip(restore("r1", sibling));
        expect([mismatching, foreign]).toMatchObject([{ _tag: "InputInvalid", paths: ["/rule"] }, { _tag: "SettingsConflict" }]);
        expect((yield* restore("r1", eighteen, ruleOf())).status).toBe("applied");
        const nineteen = receiptOf(yield* edit("r1", { end: "19:00" }));
        yield* edit("r1", { end: "16:00" });
        const later = yield* Effect.flip(restore("r1", nineteen));
        expect(later._tag).toBe("SettingsConflict");
        expect(yield* ends(store)).toEqual(["r1 16:00", "r2 17:30"]);
      }),
    );
  });

  test("a target at its pair limit commits with history capacity, keeps earlier pairs, and another target still retains a pair", async () => {
    await run(
      (store) =>
        Effect.gen(function* () {
          yield* withTwoRules(store);
          const edit = (ruleId: string, end: string) =>
            Effect.flatMap(store.show(account), (view) => store.setRule({ account, ruleId, rule: ruleOf({ end }), expectedRevision: view.rules.find((rule) => rule.id === ruleId)?.revision ?? "" }, owner));
          const changes = [yield* edit("r1", "17:00"), yield* edit("r1", "18:00"), yield* edit("r1", "19:00"), yield* edit("r2", "17:00")];
          const receipts = changes.flatMap((change) => (change.status === "applied" ? [change.receipt] : []));
          expect(receipts.map(({ ruleId, history }) => `${ruleId} ${history}`)).toEqual(["r1 retained", "r1 retained", "r1 capacity", "r2 retained"]);
          const pairs = yield* Effect.forEach(receipts, ({ change }) => store.pairOf(change));
          expect(pairs.map((pair) => (pair === undefined ? null : [JSON.parse(pair.prior).end, JSON.parse(pair.next).end]))).toEqual([["16:00", "17:00"], ["17:00", "18:00"], null, ["18:00", "17:00"]]);
          const view = yield* store.show(account);
          const unavailable = yield* Effect.flip(store.restore({ account, ruleId: "r1", expectedRevision: view.rules[0]?.revision ?? "", reverses: receipts[2]?.change ?? "" }, owner));
          expect(unavailable._tag).toBe("SettingHistoryUnavailable");
        }),
      { pairLimit: 2 },
    );
  });

  test("a reopened store keeps state and revisions across time, and a revision of another store generation conflicts", async () => {
    await scratch((directory) =>
      runAt(
        Effect.gen(function* () {
          const file = path.join(directory, "settings.sqlite");
          const other = path.join(directory, "other.sqlite");
          const before = yield* withSchedule(file, withTwoRules, fresh);
          yield* advance(3 * day);
          const reopened = yield* withSchedule(file, (store) => store.show(account));
          expect(reopened).toEqual(before);
          yield* withSchedule(other, withTwoRules, fresh);
          const foreign = yield* withSchedule(other, (store) => Effect.flip(store.replace({ account, rules: [], expectedRevision: before.revision }, owner)));
          expect(foreign._tag).toBe("SettingsConflict");
          expect((yield* withSchedule(other, (store) => store.show(account))).rules.length).toBe(2);
        }),
      ),
    );
  });
});

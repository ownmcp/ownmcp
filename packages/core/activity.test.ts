import { describe, expect, test } from "bun:test";
import { copyFileSync, existsSync } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Deferred, Effect, Fiber, Result } from "effect";
import { TestClock } from "effect/testing";
import type { ActivityChange } from "@ownmcp.dev/contracts/settings";
import type { ActivityRequest } from "./activity.ts";
import { registrationOf, scopeOf } from "./grant.ts";
import type { LimitTarget } from "./limit-store.ts";
import { makeHarness } from "./recorder.ts";
import { type Actor, localOwner } from "./schedule-store.ts";
import { limitTo, rulesTo, ruleTo, type SettingsSession, type SettingsStores, withActivity } from "./test/activity-store.ts";
import { advance, hour, runAt, start } from "./test/journal-store.ts";
import { ruleOf } from "./test/schedule-store.ts";

const scratch = async <A>(use: (directory: string) => Promise<A>) => {
  const directory = await mkdtemp(path.join(tmpdir(), "ownmcp-activity-test-"));
  try {
    return await use(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
};

const account = "account-a";
const other = "account-b";
const messages: LimitTarget = { account, key: "class", name: "message" };
const daily: LimitTarget = { account, key: "day", name: null };
const assistant = (profile: string): Actor => ({ principal: profile, entry: "stdio" });

const run = <A, E>(use: (stores: SettingsStores) => Effect.Effect<A, E>, session: SettingsSession = {}) =>
  scratch((directory) => runAt(withActivity(path.join(directory, "settings.sqlite"), use, { generation: "fresh", ...session })));

const read = ({ activity }: SettingsStores, request: Partial<ActivityRequest> = {}, reader: Actor = localOwner) => activity.page({ account, limit: 100, ...request }, reader);

const targetOf = (change: ActivityChange) => (change.setting === "limit" ? (change.name ?? change.key) : (change.ruleId ?? "schedule"));

const heads = (changes: ReadonlyArray<ActivityChange>) => changes.map((change) => `${targetOf(change)} ${change.history === "retained" ? (change.isHead ? "head" : "earlier") : change.history}`);

const yields = (count: number) => Effect.forEach(Array.from({ length: count }), () => Effect.yieldNow, { discard: true });

describe("activity", () => {
  test("a page holds the newest change with its values, the next page the older one, and a change made between the pages is on neither", async () => {
    const seen = await run((stores) =>
      Effect.gen(function* () {
        const first = yield* limitTo(stores, messages, 10, localOwner);
        yield* advance(hour);
        const second = yield* limitTo(stores, daily, 150, localOwner);
        const one = yield* read(stores, { limit: 1 });
        yield* advance(hour);
        yield* limitTo(stores, messages, 11, localOwner);
        yield* rulesTo(stores, account, [{ rule: ruleOf() }], localOwner);
        const two = yield* read(stores, { limit: 1, cursor: one.cursor ?? "" });
        return { ids: [first, second], one: one.changes, more: typeof one.cursor, two: two.changes, end: two.cursor };
      }),
    );
    expect(seen.one).toMatchObject([{ change: seen.ids[1], setting: "limit", key: "day", name: null, history: "retained", values: { before: 100, after: 150 }, isHead: true, by: { kind: "owner" } }]);
    expect(seen.two).toMatchObject([{ change: seen.ids[0], key: "class", name: "message", history: "retained", values: { before: 6, after: 10 }, isHead: false }]);
    expect([seen.more, seen.end]).toEqual(["string", null]);
  });

  test("limits and rules share one list in commit order per target, also after the clock went back, on one page and one by one", async () => {
    const seen = await run((stores) =>
      Effect.gen(function* () {
        const made = [yield* rulesTo(stores, account, [{ rule: ruleOf() }], localOwner)];
        yield* TestClock.setTime(start + 5 * hour);
        made.push(yield* limitTo(stores, messages, 7, localOwner));
        yield* TestClock.setTime(start + 3 * hour);
        made.push(yield* ruleTo(stores, account, "r1", ruleOf({ end: "17:00" }), localOwner));
        yield* TestClock.setTime(start + 2 * hour);
        made.push(yield* limitTo(stores, messages, 8, localOwner));
        const whole = yield* read(stores);
        const single: Array<string> = [];
        for (let cursor: string | null | undefined; cursor !== null; ) {
          const page = yield* read(stores, { limit: 1, ...(cursor === undefined ? {} : { cursor }) });
          single.push(...page.changes.map(({ change }) => change));
          cursor = page.cursor;
        }
        return { made, whole: whole.changes.map(({ change }) => change), single };
      }),
    );
    const [created, seven, ruled, eight] = seen.made;
    expect(seen.whole).toEqual([ruled, eight, seven, created].map(String));
    expect(seen.single).toEqual(seen.whole);
  });

  test("only the change whose revision is the current one of its target is the head: not after a later edit to the same value, a replacement or the removal of the rule", async () => {
    const seen = await run((stores) =>
      Effect.gen(function* () {
        yield* rulesTo(stores, account, [{ rule: ruleOf() }, { rule: ruleOf() }], localOwner);
        yield* ruleTo(stores, account, "r1", ruleOf({ end: "17:00" }), localOwner);
        yield* limitTo(stores, messages, 10, localOwner);
        yield* limitTo(stores, daily, 120, localOwner);
        const siblings = heads((yield* read(stores)).changes);
        yield* limitTo(stores, messages, 9, localOwner);
        yield* limitTo(stores, messages, 10, localOwner);
        const again = heads((yield* read(stores)).changes);
        yield* rulesTo(stores, account, [{ id: "r1", rule: ruleOf({ end: "18:00" }) }, { id: "r2", rule: ruleOf() }], localOwner);
        const replaced = heads((yield* read(stores)).changes).filter((line) => line.startsWith("r1"));
        yield* ruleTo(stores, account, "r2", ruleOf({ end: "12:00" }), localOwner);
        yield* rulesTo(stores, account, [], localOwner);
        const removed = heads((yield* read(stores)).changes).filter((line) => line.startsWith("r"));
        return { siblings: siblings.toSorted(), again: again.filter((line) => line.startsWith("message")), replaced, removed };
      }),
    );
    expect(seen).toEqual({
      siblings: ["day head", "message head", "r1 head", "schedule unsupported"],
      again: ["message head", "message earlier", "message earlier"],
      replaced: ["r1 earlier"],
      removed: ["r2 earlier", "r1 earlier"],
    });
  });

  test("a replacement and a schedule turned off are unsupported in the receipt and in the list, without values", async () => {
    const { changes, receipt } = await run((stores) =>
      Effect.gen(function* () {
        yield* rulesTo(stores, account, [{ rule: ruleOf() }], localOwner);
        const { revision } = yield* stores.schedule.show(account);
        const off = yield* stores.schedule.off({ account, expectedRevision: revision }, localOwner);
        return { changes: (yield* read(stores)).changes, receipt: off.status === "applied" ? off.receipt.history : off.status };
      }),
    );
    expect(receipt).toBe("unsupported");
    expect(changes.map((change) => ({ action: change.action, history: change.history, target: targetOf(change), values: "values" in change, head: "isHead" in change }))).toEqual([
      { action: "off", history: "unsupported", target: "schedule", values: false, head: false },
      { action: "replace", history: "unsupported", target: "schedule", values: false, head: false },
    ]);
  });

  test("while a page is read a change of each setting waits, so the page has both or neither", async () => {
    const gate = { armed: false, reached: Effect.runSync(Deferred.make<void>()), go: Effect.runSync(Deferred.make<void>()) };
    const pause = Effect.suspend(() => {
      if (!gate.armed) return Effect.void;
      gate.armed = false;
      return Effect.andThen(Deferred.succeed(gate.reached, undefined), Deferred.await(gate.go));
    });
    const seen = await run(
      (stores) =>
        Effect.gen(function* () {
          yield* rulesTo(stores, account, [{ rule: ruleOf() }], localOwner);
          const old = [yield* limitTo(stores, messages, 7, localOwner), yield* ruleTo(stores, account, "r1", ruleOf({ end: "17:00" }), localOwner)];
          gate.armed = true;
          const reading = yield* Effect.forkChild(read(stores));
          yield* Deferred.await(gate.reached);
          const changing = yield* Effect.forkChild(Effect.andThen(limitTo(stores, messages, 8, localOwner), ruleTo(stores, account, "r1", ruleOf({ end: "18:00" }), localOwner)));
          yield* Effect.race(Effect.asVoid(Fiber.await(changing)), yields(500));
          yield* Deferred.succeed(gate.go, undefined);
          const page = yield* Fiber.join(reading);
          yield* Fiber.join(changing);
          const retained = page.changes.filter(({ history }) => history === "retained");
          return { old, listed: retained.map(({ change }) => change), heads: heads(retained), after: (yield* read(stores)).changes.length };
        }),
      { before: { statement: "FROM schedule_change c", pause } },
    );
    expect(seen.listed.toSorted()).toEqual(seen.old.toSorted());
    expect({ heads: seen.heads.toSorted(), after: seen.after }).toEqual({ heads: ["message head", "r1 head"], after: 5 });
  });

  test("the owner reads who made each change, and an assistant reads itself, the owner and another assistant without its profile", async () => {
    const seen = await run((stores) =>
      Effect.gen(function* () {
        yield* limitTo(stores, messages, 7, localOwner);
        yield* limitTo(stores, messages, 8, assistant("writer"));
        yield* limitTo(stores, messages, 9, assistant("planner"));
        yield* limitTo(stores, messages, 10, assistant(localOwner.principal));
        const by = (reader: Actor) => Effect.map(read(stores, {}, reader), (page) => ({ by: page.changes.map((change) => change.by).toReversed(), text: JSON.stringify(page) }));
        return { owner: yield* by(localOwner), writer: yield* by(assistant("writer")) };
      }),
    );
    expect(seen.owner.by).toEqual([{ kind: "owner" }, { kind: "assistant", profile: "writer" }, { kind: "assistant", profile: "planner" }, { kind: "assistant", profile: "local-user" }]);
    expect(seen.writer.by).toEqual([{ kind: "owner" }, { kind: "assistant", profile: "writer" }, { kind: "otherAssistant" }, { kind: "otherAssistant" }]);
    expect(["planner", "local-user"].filter((profile) => seen.writer.text.includes(profile))).toEqual([]);
  });

  test("a registration is named to the owner and to itself, and is another assistant to every other reader", async () => {
    const registration = (letter: string) => ({ issuer: "https://studio.tail1234.ts.net", clientId: letter.repeat(22) });
    const registered = (letter: string): Actor => ({ principal: scopeOf(Result.getOrThrow(registrationOf(registration(letter)))), entry: "tailscale" });
    const seen = await run((stores) =>
      Effect.gen(function* () {
        yield* limitTo(stores, messages, 7, registered("A"));
        yield* limitTo(stores, messages, 8, assistant("claude"));
        yield* limitTo(stores, messages, 9, { principal: "claude", entry: "tailscale" });
        const by = (reader: Actor) => Effect.map(read(stores, {}, reader), (page) => ({ by: page.changes.map((change) => change.by).toReversed(), text: JSON.stringify(page.changes) }));
        return { owner: yield* by(localOwner), itself: yield* by(registered("A")), other: yield* by(registered("B")), profile: yield* by(assistant("claude")) };
      }),
    );
    const [named, claude, unnamed] = [{ kind: "registration" as const, ...registration("A") }, { kind: "assistant" as const, profile: "claude" }, { kind: "otherAssistant" as const }];
    expect({ owner: seen.owner.by, itself: seen.itself.by, other: seen.other.by, profile: seen.profile.by }).toEqual({
      owner: [named, claude, unnamed],
      itself: [named, unnamed, unnamed],
      other: [unnamed, unnamed, unnamed],
      profile: [unnamed, claude, unnamed],
    });
    expect([seen.other, seen.profile].filter(({ text }) => text.includes("tail1234") || text.includes("A".repeat(22)))).toEqual([]);
  });

  test("a cursor serves only its account, its reader and its settings file, and a damaged one is invalid", async () => {
    await scratch((directory) =>
      runAt(
        Effect.gen(function* () {
          const written = (name: string) =>
            withActivity(
              path.join(directory, name),
              (stores) =>
                Effect.gen(function* () {
                  for (const limit of [7, 8, 9]) yield* limitTo(stores, messages, limit, assistant("writer"));
                  for (const limit of [7, 8]) yield* limitTo(stores, { ...messages, account: other }, limit, assistant("writer"));
                  return (yield* read(stores, { limit: 1 }, assistant("writer"))).cursor ?? "";
                }),
              { generation: "fresh" },
            );
          const own = yield* written("one.sqlite");
          const foreign = yield* written("two.sqlite");
          const outcomes = yield* withActivity(path.join(directory, "one.sqlite"), (stores) => {
            const answer = (request: Partial<ActivityRequest>, reader: Actor) =>
              Effect.match(read(stores, request, reader), { onSuccess: ({ changes }) => `${changes.length}`, onFailure: (error) => (error._tag === "InputInvalid" ? `InputInvalid ${error.paths?.join()}` : error._tag) });
            const forged = Buffer.from(own, "base64url").toString().replace(/"next":\{"limits":"[^"]*"/u, '"next":{"limits":"unknown"');
            return Effect.all({
              own: answer({ cursor: own }, assistant("writer")),
              account: answer({ cursor: own, account: other }, assistant("writer")),
              reader: answer({ cursor: own }, assistant("planner")),
              owner: answer({ cursor: own }, localOwner),
              file: answer({ cursor: foreign }, assistant("writer")),
              damaged: answer({ cursor: own.slice(0, -4) }, assistant("writer")),
              empty: answer({ cursor: "" }, assistant("writer")),
              forged: answer({ cursor: Buffer.from(forged).toString("base64url") }, assistant("writer")),
            });
          });
          const invalid = "InputInvalid /cursor";
          expect(outcomes).toEqual({ own: "2", account: invalid, reader: invalid, owner: invalid, file: "CursorExpired", damaged: invalid, empty: invalid, forged: invalid });
        }),
      ),
    );
  });
});

describe("the history an installation keeps", () => {
  test("limits and rules of two accounts share the default 512 pairs: the last one is retained, the next commits at capacity, and the earlier values stay", async () => {
    const seen = await run((stores) =>
      Effect.gen(function* () {
        const { sql } = stores;
        yield* rulesTo(stores, account, [{ rule: ruleOf() }], localOwner);
        const first = yield* limitTo(stores, { ...messages, account: other }, 7, localOwner);
        yield* sql`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 510)
          INSERT INTO limit_change SELECT 'filled-' || i, 'account-c', 'route', 'r' || i, 'set', 0, 1, 'local-user', 'local', 0, 'retained', NULL FROM n`;
        yield* sql`INSERT INTO limit_pair SELECT id, account, key, name, 30, 31 FROM limit_change WHERE account = 'account-c'`;
        yield* ruleTo(stores, account, "r1", ruleOf({ end: "17:00" }), localOwner);
        yield* limitTo(stores, messages, 7, localOwner);
        yield* ruleTo(stores, account, "r1", ruleOf({ end: "18:00" }), localOwner);
        return {
          histories: (yield* read(stores)).changes.map((change) => `${targetOf(change)} ${change.history}`).toSorted(),
          stored: [(yield* stores.limits.show(messages)).limit, (yield* stores.schedule.show(account)).rules[0]?.rule.end],
          first: yield* stores.limits.pairOf(first),
        };
      }),
    );
    expect(seen).toEqual({ histories: ["message capacity", "r1 capacity", "r1 retained", "schedule unsupported"], stored: [7, "18:00"], first: { prior: 6, next: 7 } });
  });

  test("a target at 32 pairs commits at capacity while another target still retains one", async () => {
    const seen = await run((stores) =>
      Effect.gen(function* () {
        for (let limit = 7; limit < 40; limit += 1) yield* limitTo(stores, messages, limit, localOwner);
        yield* limitTo(stores, daily, 150, localOwner);
        return (yield* read(stores)).changes.map((change) => `${targetOf(change)} ${change.history}`);
      }),
    );
    expect(seen.filter((line) => line === "message retained").length).toBe(32);
    expect(seen.filter((line) => line !== "message retained")).toEqual(["day retained", "message capacity"]);
  });

  test("a pair that ends exactly at the byte bound is retained, and one byte more is not", async () => {
    const rule = JSON.stringify(ruleOf());
    const longer = JSON.stringify(ruleOf({ classes: ["message"] }));
    const pairBytes = rule.length + longer.length;
    const historyAt = (bytes: number) =>
      run(
        (stores) =>
          Effect.gen(function* () {
            yield* rulesTo(stores, account, [{ rule: ruleOf() }], localOwner);
            yield* limitTo(stores, messages, 10, localOwner);
            yield* ruleTo(stores, account, "r1", ruleOf({ classes: ["message"] }), localOwner);
            return (yield* read(stores)).changes.map((change) => `${targetOf(change)} ${change.history}`).toSorted();
          }),
        { installation: { pairs: 512, bytes } },
      );
    const limitBytes = "6".length + "10".length;
    expect(await historyAt(limitBytes + pairBytes)).toEqual(["message retained", "r1 retained", "schedule unsupported"]);
    expect(await historyAt(limitBytes + pairBytes - 1)).toEqual(["message retained", "r1 capacity", "schedule unsupported"]);
  });

  test("the values of an installation end exactly at the default 1,048,576 bytes, and the next change commits at capacity", async () => {
    const plain = JSON.stringify(ruleOf()).length;
    const classesOf = (room: number): [string, ...Array<string>] => {
      const whole = Array.from({ length: Math.floor(room / 67) - 1 }, (_, index) => `c${String(index).padStart(63, "0")}`);
      const rest = room - whole.length * 67 - 3;
      const half = Math.floor(rest / 2);
      return ["a".repeat(half), "b".repeat(rest - half - 3), ...whole];
    };
    const fields = ',"classes":[]'.length - 1;
    const classes = classesOf(1_048_576 - "67".length - 2 * plain - fields);
    expect(plain + JSON.stringify(ruleOf({ classes })).length + "67".length).toBe(1_048_576);
    const seen = await run((stores) =>
      Effect.gen(function* () {
        yield* rulesTo(stores, account, [{ rule: ruleOf() }], localOwner);
        yield* ruleTo(stores, account, "r1", ruleOf({ classes }), localOwner);
        yield* limitTo(stores, messages, 7, localOwner);
        yield* limitTo(stores, messages, 8, localOwner);
        return heads((yield* read(stores)).changes).toSorted();
      }),
    );
    expect(seen).toEqual(["message capacity", "message earlier", "r1 head", "schedule unsupported"]);
  });

  test("two accounts that change a limit at the same time share the last pair: one is retained and one commits at capacity", async () => {
    const seen = await run(
      (stores) =>
        Effect.gen(function* () {
          const targets = [messages, { ...messages, account: other }];
          yield* Effect.forEach(targets, (target) => limitTo(stores, target, 9, localOwner), { concurrency: 2 });
          const pages = yield* Effect.forEach(targets, (target) => read(stores, { account: target.account }));
          const limits = yield* Effect.forEach(targets, (target) => stores.limits.show(target));
          return { histories: pages.flatMap(({ changes }) => changes.map(({ history }) => String(history))).toSorted(), limits: limits.map(({ limit }) => limit) };
        }),
      { installation: { pairs: 1, bytes: 1_048_576 }, after: { statement: "COUNT(*) AS pairs", pause: yields(50) } },
    );
    expect(seen).toEqual({ histories: ["capacity", "retained"], limits: [9, 9] });
  });

  test("a file as it was between the pair and the commit has no setting, no change and no pair after the restart, and the last pair is free again", async () => {
    await scratch(async (directory) => {
      const file = path.join(directory, "settings.sqlite");
      const cut = path.join(directory, "cut", "settings.sqlite");
      await mkdir(path.dirname(cut));
      const pairs = { pairs: 1, bytes: 1_048_576 };
      const state = { armed: false, copied: 0 };
      const pause = Effect.sync(() => {
        if (!state.armed) return;
        state.armed = false;
        for (const suffix of ["", "-wal"]) if (existsSync(`${file}${suffix}`)) copyFileSync(`${file}${suffix}`, `${cut}${suffix}`);
        state.copied += 1;
      });
      const whole = await runAt(
        withActivity(
          file,
          (stores) =>
            Effect.gen(function* () {
              yield* stores.sql`PRAGMA wal_checkpoint(TRUNCATE)`;
              yield* stores.sql`PRAGMA cache_size = 1`;
              state.armed = true;
              yield* stores.sql.withTransaction(Effect.andThen(limitTo(stores, messages, 9, localOwner), stores.sql`SELECT 1 AS after_pair`));
              return (yield* read(stores)).changes.length;
            }),
          { generation: "fresh", installation: pairs, before: { statement: "after_pair", pause } },
        ),
      );
      const restarted = await runAt(
        withActivity(
          cut,
          (stores) =>
            Effect.gen(function* () {
              const found = { limit: (yield* stores.limits.show(messages)).limit, changes: (yield* read(stores)).changes.length };
              yield* limitTo(stores, daily, 150, localOwner);
              return { ...found, next: heads((yield* read(stores)).changes) };
            }),
          { installation: pairs },
        ),
      );
      expect({ copied: state.copied, whole, restarted }).toEqual({ copied: 1, whole: 1, restarted: { limit: 6, changes: 0, next: ["day head"] } });
    });
  });
});

describe("the activity reader of the shared harness", () => {
  test("the final step passes for a named change and names the one that no step named", async () => {
    const outcomes = await run((stores) =>
      Effect.gen(function* () {
        const harness = yield* makeHarness([Effect.map(read(stores), ({ changes }) => changes.map((change) => ({ kind: "activity" as const, name: `${change.action} ${targetOf(change)}` })))]);
        const finish = Effect.match(harness.finish, { onSuccess: () => "passed", onFailure: (error) => (error._tag === "Unnamed" ? error.record : error._tag) });
        yield* harness.step({ kind: "activity", name: "set message" });
        yield* limitTo(stores, messages, 7, localOwner);
        const named = yield* finish;
        yield* limitTo(stores, daily, 120, localOwner);
        return { named, unnamed: yield* finish };
      }),
    );
    expect(outcomes).toEqual({ named: "passed", unnamed: "activity set day" });
  });
});

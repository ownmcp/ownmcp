import { describe, expect, test } from "bun:test";
import { existsSync, statSync } from "node:fs";
import path from "node:path";
import type { Connection } from "@ownmcp.dev/sqlcipher";
import { Effect, Exit, Fiber, Scope } from "effect";
import { SqlClient } from "effect/sql";
import { TestClock } from "effect/testing";
import { type Aging, captureLimits, captureMigrations, type Captures, type Rewriting } from "./capture.ts";
import { keyFor } from "./credential.ts";
import type { CaptureOwner } from "./fence.ts";
import { create } from "./store.ts";
import { account, body, causeOf, day, filesIn, heldCause, mainFile, mebibyte, onFullDisk, recorded, redacted, request, site, within } from "./test/capture-support.ts";
import { before } from "./test/migration-sets.ts";
import { carrier } from "./test/support.ts";

const note = "Anna keeps the spare key";

const holding = (text: string) => ({ state: "complete", text: redacted(JSON.stringify({ note: text })) }) as const;

const begins = (captures: Captures, owner: CaptureOwner, id: string, ...tasks: ReadonlyArray<string>) => captures.begin(owner, { id, profile: "desk", website: "shop.example", tasks });

const acts = (captures: Captures, owner: CaptureOwner, id: string, text = note) =>
  Effect.scoped(
    Effect.gen(function* () {
      const recording = yield* captures.openIn(owner, id, { purpose: "observation" });
      yield* recording.request(request({ received: holding(text) }));
      yield* recording.end;
      yield* captures.step(owner, id, { action: "click", target: redacted(text), step: redacted(`click "${text}"`), answer: redacted("delivered") });
      return recording.id;
    }),
  );

const fills = (captures: Captures, id: string, task: string, size: number) =>
  Effect.gen(function* () {
    yield* begins(captures, site, id, task);
    yield* Effect.scoped(Effect.flatMap(captures.openIn(site, id, { purpose: "observation" }), (recording) => Effect.andThen(recording.request(request({ received: body(size) })), recording.end)));
  });

const textIn = (captures: Captures, owner: CaptureOwner) =>
  Effect.gen(function* () {
    const entries = yield* Effect.forEach(yield* captures.list(owner), ({ id }) => captures.read(owner, id));
    return JSON.stringify([entries, yield* captures.recordings(owner)]);
  });

const shortened: Aging = () => ({ kind, detail, sent, received }) => Effect.succeed({ kind, detail: kind === "request" ? { ...Object(detail), address: "[value]" } : detail, ...(sent === undefined ? {} : { sent }), ...(received === undefined ? {} : { received: { state: "outline", text: redacted('{"note":"[value]"}') } }) });

const hides =
  (secret: string): Rewriting =>
  (entry) =>
    Effect.sync(() => JSON.parse(JSON.stringify(entry).replaceAll(secret, "[gone]")));

const ran = (connection: Connection | undefined, sql: string) => {
  if (connection === undefined) return;
  const statement = carrier.prepare(connection, sql);
  carrier.all(statement, []);
  carrier.finalize(statement);
};

const logged = (root: string) => filesIn(root).filter((file) => file.endsWith("-wal") && existsSync(file)).reduce((total, file) => total + statSync(file).size, 0);

const stateOf = (captures: Captures, owner: CaptureOwner, id: string) => Effect.map(captures.recordings(owner), (all) => all.find((one) => one.id === id));

describe("a recording of several steps", () => {
  test("lists its tasks, its last step and its end, and holds the captures of its actions alone", async () => {
    const seen = await within(({ captures }) =>
      Effect.gen(function* () {
        yield* begins(captures, site, "r1", "the orders", "basket", "the orders");
        const inside = yield* acts(captures, site, "r1");
        const beside = yield* recorded(captures, site, request());
        const open = yield* stateOf(captures, site, "r1");
        yield* captures.end(site, "r1", { state: "notDone", reason: redacted("The shop is closed."), unsent: true });
        return { open, ended: yield* stateOf(captures, site, "r1"), of: (yield* captures.list(site)).map(({ id, recording }) => [id === inside, id === beside, recording]) };
      }),
    );
    const last = { at: 0, action: "click" as const, target: note, step: `click "${note}"`, answer: "delivered" };
    const held = { id: "r1", profile: "desk", website: "shop.example", tasks: ["the orders", "basket"], opened: 0, last, captures: 1, entries: 1, bytes: seen.open?.bytes ?? 0 };
    expect(seen).toEqual({
      open: { ...held, state: "open" },
      ended: { ...held, state: "notDone", reason: "The shop is closed.", unsent: true, ended: 0 },
      of: [[true, false, "r1"], [false, true, null]],
    });
  });

  test("keeps each page that OwnMCP asked who is signed in, apart from the steps, until its text or the recording goes", async () => {
    const origin = redacted("https://shop.example");
    const seen = await within(({ captures }) =>
      Effect.gen(function* () {
        for (const id of ["r1", "r2"]) yield* begins(captures, site, id);
        yield* acts(captures, site, "r1");
        for (const at of [20, 10]) yield* captures.asked(site, "r1", { at, origin });
        yield* captures.asked(site, "r2", { at: 40 * day, origin });
        const askedOf = (id: string) => Effect.map(stateOf(captures, site, id), (one) => one?.asked);
        const first = yield* stateOf(captures, site, "r1");
        yield* TestClock.adjust("31 days");
        yield* captures.age(shortened);
        const aged = [yield* askedOf("r1"), yield* askedOf("r2")];
        yield* captures.end(site, "r2", { state: "done" });
        yield* captures.remove(site, "r2");
        yield* begins(captures, site, "r2");
        return { asked: first?.asked, last: first?.last?.step, aged, removed: yield* askedOf("r2"), };
      }),
    );
    expect(seen).toEqual({ asked: [{ at: 10, origin }, { at: 20, origin }], last: `click "${note}"`, aged: [undefined, [{ at: 40 * day, origin }]], removed: undefined });
  });

  test.each([["done", "done"], ["deleted", "unknown"], ["unknown", "unknown"]] as const)("takes no further action once it is %s", async (state, answer) => {
    const seen = await within(({ captures }) =>
      Effect.gen(function* () {
        yield* begins(captures, site, "r1");
        if (state !== "unknown") yield* captures.end(site, "r1", { state: "done" });
        if (state === "deleted") yield* captures.remove(site, "r1");
        const id = state === "unknown" ? "r2" : "r1";
        const asked = [captures.step(site, id, { action: "wait", step: redacted("wait"), answer: redacted("found") }), captures.asked(site, id, { at: 10, origin: redacted("https://shop.example") }), captures.end(site, id, { state: "done" }), acts(captures, site, id)];
        return yield* Effect.forEach(asked, (work) => Effect.match(work, { onSuccess: () => "went on", onFailure: (error) => ("state" in error ? error.state : error._tag) }));
      }),
    );
    expect(seen).toEqual([answer, answer, answer, answer]);
  });

  test("is interrupted when the program ended before it, with its captures, and goes on while the program runs", async () => {
    const seen = await within(({ captures, restarted }) =>
      Effect.gen(function* () {
        yield* begins(captures, site, "r1");
        yield* acts(captures, site, "r1");
        yield* acts(captures, site, "r1");
        const running = (yield* stateOf(captures, site, "r1"))?.state;
        const later = yield* restarted;
        const { state, cause, reason, captures: held } = (yield* stateOf(later, site, "r1")) ?? {};
        return { running, state, cause, reason, held, text: (yield* textIn(later, site)).includes(note) };
      }),
    );
    expect(seen).toEqual({ running: "open", state: "interrupted", cause: "stopped", reason: "OwnMCP stopped.", held: 2, text: true });
  });
});

test("a recording that OwnMCP ends says why, and its cause outlives its sentence", async () => {
  const seen = await within(({ captures }) =>
    Effect.gen(function* () {
      yield* begins(captures, site, "r1");
      yield* captures.end(site, "r1", { state: "interrupted", cause: "accountPaused", reason: redacted("The account was paused.") });
      const endOf = Effect.map(stateOf(captures, site, "r1"), (one) => [one?.cause, one?.reason]);
      return [yield* endOf, yield* Effect.andThen(TestClock.adjust(31 * day), Effect.andThen(captures.age(shortened), endOf))];
    }),
  );
  expect(seen).toEqual([["accountPaused", "The account was paused."], ["accountPaused", undefined]]);
});

describe("the deletion of one recording", () => {
  test("removes its text and its row, refuses a running one, and leaves the other recordings and the other owners", async () => {
    const seen = await within(({ captures, root }) =>
      Effect.gen(function* () {
        for (const [owner, id, text] of [[site, "r1", note], [site, "r2", "another text"], [account, "r1", "a third text"]] as const) {
          yield* begins(captures, owner, id, "orders");
          yield* acts(captures, owner, id, text);
        }
        yield* captures.end(site, "r1", { state: "done" });
        const removed = [yield* captures.remove(site, "r1"), yield* captures.remove(site, "r1"), yield* captures.remove(site, "r2")];
        const text = yield* textIn(captures, site);
        return { removed, row: yield* stateOf(captures, site, "r1"), beside: (yield* stateOf(captures, site, "r2"))?.captures, left: [note, "another text"].map((one) => text.includes(one)), other: (yield* textIn(captures, account)).includes("a third text"), logged: logged(root) };
      }),
    );
    expect(seen).toEqual({ removed: ["deleted", "unknown", "running"], row: undefined, beside: 1, left: [false, true], other: true, logged: 0 });
  });

  test("gives a recording room that a full store refused, also after a restart", async () => {
    const seen = await within(
      ({ captures, restarted }) =>
        Effect.gen(function* () {
          yield* fills(captures, "r1", "orders", mebibyte);
          yield* fills(captures, "r2", "orders", mebibyte);
          const begun = (store: Captures, id: string) => Effect.match(begins(store, site, id), { onSuccess: () => "begun", onFailure: ({ cause }) => cause });
          for (const id of ["r1", "r2"]) yield* captures.end(site, id, { state: "done" });
          return [yield* begun(captures, "r3"), yield* captures.remove(site, "r1"), yield* begun(captures, "r3"), yield* begun(yield* restarted, "r4")];
        }),
      { ceiling: captureLimits.capture + 2 * mebibyte },
    );
    expect(seen).toEqual(["storeFull", "deleted", "begun", "begun"]);
  });

  test("ends an action that is under way", async () => {
    const seen = await within(({ captures }) =>
      Effect.gen(function* () {
        for (const id of ["r1", "r2"]) yield* begins(captures, site, id);
        const scope = yield* Scope.make();
        const recording = yield* Scope.provide(captures.openIn(site, "r1", { purpose: "observation" }), scope);
        yield* recording.request(request({ received: holding(note) }));
        const stopped = yield* Effect.forkChild(recording.stopped);
        yield* captures.end(site, "r1", { state: "done" });
        yield* captures.remove(site, "r1");
        yield* Fiber.join(stopped);
        const later = yield* Effect.exit(recording.request(request({ received: holding(note) })));
        yield* Scope.close(scope, Exit.void);
        return { later: Exit.isSuccess(later), text: (yield* textIn(captures, site)).includes(note) };
      }),
    );
    expect(seen).toEqual({ later: false, text: false });
  });

  const ended = (captures: Captures, ...ids: ReadonlyArray<string>) =>
    Effect.forEach(ids, (id) => Effect.andThen(Effect.andThen(begins(captures, site, id, "orders"), acts(captures, site, id, `${id} ${note}`)), captures.end(site, id, { state: "done" })), { discard: true });

  test("takes the file and every key with the last one, and the next recording starts in a new file", async () => {
    const seen = await within(({ captures, fence, keys, root }) =>
      Effect.gen(function* () {
        yield* ended(captures, "r1", "r2");
        const removed = [yield* captures.remove(site, "r1"), filesIn(root).length > 0, yield* captures.remove(site, "r2")];
        const left = { files: filesIn(root), keys: keys.keys.size, rows: yield* fence.captures };
        yield* ended(captures, "r3");
        return { removed, ...left, next: (yield* captures.recordings(site)).map(({ id }) => id) };
      }),
    );
    expect(seen).toEqual({ removed: ["deleted", true, "deleted"], files: [], keys: 0, rows: [], next: ["r3"] });
  });

  test.each([
    ["a capture outside a recording", undefined],
    ["a draft", "INSERT INTO draft (id, task, text, at) VALUES ('d1', 'orders', '{}', 0)"],
    ["a place that stays readable", "INSERT INTO readable (place, at) VALUES ('/items/name', 0)"],
  ])("keeps the file while it holds %s", async (_, insert) => {
    const seen = await within(({ captures, disk, root }) =>
      Effect.gen(function* () {
        yield* begins(captures, site, "r1");
        yield* Effect.scoped(
          Effect.gen(function* () {
            yield* captures.openIn(site, "r1", { purpose: "observation" });
            const connection = disk.connections.findLast(({ file }) => file === mainFile(root))?.connection;
            if (insert !== undefined) ran(connection, insert);
          }),
        );
        if (insert === undefined) yield* recorded(captures, site, request());
        yield* captures.end(site, "r1", { state: "done" });
        const key = yield* captures.marksOf(site);
        const removed = yield* captures.remove(site, "r1");
        return { removed, files: filesIn(root).length > 0, recordings: yield* captures.recordings(site), isSameKey: (yield* captures.marksOf(site))?.label === key?.label };
      }),
    );
    expect(seen).toEqual({ removed: "deleted", files: true, recordings: [], isSameKey: insert === undefined });
  });

  test("changes nothing while a locked keychain keeps the file closed", async () => {
    const seen = await within(({ captures, keys }) =>
      Effect.gen(function* () {
        yield* ended(captures, "r1");
        keys.state.locked = true;
        const cause = yield* heldCause(captures.remove(site, "r1"));
        keys.state.locked = false;
        return { cause, whole: (yield* textIn(captures, site)).includes(note) };
      }),
    );
    expect(seen).toEqual({ cause: "locked", whole: true });
  });

  test("of the last one takes the file at once when the keychain locks meanwhile, and the key after the unlock or the next start", async () => {
    const endsBy = (isNextStart: boolean) =>
      within(({ captures, fence, keys, restarted, root }) =>
        Effect.gen(function* () {
          yield* begins(captures, site, "r1");
          yield* captures.openIn(site, "r1", { purpose: "observation" });
          yield* captures.end(site, "r1", { state: "done" });
          yield* captures.finish;
          keys.state.locked = true;
          const cause = yield* heldCause(captures.remove(site, "r1"));
          const asksAgain = yield* Effect.raceFirst(Effect.as(captures.unfinished, true), Effect.promise(() => new Promise<boolean>((resolve) => void setTimeout(resolve, 100, false))));
          const during = { files: filesIn(root), listed: yield* captures.recordings(site), keys: keys.keys.size };
          keys.state.locked = false;
          yield* isNextStart ? restarted : captures.finish;
          return { cause, asksAgain, ...during, rows: yield* fence.captures, left: keys.keys.size };
        }).pipe(Effect.scoped),
      );
    const expected = { cause: "locked", asksAgain: true, files: [], listed: [], keys: 1, rows: [], left: 0 };
    expect(await Promise.all([endsBy(false), endsBy(true)])).toEqual([expected, expected]);
  });

  test("leaves the recording whole on a full disk and after a stop in the middle, and takes the last one all the same", async () => {
    const seen = await onFullDisk(({ captures, disk, restarted, root }) =>
      Effect.gen(function* () {
        yield* ended(captures, "r1", "r2");
        disk.state.refuses = (sql) => /^DELETE FROM recording /u.test(sql);
        const cause = yield* heldCause(captures.remove(site, "r1"));
        yield* disk.hasRoom;
        const later = yield* restarted;
        const whole = [(yield* stateOf(later, site, "r1"))?.entries, (yield* stateOf(later, site, "r1"))?.tasks];
        const again = yield* later.remove(site, "r1");
        disk.state.refuses = (sql) => !sql.startsWith("CREATE") && filesIn(root).length > 0;
        const last = yield* later.remove(site, "r2");
        return { cause, whole, again, last, files: filesIn(root) };
      }),
    );
    expect(seen).toEqual({ cause: "diskFull", whole: [1, ["orders"]], again: "deleted", last: "deleted", files: [] });
  });

  test("hides the text at once while another reader holds the file, and the log is empty when that reader is gone", async () => {
    const seen = await within(({ captures, keys, root }) =>
      Effect.gen(function* () {
        yield* ended(captures, "r1", "r2");
        const reader = carrier.openExisting(mainFile(root), [...keys.keys.values()][0] ?? new Uint8Array());
        for (const sql of ["BEGIN", "SELECT number FROM recording"]) ran(reader, sql);
        const removed = yield* captures.remove(site, "r1");
        const text = yield* textIn(captures, site);
        carrier.close(reader);
        const next = yield* causeOf(captures, site);
        return { removed, text: ["r1", "r2"].map((id) => text.includes(`${id} ${note}`)), next, logged: logged(root) };
      }),
    );
    expect(seen).toEqual({ removed: "deleted", text: [false, true], next: "opened", logged: 0 });
  });
});

describe("a value that a later action teaches", () => {
  test("is hidden in every earlier capture of the recording and in its last step, and in no other recording", async () => {
    const seen = await within(({ captures, root }) =>
      Effect.gen(function* () {
        for (const id of ["r1", "r2"]) {
          yield* begins(captures, site, id);
          yield* acts(captures, site, id, id === "r1" ? note : `${note}s`);
          yield* acts(captures, site, id);
        }
        const before = (yield* stateOf(captures, site, "r1"))?.bytes ?? 0;
        yield* captures.mask(site, "r1", hides(note));
        const after = (yield* stateOf(captures, site, "r1"))?.bytes ?? 0;
        const texts = yield* Effect.forEach(yield* captures.list(site), ({ id, recording }) => Effect.map(captures.read(site, id), (entries) => [recording, JSON.stringify(entries).includes(note)]));
        const steps = (yield* captures.recordings(site)).map(({ last }) => [last?.target, last?.step]);
        return { texts, steps, shrinks: before - after, logged: logged(root) };
      }),
    );
    expect(seen).toEqual({
      texts: [["r1", false], ["r1", false], ["r2", true], ["r2", true]],
      steps: [["[gone]", 'click "[gone]"'], [note, `click "${note}"`]],
      shrinks: 2 * (note.length - "[gone]".length),
      logged: 0,
    });
  });

  const left = (captures: Captures, more: string) =>
    Effect.gen(function* () {
      const text = yield* textIn(captures, site);
      const aged = yield* captures.age(shortened);
      const later = yield* textIn(captures, site);
      return { text: [note, more].map((one) => text.includes(one)), aged, later: [note, "[value]"].map((one) => later.includes(one)), forms: (yield* captures.list(site)).map(({ recording, form }) => [recording, form]) };
    });

  test("leaves only the names of the recording when one capture cannot be masked, and none of the others masked alone", async () => {
    const seen = await within(({ captures, restarted }) =>
      Effect.gen(function* () {
        yield* begins(captures, site, "r1");
        yield* begins(captures, site, "r2");
        yield* acts(captures, site, "r1");
        yield* acts(captures, site, "r1", "the last one");
        yield* acts(captures, site, "r2", "another text");
        const ids = (yield* captures.list(site)).map(({ id }) => id);
        const masked = yield* Effect.flip(captures.mask(site, "r1", (entry) => (JSON.stringify(entry).includes("the last one") ? Effect.fail("unreadable") : hides(note)(entry))));
        const again = yield* restarted;
        const read = (yield* Effect.forEach(ids, (id) => again.read(site, id))).map((entries) => entries !== undefined);
        return { cause: masked.cause, read, ...(yield* left(again, "another text")) };
      }),
    );
    expect(seen).toEqual({ cause: "unreadable", read: [false, false, true], text: [false, true], aged: true, later: [false, true], forms: [["r1", "names"], ["r1", "names"], ["r2", "whole"]] });
  });

  test("keeps the recording from every reader while a full disk refuses both its masking and its loss, and leaves only names afterwards", async () => {
    const seen = await within(({ captures, disk }) =>
      Effect.gen(function* () {
        yield* begins(captures, site, "r1");
        yield* acts(captures, site, "r1");
        disk.state.refuses = (sql) => sql.startsWith("UPDATE");
        const asked = [captures.mask(site, "r1", hides(note)), textIn(captures, site), captures.recordings(site)];
        const refused = yield* Effect.forEach(asked, (work) => Effect.match(work, { onSuccess: () => "read", onFailure: ({ cause }) => cause }));
        yield* disk.hasRoom;
        return { refused, ...(yield* left(captures, "nothing")) };
      }),
    );
    expect(seen).toEqual({ refused: ["diskFull", "diskFull", "diskFull"], text: [false, false], aged: true, later: [false, true], forms: [["r1", "names"]] });
  });

  test("keeps only names of a recording whose store could not open for the masking", async () => {
    const seen = await within(({ captures, keys }) =>
      Effect.gen(function* () {
        for (const owner of [site, account]) {
          yield* begins(captures, owner, "r1");
          yield* acts(captures, owner, "r1");
        }
        keys.state.locked = true;
        const masked = yield* Effect.flip(captures.mask(site, "r1", hides(note)));
        keys.state.locked = false;
        return { cause: masked.cause, other: (yield* textIn(captures, account)).includes(note), ...(yield* left(captures, "nothing")) };
      }),
    );
    expect(seen).toEqual({ cause: "locked", other: true, text: [false, false], aged: true, later: [false, true], forms: [["r1", "names"]] });
  });

  test("is lost after a full disk that refused its masking, even when the action ends and the program restarts", async () => {
    const seen = await within(({ captures, disk, restarted }) =>
      Effect.gen(function* () {
        yield* begins(captures, site, "r1");
        yield* acts(captures, site, "r1");
        const scope = yield* Scope.make();
        const recording = yield* Scope.provide(captures.openIn(site, "r1", { purpose: "observation" }), scope);
        yield* recording.request(request());
        disk.state.refuses = (sql) => sql.startsWith("UPDATE");
        const masked = yield* Effect.exit(captures.mask(site, "r1", hides(note)));
        yield* disk.hasRoom;
        const ended = yield* Effect.exit(recording.end);
        const later = yield* restarted;
        const found = yield* left(later, "nothing");
        yield* Scope.close(scope, Exit.void);
        return { masked: masked._tag, ended: ended._tag, ...found };
      }),
    );
    expect(seen).toEqual({ masked: "Failure", ended: "Success", text: [false, false], aged: true, later: [false, true], forms: [["r1", "names"], ["r1", "names"]] });
  });

  test("leaves the action under way out of the names until it ends", async () => {
    const seen = await within(({ captures }) =>
      Effect.gen(function* () {
        yield* begins(captures, site, "r1");
        const scope = yield* Scope.make();
        const recording = yield* Scope.provide(captures.openIn(site, "r1", { purpose: "observation" }), scope);
        yield* recording.request(request());
        yield* Effect.flip(captures.mask(site, "r1", () => Effect.fail("unreadable")));
        const aged = [yield* captures.age(shortened)];
        yield* recording.request(request({ received: holding(note) }));
        const during = yield* textIn(captures, site);
        yield* recording.end;
        yield* Scope.close(scope, Exit.void);
        aged.push(yield* captures.age(shortened));
        const after = yield* textIn(captures, site);
        return { aged, text: [during, after].map((text) => text.includes(note)), names: after.includes("[value]") };
      }),
    );
    expect(seen).toEqual({ aged: [true, true], text: [false, false], names: true });
  });

  test.each([["has recorded", true, "navigate"], ["types in", true, "type"], ["has recorded nothing of", false, "navigate"]] as const)("leaves only the names of the recording when the program ends in an action it %s", async (_, isLost, kind) => {
    const seen = await within(({ captures, restarted }) =>
      Effect.gen(function* () {
        yield* begins(captures, site, "r1");
        yield* acts(captures, site, "r1");
        const scope = yield* Scope.make();
        const recording = yield* Scope.provide(captures.openIn(site, "r1", { purpose: "observation" }), scope);
        yield* recording.action(kind === "type" ? { kind, role: redacted("textbox"), number: 1 } : { kind, address: redacted("https://shop.example/") });
        if (isLost && kind === "navigate") yield* recording.request(request({ received: holding("teaches") }));
        const later = yield* restarted;
        const { state, last } = (yield* stateOf(later, site, "r1")) ?? {};
        const found = yield* left(later, "teaches");
        yield* Scope.close(scope, Exit.void);
        return { state, last, ...found };
      }),
    );
    const held = isLost ? { text: [false, false], later: [false, true], forms: [["r1", "names"], ["r1", "names"]] } : { text: [true, false], later: [true, false], forms: [["r1", "whole"], ["r1", "whole"]] };
    expect(seen).toEqual({ state: "interrupted", last: { at: 0, action: "click", ...(isLost ? {} : { target: note, step: `click "${note}"`, answer: "delivered" }) }, aged: true, ...held });
  });
});

describe("the text of a recording", () => {
  const aged = (captures: Captures) => captures.age(shortened);

  test("is in no file after 30 days, its names stay, and a younger recording keeps its text", async () => {
    const seen = await within(({ captures, root }) =>
      Effect.gen(function* () {
        yield* begins(captures, site, "old");
        const old = yield* acts(captures, site, "old");
        yield* captures.end(site, "old", { state: "notDone", reason: redacted(note) });
        yield* TestClock.adjust(day);
        yield* begins(captures, account, "young");
        yield* acts(captures, account, "young");
        yield* TestClock.adjust(29 * day - 1);
        const [early] = [yield* aged(captures), yield* TestClock.adjust(1)];
        const before = (yield* textIn(captures, site)).includes("[value]");
        const done = yield* aged(captures);
        const { last, reason, state } = (yield* stateOf(captures, site, "old")) ?? {};
        return { early, before, done, last, reason, state, entry: (yield* captures.read(site, old))?.map(({ detail, received }) => [Object(detail).address, Object(detail).status, received]), form: (yield* captures.list(site)).map(({ form }) => form), young: (yield* textIn(captures, account)).includes(note), logged: logged(root) };
      }),
    );
    expect(seen).toEqual({ early: true, before: false, done: true, last: { at: 0, action: "click" }, reason: undefined, state: "notDone", entry: [["[value]", 200, { state: "outline", text: '{"note":"[value]"}' }]], form: ["names"], young: true, logged: 0 });
  });

  test("leaves the log of a file that another recording still writes to", async () => {
    const seen = await within(({ captures, root }) =>
      Effect.scoped(
        Effect.gen(function* () {
          yield* begins(captures, site, "old");
          yield* acts(captures, site, "old");
          yield* TestClock.adjust(30 * day);
          yield* begins(captures, site, "young");
          yield* captures.openIn(site, "young", { purpose: "observation" });
          const before = logged(root) > 0;
          return { before, done: yield* aged(captures), after: logged(root) };
        }),
      ),
    );
    expect(seen).toEqual({ before: true, done: true, after: 0 });
  });

  test.each([
    ["cannot be read", (): never => {
      throw new SyntaxError("{");
    }],
    ["grows beyond the room of a capture", () => Effect.succeed({ kind: "request", detail: {}, received: { state: "outline", text: redacted("x".repeat(captureLimits.capture)) } } as const)],
  ])("goes as a whole when it %s, and every other recording still loses its text", async (_, fails) => {
    const seen = await within(({ captures }) =>
      Effect.gen(function* () {
        for (const [id, text] of [["r1", "the odd one"], ["r2", note]] as const) {
          yield* begins(captures, site, id);
          yield* acts(captures, site, id, text);
        }
        yield* TestClock.adjust(30 * day);
        const done = yield* captures.age((held) => (entry) => (JSON.stringify(entry).includes("the odd one") ? fails() : shortened(held)(entry)));
        const text = yield* textIn(captures, site);
        return { done, text: [note, "the odd one"].map((one) => text.includes(one)), held: (yield* captures.list(site)).map(({ recording, form }) => [recording, form]) };
      }),
    );
    expect(seen).toEqual({ done: true, text: [false, false], held: [["r2", "names"]] });
  });

  test("gets the same marks each time within one account until its last recording is gone, and others in another account", async () => {
    const seen = await within(({ captures }) =>
      Effect.gen(function* () {
        for (const owner of [site, account]) {
          yield* begins(captures, owner, "r1");
          yield* acts(captures, owner, "r1");
        }
        const keys = yield* Effect.forEach([site, site, account], (owner) => captures.marksOf(owner));
        yield* captures.end(site, "r1", { state: "done" });
        yield* captures.remove(site, "r1");
        yield* begins(captures, site, "r2");
        return [...keys, yield* captures.marksOf(site)].map((kept) => Buffer.from(kept?.key ?? []).toString("hex"));
      }),
    );
    const [first, again, other, fresh] = seen;
    expect([first?.length, again === first, new Set([first, other, fresh]).size]).toEqual([64, true, 3]);
  });

  test("makes room in a full store only as names, oldest first, and a store that stays full names the task with the most", async () => {
    const seen = await within(
      ({ captures }) =>
        Effect.gen(function* () {
          yield* fills(captures, "old", "orders", mebibyte / 2);
          yield* TestClock.adjust(31 * day);
          yield* captures.age(() => Effect.succeed);
          yield* fills(captures, "young", "basket", 0.9 * mebibyte);
          const room = yield* Effect.exit(fills(captures, "more", "search", 1.2 * mebibyte));
          const refused = yield* Effect.flip(begins(captures, site, "last"));
          return { room: Exit.isSuccess(room), refused: "task" in refused ? [refused.cause, refused.task] : [refused._tag], held: (yield* captures.recordings(site)).map(({ id, captures: count }) => [id, count]) };
        }),
      { ceiling: captureLimits.capture + 2 * mebibyte },
    );
    expect(seen).toEqual({ room: true, refused: ["storeFull", "search"], held: [["old", 0], ["young", 1], ["more", 1]] });
  });
});

test("a file of an earlier version opens with its captures, which belong to no recording, and takes a recording beside them", async () => {
  const seen = await within(({ captures, fence, root }) =>
    Effect.gen(function* () {
      const row = yield* fence.captureProposed(account, { id: "", generation: "g1" });
      const identity = `account/${row.id}`;
      const detail = JSON.stringify({ reference: 1, evidence: "unlinked", method: "GET", address: "https://shop.example/items", status: 200, headers: null });
      yield* create({
        path: path.join(root, "capture", identity, "g1", "captures.db"),
        identity,
        key: yield* keyFor({ purpose: "capture", account: identity, generation: "g1" }, "fresh"),
        migrations: before(captureMigrations, "0002_recordings"),
        prepared: (sql) =>
          Effect.gen(function* () {
            yield* sql`INSERT INTO capture (id, opened, ended, bytes) VALUES ('c1', 0, 0, 100)`;
            yield* sql`INSERT INTO entry (capture, at, kind, detail, sent_state, received_state, received) VALUES (1, 7, 'request', ${detail}, 'absent', 'complete', ${note})`;
            yield* sql`UPDATE held SET bytes = 100`;
          }),
      });
      yield* fence.captureOpened(row);
      yield* begins(captures, account, "r1");
      const inside = yield* acts(captures, account, "r1");
      const listed = (yield* captures.list(account)).map(({ id, recording, form }) => [id === inside ? "inside" : id, recording, form]);
      const received = (yield* captures.read(account, "c1"))?.map((entry) => entry.received);
      const aged = yield* Effect.andThen(TestClock.adjust(30 * day), captures.age(shortened));
      return { listed, received, aged, later: (yield* captures.read(account, "c1"))?.map((entry) => entry.received) };
    }),
  );
  expect(seen).toEqual({ listed: [["c1", null, "whole"], ["inside", "r1", "whole"]], received: [{ state: "complete", text: note }], aged: true, later: [{ state: "outline", text: '{"note":"[value]"}' }] });
});

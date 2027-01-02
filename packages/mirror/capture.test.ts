import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { RedactedJson, RedactedText } from "@ownmcp.dev/core/redact";
import type { Connection, Statement } from "@ownmcp.dev/sqlcipher";
import { DateTime, Effect, Exit, Fiber, Layer, Option, Scope } from "effect";
import { Reactivity } from "effect/reactivity";
import { TestClock } from "effect/testing";
import { captureLimits, type CaptureOptions, type Captures, makeCaptures, type RecordedAction, type RecordedRequest } from "./capture.ts";
import { Carrier } from "./carrier.ts";
import { type CredentialRef, credentialId, Credentials, found, missing, ready, removal, unavailable } from "./credential.ts";
import type { CaptureOwner, Fence } from "./fence.ts";
import { storeBytes } from "./store.ts";
import { openFence } from "./test/lifetime-support.ts";
import { carrier, fillingGrowth, fixedGrowth, fullVolume, onVolume, scratch } from "./test/support.ts";

const mebibyte = 1024 * 1024;
const day = 24 * 60 * 60 * 1000;

const redacted = (text: string) => text as RedactedText;
const json = (value: { readonly [key: string]: string | number }) => value as RedactedJson;

const host = "shop.example:8443";
const site: CaptureOwner = { _tag: "Site", site: host };
const account: CaptureOwner = { _tag: "Account", account: "ann4selector" };

const keychain = () => {
  const keys = new Map<string, Uint8Array>();
  const state = { locked: false };
  const unlocked = <A, B>(work: () => A, otherwise: B) => Effect.sync(() => (state.locked ? otherwise : work()));
  const locked = unavailable("ItemLocked");
  const service = Credentials.of({
    lookup: (ref: CredentialRef) =>
      unlocked(() => {
        const key = keys.get(credentialId(ref));
        return key === undefined ? missing : found(key);
      }, locked),
    create: (ref: CredentialRef, key: Uint8Array) =>
      unlocked(() => {
        keys.set(credentialId(ref), key);
        return found(key);
      }, locked),
    remove: (ref: CredentialRef) => unlocked(() => (keys.delete(credentialId(ref)) ? removal : missing), locked),
    keyring: Effect.sync(() => (state.locked ? locked : ready)),
  });
  return { keys, state, service };
};

const fillerOf = (root: string) => {
  const growth = fillingGrowth(Effect.runSync(fixedGrowth([root], 2 ** 40)), root);
  let held: Scope.Closeable | undefined;
  return {
    fill: () => {
      if (held !== undefined) return;
      held = Effect.runSync(Scope.make());
      Effect.runSync(Effect.provideService(growth.reserve({ operation: "test", purpose: "observation", peak: [] }), Scope.Scope, held));
    },
    empty: () => {
      if (held !== undefined) Effect.runSync(Scope.close(held, Exit.void));
      held = undefined;
    },
  };
};

const fullDisk = (filler?: ReturnType<typeof fillerOf>) => {
  const statements = new WeakMap<Statement, string>();
  const connections: Array<{ readonly file: string; readonly connection: Connection }> = [];
  const state: { refuses: (sql: string) => boolean } = { refuses: () => false };
  const checked = <A>(statement: Statement, work: () => A) => {
    const sql = statements.get(statement) ?? "";
    if (!/^(?:INSERT|UPDATE|DELETE|CREATE)/u.test(sql) || !state.refuses(sql)) return work();
    if (filler === undefined) throw Object.assign(new Error("database or disk is full"), { code: 13, osErrno: process.platform === "win32" ? 112 : 28 });
    filler.fill();
    return work();
  };
  const hasRoom = Effect.sync(() => {
    state.refuses = () => false;
    filler?.empty();
  });
  const service = Carrier.of({
    ...carrier,
    openExisting: (file, key) => {
      const connection = carrier.openExisting(file, key);
      connections.push({ file, connection });
      return connection;
    },
    prepare: (connection, sql) => {
      const statement = carrier.prepare(connection, sql);
      statements.set(statement, sql.trim());
      return statement;
    },
    run: (statement, params) => checked(statement, () => carrier.run(statement, params)),
    all: (statement, params) => checked(statement, () => carrier.all(statement, params)),
    values: (statement, params) => checked(statement, () => carrier.values(statement, params)),
  });
  return { state, connections, service, hasRoom };
};

interface Place {
  readonly root: string;
  readonly fence: Fence;
  readonly captures: Captures;
  readonly keys: ReturnType<typeof keychain>;
  readonly disk: ReturnType<typeof fullDisk>;
  readonly restarted: Effect.Effect<Captures, unknown, Provided>;
}

type Provided = Carrier | Credentials | Reactivity.Reactivity | Scope.Scope;

const madeAt =
  <A>(use: (place: Place) => Effect.Effect<A, unknown, Provided>, options: Partial<CaptureOptions> = {}, disk = fullDisk()) =>
  (root: string) => {
    const keys = keychain();
    return Effect.gen(function* () {
      const fence = yield* openFence(root, "fresh");
      const made = Effect.gen(function* () {
        return yield* makeCaptures({ directory: path.join(root, "capture"), fence, growth: yield* fixedGrowth([root], 1024 * mebibyte), ...options });
      });
      return yield* use({ root, fence, captures: yield* made, keys, disk, restarted: Effect.tap(made, ({ recover }) => recover) });
    }).pipe(
      Effect.scoped,
      Effect.provide(Layer.mergeAll(Layer.succeed(Carrier)(disk.service), Layer.succeed(Credentials)(keys.service), Reactivity.layer, TestClock.layer())),
      Effect.runPromise,
    );
  };

const within = <A>(use: (place: Place) => Effect.Effect<A, unknown, Provided>, options: Partial<CaptureOptions> = {}) => scratch(madeAt(use, options));

const onFullDisk = <A>(use: (place: Place) => Effect.Effect<A, unknown, Provided>) => (fullVolume === undefined ? within(use) : onVolume(fullVolume, (root) => madeAt(use, {}, fullDisk(fillerOf(root)))(root)));

const absent = { state: "absent" } as const;

const request = (overrides: Partial<RecordedRequest> = {}): RecordedRequest => ({
  reference: 1,
  at: 7,
  evidence: "unlinked",
  method: redacted("GET"),
  address: redacted("https://shop.example:8443/items"),
  status: 200,
  headers: json({ accept: "application/json" }),
  sent: absent,
  received: absent,
  ...overrides,
});

const body = (bytes: number) => ({ state: "complete", text: redacted("x".repeat(bytes)) }) as const;

const longest = { dispatch: "not-started", outcome: "OutcomeUnknown", cause: { _tag: "CoolingDown", until: DateTime.makeUnsafe(4_000_000_000_000), untilOrigin: "integration" } } as const;

const filesIn = (root: string) => {
  const directory = path.join(root, "capture");
  return existsSync(directory) ? readdirSync(directory, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile()).map((entry) => path.join(entry.parentPath, entry.name)) : [];
};

const mainFiles = (root: string) => filesIn(root).filter((file) => file.endsWith("captures.db"));

const mainFile = (root: string) => mainFiles(root)[0] ?? "";

const recorded = (captures: Captures, owner: CaptureOwner, ...requests: ReadonlyArray<RecordedRequest>) =>
  Effect.scoped(
    Effect.gen(function* () {
      const recording = yield* captures.open(owner);
      for (const one of requests) yield* recording.request(one);
      yield* recording.end;
      return recording.id;
    }),
  );

const causeOf = (captures: Captures, owner: CaptureOwner) => Effect.scoped(Effect.match(captures.open(owner), { onSuccess: () => "opened" as const, onFailure: ({ cause }) => cause }));

const idsOf = (captures: Captures, owner: CaptureOwner) => Effect.map(captures.list(owner), (rows) => rows.map(({ id }) => id));

const heldCause = <A, E>(work: Effect.Effect<A, E>) => Effect.match(work, { onSuccess: () => "erased", onFailure: (error) => (typeof error === "object" && error !== null && "cause" in error ? String(error.cause) : String(error)) });

describe("a capture larger than its 16 MiB, in a store with room for exactly one", () => {
  const shapes = [
    ["a few large bodies", 0, 4 * mebibyte, 5, 900],
    ["many small bodies", 0, 64 * 1024, 300, 900],
    ["bodies that leave half of each page empty", 0, 1_900, 9_000, 1_900],
    ["one body of nearly 15 MiB on a full log", 470, 13.9 * mebibyte, 2, 900],
  ] as const;
  for (const [name, before, bytes, bodies, header] of shapes)
    test(`ends and is readable with ${name}`, async () => {
      const seen = await within(
        (place) =>
          Effect.gen(function* () {
            const sizes = { peak: 0 };
            const recording = yield* place.captures.open(site);
            const file = mainFile(place.root);
            const sampled = Effect.sync(() => void (sizes.peak = Math.max(sizes.peak, storeBytes(file))));
            for (let index = 0; index < before; index++) yield* recording.request(request({ received: body(1_900) }));
            for (let index = 0; index < bodies; index++) yield* Effect.andThen(recording.request(request({ received: body(bytes) })), sampled);
            const headers = json({ cookie: "h".repeat(header) });
            for (let index = 0; index < (5 * mebibyte) / header; index++) yield* Effect.andThen(recording.request(request({ headers, received: body(10) })), sampled);
            yield* recording.outcome(longest);
            yield* recording.end;
            yield* sampled;
            const [summary] = yield* place.captures.list(site);
            const kept = (yield* place.captures.read(site, recording.id)) ?? [];
            const entries = kept.slice(0, -1);
            const states = entries.map(({ received }) => received?.state);
            const again = yield* Effect.flip(Effect.scoped(place.captures.open(account)));
            return { peak: sizes.peak, summary, entries: entries.length, present: states.filter((state) => state === "complete").length, cut: states.filter((state) => state === "cut").length, last: states.at(-1), ending: kept.at(-1), again: again.cause };
          }).pipe(Effect.scoped),
        { ceiling: captureLimits.capture },
      );
      expect(seen.summary?.ended).toBeNumber();
      expect(seen.summary?.uncounted).toBeGreaterThan(0);
      expect(seen.summary?.bytes).toBeLessThanOrEqual(captureLimits.capture);
      expect(seen.summary?.bytes).toBeGreaterThan(captureLimits.capture - 2048);
      expect(seen.present + seen.cut).toBe(seen.entries);
      expect(seen.last).toBe("cut");
      expect(seen.ending).toMatchObject({ kind: "outcome", detail: longest });
      expect(seen.peak).toBeLessThan(captureLimits.disk);
      expect(seen.again).toBe("storeFull");
    }, 300_000);
});

describe("the room of all captures together", () => {
  test("goes to exactly one of two captures that open at once, and a capture that ends gives back what it did not use", async () => {
    const seen = await within(
      ({ captures }) =>
        Effect.gen(function* () {
          const both = yield* Effect.scoped(
            Effect.gen(function* () {
              const answers = yield* Effect.all([Effect.result(captures.open(site)), Effect.result(captures.open(account))], { concurrency: "unbounded" });
              return answers.map((answer) => (answer._tag === "Success" ? "opened" : answer.failure.cause));
            }),
          );
          yield* recorded(captures, site, request({ received: body(1000) }));
          return { both, after: yield* causeOf(captures, account) };
        }),
      { ceiling: captureLimits.capture + 64 * 1024 },
    );
    expect(seen).toEqual({ both: ["opened", "storeFull"], after: "opened" });
  });

  test("is refused one byte above the ceiling, whichever owner holds the bytes, and nothing is removed", async () => {
    const seen = await within(
      ({ captures, root }) =>
        Effect.gen(function* () {
          const id = yield* recorded(captures, account, request({ received: body(mebibyte) }));
          const before = mainFiles(root);
          return { cause: yield* causeOf(captures, site), kept: yield* idsOf(captures, account), id, before, after: mainFiles(root) };
        }),
      { ceiling: captureLimits.capture + mebibyte },
    );
    expect(seen.cause).toBe("storeFull");
    expect(seen.kept).toEqual([seen.id]);
    expect(seen.after).toEqual(seen.before);
  });

  test("counts a file that does not open with its size on the disk, and with its records once it opens", async () => {
    const seen = await within(
      ({ captures, keys, restarted, root }) =>
        Effect.gen(function* () {
          yield* recorded(captures, account, request({ received: body(mebibyte) }));
          const lost = new Map([...keys.keys].filter(([name]) => name.startsWith("ownmcp/capture/")));
          for (const name of lost.keys()) keys.keys.delete(name);
          writeFileSync(`${mainFile(root)}-wal`, new Uint8Array(mebibyte));
          const later = yield* restarted;
          const without = yield* causeOf(later, site);
          for (const [name, key] of lost) keys.keys.set(name, key);
          writeFileSync(`${mainFile(root)}-wal`, "");
          return { without, own: yield* causeOf(later, account), other: yield* causeOf(later, site) };
        }),
      { ceiling: captureLimits.capture + 1.5 * mebibyte },
    );
    expect(seen).toEqual({ without: "storeFull", own: "opened", other: "opened" });
  });

  test("needs 40 MiB on the disk before a file is made", async () => {
    const seen = await scratch((root) =>
      Effect.runPromise(
        Effect.flatMap(fixedGrowth([root], captureLimits.disk - 1), (growth) => Effect.promise(() => within(({ captures, fence }) => Effect.gen(function* () { return { cause: yield* causeOf(captures, site), files: filesIn(root), rows: yield* fence.captures }; }), { growth, directory: path.join(root, "capture") }))),
      ),
    );
    expect(seen).toEqual({ cause: "diskFull", files: [], rows: [] });
  });
});

describe("a first recording that fails", () => {
  test("because the keychain is locked leaves the next one free after the unlock", async () => {
    const seen = await within(({ captures, keys }) =>
      Effect.gen(function* () {
        keys.state.locked = true;
        const locked = yield* causeOf(captures, site);
        keys.state.locked = false;
        return { locked, next: yield* causeOf(captures, site) };
      }),
    );
    expect(seen).toEqual({ locked: "locked", next: "opened" });
  });

  const writes = [
    ["the row of the file", /^INSERT INTO capture \(kind/u],
    ["the file", /^CREATE TABLE ownmcp_store/u],
    ["the state of the row", /^UPDATE capture SET state = 'open'/u],
    ["the capture itself", /^INSERT INTO capture \(id/u],
  ] as const;
  for (const [name, write] of writes)
    test(`because the disk is full from ${name} on leaves the next one free with room`, async () => {
      const seen = await onFullDisk(({ captures, disk, fence, keys, restarted, root }) =>
        Effect.gen(function* () {
          let full = false;
          disk.state.refuses = (sql) => (full ||= write.test(sql));
          const refused = yield* causeOf(captures, site);
          yield* disk.hasRoom;
          const next = yield* causeOf(captures, site);
          yield* captures.finish;
          yield* restarted;
          return { full, refused, next, files: mainFiles(root).length, keys: [...keys.keys.keys()].filter((key) => key.startsWith("ownmcp/capture/")).length, rows: (yield* fence.captures).map(({ state }) => state) };
        }),
      );
      expect(seen).toEqual({ full: true, refused: "diskFull", next: "opened", files: 1, keys: 1, rows: ["open"] });
    });

  for (const [name, write] of writes.slice(1, 3))
    test(`because the engine stops at ${name} leaves no file and no key after the next start`, async () => {
      const seen = await within(({ captures, disk, fence, keys, restarted, root }) =>
        Effect.gen(function* () {
          let stopped = false;
          disk.state.refuses = (sql) => (stopped ||= write.test(sql));
          yield* causeOf(captures, site);
          disk.state.refuses = () => false;
          const before = (yield* fence.captures).map(({ state }) => state);
          yield* restarted;
          return { before, rows: yield* fence.captures, files: filesIn(root), keys: [...keys.keys.keys()].filter((key) => key.startsWith("ownmcp/capture/")) };
        }),
      );
      expect(seen).toEqual({ before: ["new"], rows: [], files: [], keys: [] });
    });
});

describe("a deletion", () => {
  test("during a recording refuses its next write, brings no file back and leaves the owner free for a new generation", async () => {
    const seen = await within(({ captures, fence, keys, root }) =>
      Effect.gen(function* () {
        const recording = yield* captures.open(site);
        yield* recording.request(request());
        const [first] = yield* fence.captures;
        keys.state.locked = true;
        const cause = yield* heldCause(captures.erase(site));
        const write = yield* heldCause(recording.request(request()));
        const files = filesIn(root);
        keys.state.locked = false;
        const next = yield* recorded(captures, site, request());
        const rows = yield* fence.captures;
        const found = yield* idsOf(captures, site);
        yield* captures.finish;
        return { cause, write, files, sameOwner: new Set(rows.map(({ id }) => id)).size === 1, states: rows.map(({ state }) => state).toSorted(), next, found, left: yield* fence.captures, first };
      }).pipe(Effect.scoped),
    );
    expect(seen).toMatchObject({ cause: "locked", write: "closed", files: [], sameOwner: true, states: ["deleting", "open"] });
    expect(seen.found).toEqual([seen.next]);
    expect(seen.left).toHaveLength(1);
    expect(seen.left[0]?.generation).not.toBe(seen.first?.generation);
  });

  test("gives back the room of the recording that it ends", async () => {
    const seen = await within(
      ({ captures }) =>
        Effect.gen(function* () {
          yield* captures.open(site);
          yield* captures.erase(site);
          return yield* causeOf(captures, account);
        }).pipe(Effect.scoped),
      { ceiling: captureLimits.capture },
    );
    expect(seen).toBe("opened");
  });

  test("takes one owner alone", async () => {
    const seen = await within(({ captures }) =>
      Effect.gen(function* () {
        const kept = yield* recorded(captures, site, request());
        yield* recorded(captures, account, request());
        yield* captures.erase(account);
        return { gone: yield* captures.list(account), kept, left: yield* idsOf(captures, site) };
      }),
    );
    expect(seen).toEqual({ gone: [], kept: seen.kept, left: [seen.kept] });
  });

  test("needs no key, and waits with a locked keychain until the unlock", async () => {
    const seen = await within(({ captures, fence, keys, root }) =>
      Effect.gen(function* () {
        yield* recorded(captures, account, request());
        keys.keys.clear();
        const lost = yield* heldCause(captures.erase(account));
        yield* recorded(captures, site, request());
        keys.state.locked = true;
        const locked = yield* heldCause(captures.erase(site));
        const during = filesIn(root);
        yield* captures.finish;
        const waiting = (yield* fence.captures).map(({ state }) => state);
        keys.state.locked = false;
        yield* captures.finish;
        return { lost, locked, during, waiting, rows: yield* fence.captures, keys: keys.keys.size };
      }),
    );
    expect(seen).toEqual({ lost: "erased", locked: "locked", during: [], waiting: ["deleting"], rows: [], keys: 0 });
  });

  test("ends on a full disk, because it removes the file first", async () => {
    const seen = await onFullDisk(({ captures, disk, fence, root }) =>
      Effect.gen(function* () {
        yield* recorded(captures, site, request());
        disk.state.refuses = () => mainFiles(root).length > 0;
        return { cause: yield* heldCause(captures.erase(site)), files: filesIn(root), rows: yield* fence.captures };
      }),
    );
    expect(seen).toEqual({ cause: "erased", files: [], rows: [] });
  });

  test("that cannot be noted is no promise that it ends later", async () => {
    const seen = await within(({ captures, disk }) =>
      Effect.gen(function* () {
        yield* recorded(captures, site, request());
        disk.state.refuses = () => true;
        const error = yield* Effect.flip(captures.erase(site));
        disk.state.refuses = () => false;
        const lost = yield* causeOf(captures, site);
        yield* captures.erase(site);
        return { tag: error._tag, lost, next: yield* causeOf(captures, site) };
      }),
    );
    expect(seen).toEqual({ tag: "SqlError", lost: "unreadable", next: "opened" });
  });
});

test("a main file that is moved away and put back is readable again, and its owner takes no new recording in between", async () => {
  const seen = await within(({ captures, root }) =>
    Effect.gen(function* () {
      const id = yield* recorded(captures, site, request());
      const file = mainFile(root);
      renameSync(file, path.join(root, "moved.db"));
      const away = { cause: yield* causeOf(captures, site), owners: yield* captures.owners, other: yield* causeOf(captures, account), files: existsSync(file) };
      renameSync(path.join(root, "moved.db"), file);
      return { away, back: yield* idsOf(captures, site), id };
    }),
  );
  expect(seen.away).toEqual({ cause: "unreadable", owners: [{ owner: site, bytes: 0, opens: false }], other: "opened", files: false });
  expect(seen.back).toEqual([seen.id]);
});

test("a capture leaves list and read after 30 days, before and after a restart, and its bytes still count", async () => {
  const seen = await within(
    ({ captures, restarted }) =>
      Effect.gen(function* () {
        const id = yield* recorded(captures, site, request({ received: body(mebibyte) }));
        yield* TestClock.adjust(30 * day - 1);
        const before = yield* idsOf(captures, site);
        yield* TestClock.adjust(day);
        const after = { list: yield* idsOf(captures, site), read: yield* captures.read(site, id) };
        const later = yield* restarted;
        return { id, before, after, restarted: { list: yield* idsOf(later, site), read: yield* later.read(site, id) }, room: yield* causeOf(later, account) };
      }),
    { ceiling: captureLimits.capture + mebibyte },
  );
  const hidden = { list: [], read: undefined };
  expect(seen).toEqual({ id: seen.id, before: [seen.id], after: hidden, restarted: hidden, room: "storeFull" });
});

test("a capture gives back its requests, its actions and the state of each body", async () => {
  const seen = await within(({ captures }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const recording = yield* captures.open(account);
        yield* recording.action({ kind: "navigate", address: redacted("https://shop.example:8443/") });
        yield* recording.action({ kind: "type", role: redacted("searchbox"), number: 2 });
        yield* recording.action({ kind: "click", target: json({ role: "button" }) });
        yield* recording.request(request({ sent: body(3), received: { state: "unavailable" } }));
        const [open] = yield* captures.list(account);
        yield* recording.end;
        return { open: open?.ended, entries: yield* captures.read(account, recording.id), after: yield* heldCause(recording.request(request())) };
      }),
    ),
  );
  expect(seen.open).toBeNull();
  expect(seen.after).toBe("closed");
  expect(seen.entries?.map(({ at: _at, ...entry }) => entry)).toEqual([
    { kind: "navigate", detail: { address: "https://shop.example:8443/" } },
    { kind: "type", detail: { role: "searchbox", text: "[typed:2]" } },
    { kind: "click", detail: { role: "button" } },
    { kind: "request", detail: { reference: 1, evidence: "unlinked", method: "GET", address: "https://shop.example:8443/items", status: 200, headers: { accept: "application/json" } }, sent: { state: "complete", text: "xxx" }, received: { state: "unavailable" } },
  ]);
});

test("a capture gives back a cookie, a message, a redirect and a failure with the time each one had", async () => {
  const change = { by: "browser", change: "refused", request: 2, name: redacted("li_at"), value: redacted("[value:s:1]"), domain: redacted("shop.example"), path: redacted("/"), expires: 9_000, httpOnly: false, reasons: ["SecureOnly"] } as const;
  const gone = { by: "unheard", change: "deleted", name: redacted("li_at"), httpOnly: true, reasons: [] } as const;
  const seen = await within(({ captures }) =>
    Effect.gen(function* () {
      const recording = yield* captures.open(account);
      yield* recording.request(request({ at: 1_000, until: 1_250, kind: "Fetch", size: 12, sentSize: 7, streamed: true, reference: 2, cookies: [redacted("li_at")], redirectedFrom: 1, failed: { error: "net::ERR_FAILED", canceled: true } }));
      yield* recording.cookie({ at: 2_000, ...change });
      yield* recording.cookie({ at: 3_000, ...gone });
      yield* recording.message({ at: 4_000, socket: 2, sent: { state: "complete", text: redacted("hello") } });
      yield* recording.message({ at: 5_000, socket: 2, size: 3, received: { state: "unsupported" } });
      yield* recording.end;
      return (yield* captures.read(account, recording.id)) ?? [];
    }),
  );
  expect(seen).toMatchObject([
    { at: 1_000, kind: "request", detail: { until: 1_250, kind: "Fetch", size: 12, sentSize: 7, streamed: true, reference: 2, cookies: ["li_at"], redirectedFrom: 1, failed: { error: "net::ERR_FAILED", canceled: true } } },
    { at: 2_000, kind: "cookie", detail: change },
    { at: 3_000, kind: "cookie", detail: gone },
    { at: 4_000, kind: "message", detail: { socket: 2 }, sent: { state: "complete", text: "hello" } },
    { at: 5_000, kind: "message", detail: { socket: 2, size: 3 }, received: { state: "unsupported" } },
  ]);
  expect(seen.slice(-2).map((entry) => ["sent" in entry, "received" in entry])).toEqual([[true, false], [false, true]]);
});

test("a capture gives back what a recording observed, and each state of a body", async () => {
  const withheld = ["absent", "overLimit", "unsupported", "invalid", "unavailable", "incomplete"] as const;
  const seen = await within(({ captures }) =>
    Effect.gen(function* () {
      const recording = yield* captures.open(account);
      yield* recording.request(request({ reference: 7, evidence: "batch", positions: 2, sent: { state: "cut", text: redacted("half") }, address: null, headers: null }));
      yield* Effect.forEach(withheld, (state) => recording.request(request({ received: { state }, ...(state === "unsupported" ? { size: 7 } : {}) })));
      yield* recording.observed({ sockets: { sent: 3, received: 1 }, excluded: 2, closed: "lost", cookies: "unread" });
      yield* recording.end;
      return (yield* captures.read(account, recording.id)) ?? [];
    }),
  );
  expect(seen[0]).toMatchObject({ detail: { reference: 7, evidence: "batch", positions: 2, address: null, headers: null }, sent: { state: "cut", text: "half" } });
  expect(seen.slice(1, -1).map(({ received }) => received)).toEqual(withheld.map((state) => ({ state })));
  expect(seen.slice(1, -1).map(({ detail }) => Reflect.get(Object(detail), "size"))).toEqual(withheld.map((state) => (state === "unsupported" ? 7 : undefined)));
  expect(seen.at(-1)).toMatchObject({ kind: "observed", detail: { sockets: { sent: 3, received: 1 }, excluded: 2, closed: "lost", cookies: "unread" } });
});

test("a recording names its browser first and how its action ended last, and a detail of neither kind that it does not know is refused", async () => {
  const seen = await within(({ captures, disk, root }) =>
    Effect.gen(function* () {
      yield* captures.open(account);
      const recording = yield* captures.open(account, { purpose: "externalMutation", source: "ownChrome" });
      const [opened] = (yield* captures.read(account, recording.id)) ?? [];
      yield* recording.action({ kind: "click", target: json({ role: "button" }) });
      yield* recording.outcome(longest);
      yield* recording.end;
      const entries = (yield* captures.read(account, recording.id)) ?? [];
      const rewritten = (kind: string, detail: string) =>
        Effect.suspend(() => {
          const connection = disk.connections.findLast(({ file }) => file === mainFile(root))?.connection;
          if (connection === undefined) return Effect.die("no connection");
          const statement = carrier.prepare(connection, "UPDATE entry SET detail = ? WHERE kind = ?");
          carrier.run(statement, [detail, kind]);
          carrier.finalize(statement);
          return Effect.exit(captures.read(account, recording.id));
        });
      const unknown = [yield* rewritten("source", `{"browser":"another"}`)];
      yield* rewritten("source", `{"browser":"ownChrome"}`);
      unknown.push(yield* rewritten("outcome", `{"dispatch":"perhaps"}`));
      return { opened, entries, unknown: unknown.map(Exit.isFailure) };
    }).pipe(Effect.scoped),
  );
  expect(seen.opened).toMatchObject({ kind: "source", detail: { browser: "ownChrome" } });
  expect(seen.entries.map(({ kind, detail }) => ({ kind, detail }))).toEqual([
    { kind: "source", detail: { browser: "ownChrome" } },
    { kind: "click", detail: { role: "button" } },
    { kind: "outcome", detail: longest },
  ]);
  expect(seen.unknown).toEqual([true, true]);
});

test("a recording that ended in a way that is no longer known opens with its store, is refused by name and reads as lost", async () => {
  const observed = { sockets: { sent: 3, received: 1 }, excluded: 0, closed: "ended" } as const;
  const seen = await within(({ captures, disk, root, restarted }) =>
    Effect.gen(function* () {
      const old = yield* Effect.scoped(
        Effect.gen(function* () {
          yield* captures.open(account);
          const recording = yield* captures.open(account);
          yield* recording.observed(observed);
          yield* recording.end;
          const connection = disk.connections.findLast(({ file }) => file === mainFile(root))?.connection;
          if (connection === undefined) return yield* Effect.die("no connection");
          const statement = carrier.prepare(connection, "UPDATE entry SET detail = ? WHERE kind = 'observed'");
          carrier.run(statement, [JSON.stringify({ ...observed, closed: "left" })]);
          carrier.finalize(statement);
          return recording.id;
        }),
      );
      const later = yield* restarted;
      const next = yield* Effect.scoped(Effect.map(Effect.tap(later.open(account), ({ end }) => end), ({ id }) => id));
      return { read: yield* Effect.flip(later.read(account, old)), settled: yield* later.settled(account, old, { dispatch: "sent" }), next: yield* later.read(account, next), listed: (yield* later.list(account)).length };
    }),
  );
  expect(seen).toMatchObject({ read: { _tag: "CaptureRefused", cause: "unreadable" }, settled: { ended: true }, listed: 3 });
  expect(seen.settled).not.toHaveProperty("closed");
});

const unknown = { dispatch: "unknown", outcome: "OutcomeUnknown" } as const;

test("a recording without an outcome gets the one that its action has, once, also after 30 days, and says what it holds", async () => {
  const seen = await within(({ captures, restarted }) =>
    Effect.gen(function* () {
      const ended = yield* Effect.scoped(
        Effect.gen(function* () {
          const recording = yield* captures.open(account);
          yield* recording.request(request());
          yield* recording.request(request({ reference: 2 }));
          yield* recording.observed({ sockets: { sent: 3, received: 1 }, excluded: 0, closed: "ended" });
          const open = captures.isOpen(recording.id);
          yield* recording.end;
          return { id: recording.id, open: [open, captures.isOpen(recording.id)] };
        }),
      );
      const cut = yield* Effect.scoped(Effect.map(Effect.tap(captures.open(account), ({ request: asks }) => asks(request())), ({ id }) => id));
      const later = yield* restarted;
      const answers = [yield* later.settled(account, cut, unknown), yield* later.settled(account, cut, { dispatch: "sent" }), yield* later.settled(account, "never", unknown)];
      const kept = ((yield* later.read(account, cut)) ?? []).map(({ kind, detail }) => [kind, kind === "outcome" ? detail : undefined]);
      const sizes = (yield* later.list(account)).map(({ bytes }) => bytes);
      yield* TestClock.adjust(31 * day);
      return { open: ended.open, answers, kept, grew: (sizes[1] ?? 0) > (sizes[0] ?? 0) / 2, old: yield* later.settled(account, ended.id, unknown) };
    }),
  );
  expect(seen).toEqual({
    open: [true, false],
    answers: [{ ended: false }, { ended: false }, undefined],
    kept: [["request", undefined], ["outcome", unknown]],
    grew: true,
    old: { ended: true, closed: "ended", hops: 2, sockets: { sent: 3, received: 1 } },
  });
});

test("a recording that left entries out gives back no count of its requests", async () => {
  const seen = await within(({ captures }) =>
    Effect.gen(function* () {
      const id = yield* Effect.scoped(
        Effect.gen(function* () {
          const recording = yield* captures.open(account);
          yield* recording.request(request({ headers: json({ cookie: "h".repeat(captureLimits.capture) }) }));
          yield* recording.observed({ sockets: { sent: 0, received: 0 }, excluded: 0, closed: "ended" });
          yield* recording.end;
          return recording.id;
        }),
      );
      return yield* captures.settled(account, id, unknown);
    }),
  );
  expect(seen).toEqual({ ended: true, closed: "ended", sockets: { sent: 0, received: 0 } });
});

test("a recording that is full to its last entry still says how its action ended", async () => {
  const seen = await within(({ captures }) =>
    Effect.gen(function* () {
      const recording = yield* captures.open(account);
      yield* recording.request(request({ headers: json({ cookie: "h".repeat(captureLimits.capture - 4096) }) }));
      yield* Effect.repeat(recording.action({ kind: "click", target: json({ role: "button" }) }), { times: 63 });
      yield* recording.outcome(longest);
      yield* recording.end;
      const [summary] = yield* captures.list(account);
      return { uncounted: summary?.uncounted ?? 0, bytes: summary?.bytes ?? 0, last: ((yield* captures.read(account, recording.id)) ?? []).at(-1) };
    }).pipe(Effect.scoped),
  );
  expect(seen.last).toMatchObject({ kind: "outcome", detail: longest });
  expect(seen.uncounted).toBeGreaterThan(0);
  expect(seen.bytes).toBeLessThanOrEqual(captureLimits.capture);
});

test("a recording reserves its space for the purpose that its caller names", async () => {
  const asked: Array<string> = [];
  await scratch((root) =>
    Effect.runPromise(
      Effect.flatMap(fixedGrowth([root], 1024 * mebibyte), (growth) =>
        Effect.promise(() =>
          within(
            ({ captures }) => Effect.forEach(["externalMutation", "observation"] as const, (purpose) => Effect.scoped(captures.open(site, { purpose, source: "ownChrome" }))),
            { directory: path.join(root, "capture"), growth: { ...growth, reserve: (request) => Effect.andThen(Effect.sync(() => void asked.push(request.purpose)), growth.reserve(request)) } },
          ),
        ),
      ),
    ),
  );
  expect(asked).toEqual(["externalMutation", "observation"]);
});

test("a deletion tells the recording that it ends", async () => {
  const seen = await within(({ captures }) =>
    Effect.gen(function* () {
      const recording = yield* captures.open(account);
      const before = yield* Effect.timeoutOption(recording.stopped, 0).pipe(Effect.forkChild);
      yield* TestClock.adjust(1);
      const open = yield* Fiber.join(before);
      yield* captures.erase(account);
      yield* recording.stopped;
      return Option.isNone(open);
    }),
  );
  expect(seen).toBeTrue();
});

type Takes<Given, Wanted> = [Given] extends [Wanted] ? true : false;

test("the content of a capture is redacted text alone", () => {
  const raw: {
    readonly address: Takes<string, RecordedRequest["address"]>;
    readonly method: Takes<string, RecordedRequest["method"]>;
    readonly headers: Takes<{ readonly accept: string }, RecordedRequest["headers"]>;
    readonly body: Takes<{ readonly state: "complete"; readonly text: string }, RecordedRequest["received"]>;
    readonly typed: Takes<{ readonly kind: "type"; readonly role: RedactedText; readonly number: number; readonly text: RedactedText }, Required<Extract<RecordedAction, { readonly kind: "type" }>> & { readonly text: never }>;
    readonly target: Takes<{ readonly kind: "click"; readonly target: string }, RecordedAction>;
  } = { address: false, method: false, headers: false, body: false, typed: false, target: false };
  expect(Object.values(raw)).not.toContain(true);
});

test("no path and no key name shows the host of a site, and an owner keeps its folder", async () => {
  const seen = await within(({ captures, keys, root }) =>
    Effect.gen(function* () {
      yield* recorded(captures, site, request());
      yield* recorded(captures, site, request());
      const names = [...keys.keys.keys()].map((name) => name.split("/").map((part) => Buffer.from(part, "hex").toString("utf8") + part).join("/"));
      return { files: filesIn(root), names, owners: (yield* captures.owners).map(({ owner, opens }) => ({ owner, opens })) };
    }),
  );
  expect(seen.files).toHaveLength(1);
  expect(seen.names.some((name) => name.includes("site/"))).toBeTrue();
  expect(JSON.stringify([seen.files, seen.names])).not.toContain("shop");
  expect(seen.owners).toEqual([{ owner: site, opens: true }]);
});

test("without a recorder there is no folder, no key and no row", async () => {
  const seen = await within(({ captures, fence, keys, restarted, root }) =>
    Effect.gen(function* () {
      yield* restarted;
      const answers = [yield* captures.owners, yield* captures.list(site), yield* captures.erase(site)];
      return { answers, rows: yield* fence.captures, folder: existsSync(path.join(root, "capture")), keys: keys.keys.size };
    }),
  );
  expect(seen).toEqual({ answers: [[], [], 0], rows: [], folder: false, keys: 0 });
});

test("every connection to a capture file has the settings of the other stores", async () => {
  const seen = await within(({ captures, disk, root }) =>
    Effect.gen(function* () {
      const settings = ["journal_mode", "synchronous", "temp_store", "secure_delete", ...(process.platform === "darwin" ? ["fullfsync"] : [])];
      const connections = disk.connections;
      yield* Effect.scoped(captures.open(site));
      connections.length = 0;
      const read = yield* Effect.scoped(
        Effect.map(captures.open(site), () =>
          connections.filter(({ file }) => file.startsWith(path.join(root, "capture"))).map(({ connection }) =>
            settings.map((name) => {
              const statement = carrier.prepare(connection, `PRAGMA ${name}`);
              const [row] = carrier.values(statement);
              carrier.finalize(statement);
              return row?.[0];
            }),
          ),
        ),
      );
      return { read, expected: ["wal", 2, 2, 1, ...(process.platform === "darwin" ? [1] : [])] };
    }),
  );
  expect(seen.read.length).toBeGreaterThan(0);
  for (const values of seen.read) expect(values).toEqual(seen.expected);
});

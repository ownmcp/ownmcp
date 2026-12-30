import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { nodeHost } from "@ownmcp.dev/mirror/storage";
import { Context, Effect, Exit, Fiber, Latch, Layer, Option, Result, type Scope, Stream } from "effect";
import { TestClock } from "effect/testing";
import { accountFolder, attachment, block, blockOf, digestOf, type OpenedFiles, openFiles, photo, placed, running, serving, sha256Of, stopped, wanted } from "../../test/files.ts";
import { placeAt } from "../../test/mirror-start.ts";
import { registryOf } from "../../test/platform-engine.ts";
import { layerMirror, Mirror } from "../daemon.ts";
import { mirrorLayout } from "../mirror-layout.ts";
import type { FilesOptions, SourceState } from "./store.ts";
import type { FileRequest } from "./transfer.ts";

const child = path.join(import.meta.dir, "..", "..", "test", "files-child.ts");

const folders: Array<string> = [];

afterEach(() => {
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

const scratch = (base = tmpdir()) => {
  const folder = mkdtempSync(path.join(base, "ownmcp-files-"));
  folders.push(folder);
  return folder;
};

const using = <A, E>(root: string, use: (opened: OpenedFiles) => Effect.Effect<A, E, Scope.Scope>, options: Partial<FilesOptions> = {}) => running(root, Effect.flatMap(openFiles(root, options), use));

const outcomeOf = (result: Result.Result<unknown, unknown>) => {
  if (Result.isSuccess(result)) return "success";
  const error = result.failure;
  if (typeof error !== "object" || error === null || !("_tag" in error)) return String(error);
  return "reason" in error ? `${String(error._tag)} ${String(error.reason)}` : String(error._tag);
};

const until = (holds: Effect.Effect<boolean, unknown>) =>
  Effect.gen(function* () {
    for (const deadline = Date.now() + 20_000; Date.now() < deadline; ) {
      if (yield* holds) return true;
      yield* Effect.promise(() => Bun.sleep(5));
    }
    return false;
  });

const hourly = (holds: Effect.Effect<boolean, unknown>) =>
  Effect.gen(function* () {
    for (let hour = 0; hour < 40; hour++) {
      if (yield* holds) return true;
      yield* TestClock.adjust("1 hour");
      yield* Effect.promise(() => Bun.sleep(100));
    }
    return false;
  });

const inTime = <A, E, R>(work: Effect.Effect<A, E, R>) => Effect.map(Effect.raceFirst(Effect.map(work, Option.some), Effect.promise(() => Bun.sleep(15_000).then(() => Option.none<A>()))), Option.getOrElse(() => "too late" as const));

const second = (open: FileRequest["open"] = serving(photo).open) => wanted(open, { source: attachment("2"), name: "second.png" });

const cut = (blocks: number) => serving(photo, { before: (index) => (index < blocks ? Effect.void : stopped) }).open;

const killedAt = async (root: string, step: string) => {
  const killed = Bun.spawn([process.execPath, child, root, step, "1"], { stdout: "pipe", stderr: "pipe" });
  expect(await new Response(killed.stdout).text()).toBe("halted\n");
  await killed.exited;
};

const standings = ({ files }: OpenedFiles) => Effect.map(files.list, (rows) => Object.fromEntries(rows.map(({ reference, standing }) => [reference.name, standing])));

const states = ({ fence }: OpenedFiles) => Effect.map(fence.files, (rows) => rows.map(({ state }): string => state));

const hasModes = process.platform !== "win32" && process.getuid?.() !== 0;

const clocked = <A, E, R>(work: Effect.Effect<A, E, R>) => Effect.andThen(TestClock.setTime(Date.now()), work).pipe(Effect.provide(TestClock.layer()));

describe("the engine", () => {
  const ensured = (root: string) =>
    Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const mirror = Context.get(yield* Layer.build(layerMirror(placeAt(root)).pipe(Layer.provide(registryOf([])))), Mirror);
          const exit = yield* Effect.exit(mirror.ensure);
          return { state: Exit.isSuccess(exit) ? exit.value._tag : exit.cause.toString(), current: (yield* mirror.current)._tag };
        }),
      ),
    );

  test("starts without a folder for files and makes one for its owner alone", async () => {
    const root = scratch();
    expect(await ensured(root)).toEqual({ state: "Started", current: "Started" });
    expect(process.platform === "win32" ? 0o700 : statSync(mirrorLayout(root).media).mode & 0o777).toBe(0o700);
  });

  test("starts beside a link whose target is absent, the files are refused, and every record stays", async () => {
    const root = scratch();
    const { media } = mirrorLayout(root);
    await using(root, ({ files }) => Effect.andThen(files.finished(wanted(serving(photo).open)), Effect.exit(files.finished(second(cut(2))))));
    const away = `${media}-away`;
    renameSync(media, away);
    symlinkSync(path.join(root, "nowhere"), media, "junction");
    const started = await ensured(root);
    const during = await running(
      root,
      clocked(
        Effect.gen(function* () {
          const opened = yield* openFiles(root);
          const source = serving(photo);
          yield* TestClock.adjust("8 days");
          yield* opened.files.recover;
          return { refused: outcomeOf(yield* Effect.result(opened.files.start(wanted(source.open)))), asked: source.asked, erased: outcomeOf(yield* Effect.result(opened.files.erase("a"))), standings: yield* standings(opened), states: (yield* states(opened)).toSorted() };
        }),
      ),
    );
    unlinkSync(media);
    renameSync(away, media);
    const after = await using(root, standings);
    expect({ started, during, after }).toEqual({
      started: { state: "Started", current: "Started" },
      during: { refused: "FileRefused unavailable", asked: [], erased: "ClassHeld", standings: { "photo.png": "unavailable", "second.png": "unavailable" }, states: ["incomplete", "ready"] },
      after: { "photo.png": "verified", "second.png": "incomplete" },
    });
  });

  test("reports a lost record of files that are still there and makes no empty one", async () => {
    const root = scratch();
    await using(root, ({ files }) => files.finished(wanted(serving(photo).open)));
    const { fence } = mirrorLayout(root);
    rmSync(path.dirname(fence), { recursive: true });
    const lost = await ensured(root);
    expect({ refused: lost.state.includes("StoreMissing"), current: lost.current, fence: existsSync(fence), placed: placed(root).names }).toEqual({ refused: true, current: "Unavailable", fence: false, placed: ["photo.png"] });
  });

  test("starts beside a file in the place of the folder", async () => {
    const root = scratch();
    writeFileSync(mirrorLayout(root).media, "mine");
    expect(await ensured(root)).toEqual({ state: "Started", current: "Started" });
  });

  test("starts beside files of the user, since only a folder of the store is one of its own", async () => {
    const root = scratch();
    const { media } = mirrorLayout(root);
    mkdirSync(path.join(media, "pictures"), { recursive: true });
    writeFileSync(path.join(media, "notes.txt"), "mine");
    writeFileSync(path.join(media, "pictures", "cat.png"), "mine");
    expect(await ensured(root)).toEqual({ state: "Started", current: "Started" });
  });

  const closed = (folder: string) => {
    mkdirSync(folder, { recursive: true });
    chmodSync(folder, 0);
    return { [Symbol.dispose]: () => chmodSync(folder, 0o700) };
  };

  test.skipIf(!hasModes)("starts beside a folder that cannot be read", async () => {
    const root = scratch();
    using _ = closed(mirrorLayout(root).media);
    expect(await ensured(root)).toEqual({ state: "Started", current: "Started" });
  });

  test.skipIf(!hasModes)("starts on a disk with a folder that cannot be read, and still reports a lost record there", async () => {
    const root = scratch();
    const disk = scratch();
    symlinkSync(disk, mirrorLayout(root).media);
    using _ = closed(path.join(disk, "lost+found"));
    const first = await ensured(root);
    await using(root, ({ files }) => files.finished(wanted(serving(photo).open)));
    rmSync(path.dirname(mirrorLayout(root).fence), { recursive: true });
    const lost = await ensured(root);
    expect({ first, refused: lost.state.includes("StoreMissing"), current: lost.current }).toEqual({ first: { state: "Started", current: "Started" }, refused: true, current: "Unavailable" });
  });

  const elsewhere = process.env["OWNMCP_TEST_FULL_VOLUME"] ?? "/dev/shm";
  const isElsewhere = existsSync(elsewhere) && statSync(elsewhere).dev !== statSync(tmpdir()).dev;

  test.skipIf(!isElsewhere)("stores files in a folder on another volume", async () => {
    const root = scratch();
    const other = scratch(elsewhere);
    symlinkSync(other, mirrorLayout(root).media);
    const observed = await using(root, ({ files }) => Effect.result(files.finished(wanted(serving(photo).open))));
    expect({ observed: outcomeOf(observed), digest: sha256Of(path.join(other, "a", "photo.png")) }).toEqual({ observed: "success", digest: digestOf(photo) });
  });
});

describe("a type that is not stored", () => {
  test.each(["image/svg+xml", "text/html", "application/x-msdownload", "application/vnd.ms-word.document.macroenabled.12", "application/msword", "image/unheard-of"])("%s is refused and no byte is asked for", async (type) => {
    const root = scratch();
    const source = serving(photo);
    const observed = await using(root, ({ files }) => Effect.result(files.start(wanted(source.open, { type }))));
    expect({ observed: outcomeOf(observed), asked: source.asked, placed: placed(root) }).toEqual({ observed: "FileRefused type", asked: [], placed: { names: [], parts: 0 } });
  });
});

test("a second file of the same name gets a number, and neither it nor a file of the user is replaced", async () => {
  const root = scratch();
  mkdirSync(accountFolder(root), { recursive: true });
  writeFileSync(path.join(accountFolder(root), "photo.png"), "mine");
  const other = { ...photo, seed: 5 };
  const names = await using(root, ({ files }) =>
    Effect.forEach([wanted(serving(photo).open), wanted(serving(other).open, { source: attachment("2") })], (request) => Effect.map(files.finished(request), ({ name }) => name)),
  );
  const read = (name: string) => path.join(accountFolder(root), name);
  expect({ names, mine: readFileSync(read("photo.png"), "utf8"), first: sha256Of(read("photo (2).png")), second: sha256Of(read("photo (3).png")) }).toEqual({ names: ["photo (2).png", "photo (3).png"], mine: "mine", first: digestOf(photo), second: digestOf(other) });
});

describe("a link in the place of a folder", () => {
  const foreign = "foreign";

  const prepared = async () => {
    const root = scratch();
    const [part = ""] = await using(root, (opened) =>
      Effect.gen(function* () {
        yield* opened.files.finished(wanted(serving(photo).open));
        yield* Effect.exit(opened.files.finished(second(cut(2))));
        yield* opened.files.finished(wanted(serving(photo).open, { account: "c" }));
        yield* Effect.exit(opened.files.finished({ ...second(cut(2)), account: "c" }));
        return (yield* opened.fence.files).flatMap(({ id, account, state }) => (account === "a" && state === "incomplete" ? [id] : []));
      }),
    );
    return { root, part };
  };

  const filled = (folder: string, names: ReadonlyArray<string>) => {
    mkdirSync(folder, { recursive: true });
    for (const name of names) writeFileSync(path.join(folder, name), foreign);
  };

  const listing = (folder: string) => readdirSync(folder, { recursive: true }).map(String).toSorted();

  const observed = async (root: string, target: string) => {
    const before = listing(target);
    const source = serving(photo);
    const during = await running(
      root,
      clocked(
        Effect.gen(function* () {
          const opened = yield* openFiles(root);
          const refused = [yield* Effect.result(opened.files.start(second(source.open))), yield* Effect.result(opened.files.start(wanted(source.open, { source: attachment("3") }))), yield* Effect.result(opened.files.erase("a"))].map(outcomeOf);
          yield* opened.files.recover;
          return { refused, held: (yield* opened.files.list).filter(({ account }) => account === "a").map(({ standing }): string => standing) };
        }),
      ),
    );
    return { ...during, asked: source.asked, kept: listing(target).join() === before.join() };
  };

  const held = { refused: ["FileRefused held", "FileRefused held", "ClassHeld"], held: ["held", "held"], asked: [], kept: true };

  test("the parts of an account are a link to a foreign folder: every file there stays and the account is held", async () => {
    const { root, part } = await prepared();
    const outside = path.join(scratch(), "outside");
    filled(outside, [part, "0123456789abcdefghij", "notes.txt"]);
    const parts = path.join(accountFolder(root), ".parts");
    renameSync(parts, path.join(root, "aside"));
    symlinkSync(outside, parts, "junction");
    expect(await observed(root, outside)).toEqual(held);
    expect(readFileSync(path.join(outside, part), "utf8")).toBe(foreign);
  });

  test("the folder of an account is a link to a foreign folder: every file there stays and the account is held", async () => {
    const { root, part } = await prepared();
    const outside = path.join(scratch(), "outside");
    filled(path.join(outside, ".parts"), [part, "0123456789abcdefghij"]);
    filled(outside, ["photo.png"]);
    renameSync(accountFolder(root), path.join(root, "aside"));
    symlinkSync(outside, accountFolder(root), "junction");
    expect(await observed(root, outside)).toEqual(held);
    expect(readFileSync(path.join(outside, "photo.png"), "utf8")).toBe(foreign);
  });

  test("the folder of an account is a link to the folder of another account: its files stay and the account is held", async () => {
    const { root } = await prepared();
    renameSync(accountFolder(root), path.join(root, "aside"));
    symlinkSync(accountFolder(root, "c"), accountFolder(root), "junction");
    expect(await observed(root, accountFolder(root, "c"))).toEqual(held);
  });
});

test("cleaning removes a part without a record and leaves a folder, a link and a file of another name", async () => {
  const root = scratch();
  const parts = path.join(accountFolder(root), ".parts");
  const [stray, folder, link] = ["0", "1", "2"].map((digit) => digit.repeat(20));
  mkdirSync(path.join(parts, folder ?? ""), { recursive: true });
  writeFileSync(path.join(parts, folder ?? "", stray ?? ""), "inside");
  writeFileSync(path.join(parts, "notes.txt"), "mine");
  writeFileSync(path.join(parts, stray ?? ""), "stray");
  const target = path.join(root, "target");
  mkdirSync(target);
  symlinkSync(target, path.join(parts, link ?? ""), "junction");
  await using(root, ({ files }) => files.recover);
  expect({ left: readdirSync(parts).toSorted(), inside: readdirSync(path.join(parts, folder ?? "")) }).toEqual({ left: [folder, link, "notes.txt"].map(String), inside: [String(stray)] });
});

describe("a process killed before the end, and a file B under the recorded name", () => {
  const planted = async () => {
    const root = scratch();
    await killedAt(root, "publishing");
    const file = path.join(accountFolder(root), "photo.png");
    writeFileSync(file, "B");
    return { root, file };
  };

  test("B stays and the record goes once the message is protected", async () => {
    const { root, file } = await planted();
    const left = await using(root, (opened) => Effect.andThen(opened.files.recover, states(opened)), { stateOf: () => Effect.succeed("protected") });
    expect({ left, b: existsSync(file) && readFileSync(file, "utf8"), placed: placed(root) }).toEqual({ left: [], b: "B", placed: { names: ["photo.png"], parts: 0 } });
  });

  test("B stays when its account is deleted", async () => {
    const { root, file } = await planted();
    const left = await using(root, (opened) => Effect.andThen(opened.files.erase("a"), states(opened)));
    expect({ left, b: existsSync(file) && readFileSync(file, "utf8"), placed: placed(root) }).toEqual({ left: [], b: "B", placed: { names: ["photo.png"], parts: 0 } });
  });

  test("B stays and the file takes the next name while the message is not protected", async () => {
    const { root, file } = await planted();
    const left = await using(root, (opened) => Effect.andThen(opened.files.recover, standings(opened)));
    expect({ left, b: readFileSync(file, "utf8"), digest: sha256Of(path.join(accountFolder(root), "photo (2).png")), placed: placed(root) }).toEqual({ left: { "photo (2).png": "verified" }, b: "B", digest: digestOf(photo), placed: { names: ["photo (2).png", "photo.png"], parts: 0 } });
  });

  test("a published file goes with its part once the message is protected", async () => {
    const root = scratch();
    await killedAt(root, "linked");
    const left = await using(root, (opened) => Effect.andThen(opened.files.recover, states(opened)), { stateOf: () => Effect.succeed("protected") });
    expect({ left, placed: placed(root) }).toEqual({ left: [], placed: { names: [], parts: 0 } });
  });
});

describe("a process killed before the end, with no connection at the start", () => {
  const cases = [
    ["linked", 1],
    ["parted", 0],
  ] as const;

  const waiting = async (step: string, use: (opened: OpenedFiles, connect: () => void) => Effect.Effect<unknown, unknown, Scope.Scope>) => {
    const root = scratch();
    await killedAt(root, step);
    let state: SourceState = "unknown";
    const source = serving(photo);
    const observed = await running(
      root,
      clocked(
        Effect.gen(function* () {
          const opened = yield* openFiles(root, { stateOf: () => Effect.sync(() => state) });
          yield* opened.files.recover;
          const refused = outcomeOf(yield* Effect.result(opened.files.start(wanted(source.open))));
          const before = { refused, states: yield* states(opened), placed: placed(root) };
          yield* use(opened, () => void (state = "normal"));
          return { before, after: { states: yield* states(opened), placed: placed(root) } };
        }),
      ),
    );
    return { ...observed, asked: source.asked };
  };

  const unchanged = (parts: number) => ({ refused: "FileRefused stateUnknown", states: ["publishing"], placed: { names: ["photo.png"], parts } });

  const ended = { states: ["ready"], placed: { names: ["photo.png"], parts: 0 } };

  test.each(cases)("after %s nothing changes, and the next caller ends it once the state can be read", async (step, parts) => {
    const never = wanted(() => Effect.die(new Error("a byte was asked for")));
    const observed = await waiting(step, ({ files }, connect) => Effect.andThen(Effect.sync(connect), files.finished(never)));
    expect(observed).toEqual({ before: unchanged(parts), after: ended, asked: [] });
  });

  test.each(cases)("after %s nothing changes, and the hourly pass ends it once the state can be read", async (step, parts) => {
    const observed = await waiting(step, (opened, connect) =>
      Effect.andThen(
        Effect.sync(connect),
        Effect.andThen(
          TestClock.adjust("1 hour"),
          hourly(Effect.map(states(opened), ([state]) => state === "ready")),
        ),
      ),
    );
    expect(observed).toEqual({ before: unchanged(parts), after: ended, asked: [] });
  });

  test.each(cases)("after %s both names go when the state stays unknown for 7 days", async (step, parts) => {
    const observed = await waiting(step, (opened) =>
      Effect.andThen(
        TestClock.adjust("8 days"),
        hourly(Effect.map(states(opened), ({ length }) => length === 0)),
      ),
    );
    expect(observed).toEqual({ before: unchanged(parts), after: { states: [], placed: { names: [], parts: 0 } }, asked: [] });
  });
});

describe("a message that is protected", () => {
  test("before the start gives no record, no file and no request", async () => {
    const root = scratch();
    const source = serving(photo);
    const observed = await using(root, (opened) => Effect.gen(function* () {
      return { refused: outcomeOf(yield* Effect.result(opened.files.start(wanted(source.open)))), states: yield* states(opened) };
    }), { stateOf: () => Effect.succeed("protected") });
    expect({ ...observed, asked: source.asked, placed: placed(root) }).toEqual({ refused: "FileRefused protected", states: [], asked: [], placed: { names: [], parts: 0 } });
  });

  test("during the transfer leaves no bytes and no record", async () => {
    const root = scratch();
    let state: SourceState = "normal";
    const source = serving(photo, { before: (index) => Effect.sync(() => void (state = index === 3 ? "protected" : state)) });
    const observed = await using(root, (opened) => Effect.gen(function* () {
      return { refused: outcomeOf(yield* Effect.result(opened.files.finished(wanted(source.open)))), states: yield* states(opened) };
    }), { stateOf: () => Effect.sync(() => state) });
    expect({ ...observed, placed: placed(root) }).toEqual({ refused: "FileRefused protected", states: [], placed: { names: [], parts: 0 } });
  });
});

describe("one source", () => {
  test("has one transfer for two callers at once", async () => {
    const root = scratch();
    const observed = await using(root, ({ files }) =>
      Effect.gen(function* () {
        const gate = yield* Latch.make(false);
        const source = serving(photo, { before: (index) => (index < 2 ? Effect.void : gate.await) });
        const begun = yield* inTime(Effect.all([files.start(wanted(source.open)), files.start(wanted(source.open))], { concurrency: 2 }));
        yield* until(Effect.sync(() => source.sent.length === 2));
        const during = placed(root);
        yield* gate.open;
        const ended = yield* files.finished(wanted(source.open));
        const ids = begun === "too late" ? begun : new Set(begun.map(({ id }) => id));
        return { ids, id: ended.id, during, asked: source.asked };
      }),
    );
    expect(observed).toEqual({ ids: new Set([observed.id]), id: observed.id, during: { names: [], parts: 1 }, asked: [0] });
    expect({ placed: placed(root), digest: sha256Of(path.join(accountFolder(root), "photo.png")) }).toEqual({ placed: { names: ["photo.png"], parts: 0 }, digest: digestOf(photo) });
  });

  test("is not cleaned while a caller starts it again", async () => {
    const root = scratch();
    await using(root, ({ files }) => Effect.exit(files.finished(wanted(cut(2)))));
    const observed = await running(
      root,
      clocked(
        Effect.gen(function* () {
          const reached = yield* Latch.make(false);
          const gate = yield* Latch.make(false);
          const opened = yield* openFiles(root, {}, (fence) => ({ ...fence, fileGone: (id) => Effect.andThen(reached.open, Effect.andThen(gate.await, fence.fileGone(id))) }));
          yield* TestClock.adjust("8 days");
          const cleaning = yield* Effect.forkChild(opened.files.recover);
          yield* reached.await;
          const source = serving(photo);
          const caller = yield* Effect.forkChild(Effect.result(opened.files.finished(wanted(source.open))));
          yield* Effect.promise(() => Bun.sleep(300));
          yield* gate.open;
          yield* Fiber.join(cleaning);
          const result = yield* Fiber.join(caller);
          return { outcome: outcomeOf(result), states: yield* states(opened), asked: source.asked };
        }),
      ),
    );
    expect({ ...observed, placed: placed(root), digest: sha256Of(path.join(accountFolder(root), "photo.png")) }).toEqual({ outcome: "success", states: ["ready"], asked: [0], placed: { names: ["photo.png"], parts: 0 }, digest: digestOf(photo) });
  });

  test("lands once: a later caller gets the same file without a request", async () => {
    const root = scratch();
    const again = serving(photo);
    const ids = await using(root, ({ files }) => Effect.forEach([wanted(serving(photo).open), wanted(again.open)], (request) => Effect.map(files.finished(request), ({ id }) => id)));
    expect({ same: ids[0] === ids[1], asked: again.asked, names: placed(root).names }).toEqual({ same: true, asked: [], names: ["photo.png"] });
  });
});

test("an account deleted before its source answers gets no file afterwards", async () => {
  const root = scratch();
  const observed = await using(root, ({ files }) =>
    Effect.gen(function* () {
      const reached = yield* Latch.make(false);
      const gate = yield* Latch.make(false);
      const source = serving(photo);
      const request = wanted((resume) => Effect.andThen(Effect.andThen(reached.open, gate.await), source.open(resume)));
      const caller = yield* Effect.forkChild(files.finished(request));
      yield* reached.await;
      const removed = yield* inTime(files.erase("a"));
      yield* gate.open;
      const isRefused = Exit.isFailure(yield* Fiber.await(caller));
      return { removed, isRefused, asked: source.asked, files: yield* files.list };
    }),
  );
  expect({ ...observed, left: existsSync(accountFolder(root)) }).toEqual({ removed: 0, isRefused: true, asked: [], files: [], left: false });
});

test("an account deleted during its transfer leaves no file, no part and no record, and the other account keeps its file", async () => {
  const root = scratch();
  const observed = await using(root, (opened) =>
    Effect.gen(function* () {
      const { files } = opened;
      yield* files.finished(second());
      yield* files.finished(wanted(serving(photo).open, { account: "b" }));
      const gate = yield* Latch.make(false);
      const source = serving(photo, { before: (index) => (index < 2 ? Effect.void : gate.await) });
      yield* files.start(wanted(source.open));
      yield* until(Effect.sync(() => source.sent.length === 2));
      const removed = yield* inTime(files.erase("a"));
      const left = existsSync(accountFolder(root));
      yield* gate.open;
      yield* Effect.promise(() => Bun.sleep(100));
      return { removed, left, later: existsSync(accountFolder(root)), standings: (yield* files.list).map(({ account, standing }) => [account, standing]) };
    }),
  );
  expect(observed).toEqual({ removed: 2, left: false, later: false, standings: [["b", "verified"]] });
});

describe("reclaim", () => {
  test("leaves a running transfer and its prefix, takes the finished cache file and keeps a retained one", async () => {
    const root = scratch();
    const cache = { class: "cache" } as const;
    const observed = await using(root, (opened) =>
      Effect.gen(function* () {
        const { files } = opened;
        yield* files.finished(second());
        yield* Effect.exit(files.finished(wanted(cut(3), { ...cache, source: attachment("3"), name: "third.png" })));
        const gate = yield* Latch.make(false);
        const source = serving(photo, { before: (index) => (index < 2 ? Effect.void : gate.await) });
        const request = wanted(source.open, cache);
        const { id } = yield* files.start(request);
        yield* until(Effect.sync(() => source.sent.length === 2));
        const during = yield* inTime(files.reclaim);
        yield* gate.open;
        yield* files.finished(request);
        const digest = sha256Of(path.join(accountFolder(root), "photo.png"));
        const rest = serving(photo);
        const reclaimed = yield* files.reclaim;
        yield* files.finished(wanted(rest.open, { source: attachment("3"), name: "third.png" }));
        return { during, digest, reclaimed: reclaimed.map((taken) => taken === id), asked: rest.asked };
      }),
    );
    expect({ ...observed, names: placed(root).names }).toEqual({ during: [], digest: digestOf(photo), reclaimed: [true], asked: [3 * block], names: ["second.png", "third.png"] });
  });
});

describe("a finished file", () => {
  const kept = async (root: string, change: (folder: string) => void, options: Partial<FilesOptions> = {}, request = wanted(serving(photo).open, { class: "cache" })) => {
    const { id } = await using(root, ({ files }) => files.finished(request));
    change(accountFolder(root));
    return using(
      root,
      ({ files }) =>
        Effect.gen(function* () {
          const [listed] = yield* files.list;
          const read = yield* Effect.scoped(Effect.match(files.read(id), { onSuccess: ({ verified }) => verified, onFailure: () => "no bytes" }));
          const reclaimed = (yield* files.reclaim).length;
          const checked = yield* files.check(id);
          const [after] = yield* files.list;
          return { standing: listed?.standing, path: listed?.path, read, reclaimed, checked, after: after?.standing };
        }),
      options,
    );
  };

  test("that is renamed reads as unverified, reclaim leaves it, and a check verifies it", async () => {
    const renamed = path.join("trip", "beach.png");
    const observed = await kept(scratch(), (folder) => {
      mkdirSync(path.join(folder, "trip"));
      renameSync(path.join(folder, "photo.png"), path.join(folder, renamed));
    });
    expect(observed).toEqual({ standing: "unverified", path: renamed, read: false, reclaimed: 0, checked: "verified", after: "verified" });
  });

  test("that is replaced by an equal copy gives no bytes until a check", async () => {
    const observed = await kept(scratch(), (folder) => {
      const file = path.join(folder, "photo.png");
      const bytes = readFileSync(file);
      rmSync(file);
      writeFileSync(file, bytes);
      utimesSync(file, 1, 1);
    });
    expect(observed).toEqual({ standing: "unverified", path: "photo.png", read: "no bytes", reclaimed: 0, checked: "verified", after: "verified" });
  });

  test("that is deleted gives no bytes of a file that the user puts under its name", async () => {
    const observed = await kept(scratch(), (folder) => {
      rmSync(path.join(folder, "photo.png"));
      writeFileSync(path.join(folder, "photo.png"), new Uint8Array(photo.blocks * block));
    });
    expect(observed).toEqual({ standing: "unverified", path: "photo.png", read: "no bytes", reclaimed: 0, checked: "unverified", after: "unverified" });
  });

  test("that is deleted reads as missing, also when a new file gets its inode", async () => {
    let inode = 0n;
    const lstat: typeof nodeHost.lstat = (file) => {
      const stats = nodeHost.lstat(file);
      return path.basename(file) === "new.png" ? Object.create(stats, { ino: { value: inode }, isFile: { value: () => true }, isDirectory: { value: () => false }, mtimeNs: { value: stats.mtimeNs }, size: { value: stats.size }, dev: { value: stats.dev } }) : stats;
    };
    const observed = await kept(
      scratch(),
      (folder) => {
        const file = path.join(folder, "photo.png");
        inode = nodeHost.lstat(file).ino;
        rmSync(file);
        writeFileSync(path.join(folder, "new.png"), "another file");
      },
      { host: { lstat } },
    );
    expect(observed).toEqual({ standing: "missing", path: undefined, read: "no bytes", reclaimed: 0, checked: "missing", after: "missing" });
  });
});

test("a volume with another device number after a restart keeps every file verified, and a crash before the end still ends in one name", async () => {
  const root = scratch();
  await using(root, ({ files }) => files.finished(second()));
  await killedAt(root, "linked");
  const lstat: typeof nodeHost.lstat = (file) => {
    const stats = nodeHost.lstat(file);
    return Object.create(stats, Object.fromEntries([...(["ino", "mtimeNs", "size"] as const).map((name) => [name, { value: stats[name] }] as const), ["dev", { value: stats.dev + 4n }], ...(["isFile", "isDirectory"] as const).map((name) => [name, { value: () => stats[name]() }] as const)]));
  };
  const observed = await using(root, (opened) => Effect.andThen(opened.files.recover, standings(opened)), { host: { lstat } });
  expect({ observed, placed: placed(root) }).toEqual({ observed: { "photo.png": "verified", "second.png": "verified" }, placed: { names: ["photo.png", "second.png"], parts: 0 } });
});

test("a part goes 7 days after its last progress while the engine runs, and one that made progress or is still running stays", async () => {
  const root = scratch();
  const observed = await running(
    root,
    clocked(
      Effect.gen(function* () {
        const opened = yield* openFiles(root);
        const { files } = opened;
        const third = wanted(cut(1), { source: attachment("3"), name: "third.png" });
        yield* files.recover;
        yield* Effect.exit(files.finished(wanted(cut(2))));
        yield* Effect.exit(files.finished(second(cut(2))));
        yield* files.start({ ...third, open: serving(photo, { before: () => Effect.never }).open });
        yield* TestClock.adjust("4 days");
        yield* Effect.exit(files.finished(second(cut(3))));
        const before = yield* standings(opened);
        yield* TestClock.adjust("73 hours");
        const isCleaned = yield* hourly(Effect.map(files.list, ({ length }) => length === 2));
        return { before, isCleaned, after: yield* standings(opened), parts: placed(root).parts };
      }),
    ),
  );
  expect(observed).toEqual({ before: { "photo.png": "incomplete", "second.png": "incomplete", "third.png": "incomplete" }, isCleaned: true, after: { "second.png": "incomplete", "third.png": "incomplete" }, parts: 2 });
});

describe("an upload of a principal", () => {
  const bytes = (from: number, to: number) => Stream.fromIterable(Array.from({ length: to - from }, (_, index) => blockOf(photo, index + from)));

  const part = (upload: string, offset: number, name = "photo.png") => ({ account: "a", generation: "g1", principal: "p", upload, offset: offset * block, size: photo.blocks * block, type: "image/png", name });

  const noBridge: Partial<FilesOptions> = { stateOf: () => Effect.die(new Error("no bridge")) };

  test("arrives in ranges and is read in ranges, with no bridge there", async () => {
    const root = scratch();
    const observed = await using(
      root,
      ({ files }) =>
        Effect.gen(function* () {
          const first = yield* files.receive(part("u1", 0), bytes(0, 2));
          const ended = yield* files.receive(part("u1", 2), bytes(2, 5));
          return yield* Effect.scoped(
            Effect.gen(function* () {
              const { verified, size, content } = yield* files.read(ended.id, { start: block - 2, end: 2 * block + 3 });
              return { states: [first.state, ended.state], verified, size, read: Buffer.concat(yield* Stream.runCollect(content)).toString("hex") };
            }),
          );
        }),
      noBridge,
    );
    const whole = Buffer.concat([0, 1, 2, 3, 4].map((index) => blockOf(photo, index)));
    expect(observed).toEqual({ states: ["incomplete", "ready"], verified: true, size: whole.length, read: whole.subarray(block - 2, 2 * block + 3).toString("hex") });
  });

  test("is read in chunks of at most 64 KiB", async () => {
    const large = { blocks: 1, bytes: 200 * 1024, seed: 2 };
    const sizes = await using(scratch(), ({ files }) =>
      Effect.gen(function* () {
        const { id } = yield* files.finished(wanted(serving(large).open));
        return yield* Effect.scoped(Effect.flatMap(files.read(id), ({ content }) => Effect.map(Stream.runCollect(content), (chunks) => chunks.map(({ length }) => length))));
      }),
    );
    expect(sizes).toEqual([65536, 65536, 65536, 8192]);
  });

  test("ends when its caller leaves, and the next caller goes on at the confirmed offset", async () => {
    const root = scratch();
    const ended = await using(
      root,
      ({ files }) =>
        Effect.gen(function* () {
          const arrived = Latch.makeUnsafe();
          const hanging = Stream.concat(bytes(0, 2), Stream.drain(Stream.fromEffect(Effect.andThen(arrived.open, Effect.never))));
          const caller = yield* Effect.forkChild(files.receive(part("u1", 0), hanging));
          yield* arrived.await;
          yield* Fiber.interrupt(caller);
          return yield* inTime(Effect.map(files.receive(part("u1", 2), bytes(2, 5)), ({ state }) => state));
        }),
      noBridge,
    );
    expect({ ended, placed: placed(root) }).toEqual({ ended: "ready", placed: { names: ["photo.png"], parts: 0 } });
    expect(sha256Of(path.join(accountFolder(root), "photo.png"))).toBe(digestOf(photo));
  });

  test("stands beside another open one of the same principal, and an offset that does not fit is refused", async () => {
    const root = scratch();
    const observed = await using(
      root,
      ({ files }) =>
        Effect.gen(function* () {
          const first = yield* files.receive(part("u1", 0), bytes(0, 2));
          const beside = yield* files.receive(part("u2", 0, "second.png"), bytes(0, 1));
          const refused = yield* Effect.forEach([0, 1, 3], (offset) => Effect.flip(files.receive(part("u1", offset), bytes(offset, 5))));
          const ends = [yield* files.receive(part("u2", 1, "second.png"), bytes(1, 5)), yield* files.receive(part("u1", 2), bytes(2, 5))];
          return { apart: first.id !== beside.id, refused: refused.map((error) => ("committed" in error ? error.committed : error._tag)), ends: ends.map(({ state }) => state) };
        }),
      noBridge,
    );
    expect({ ...observed, names: placed(root).names }).toEqual({ apart: true, refused: [2 * block, 2 * block, 2 * block], ends: ["ready", "ready"], names: ["photo.png", "second.png"] });
  });
});

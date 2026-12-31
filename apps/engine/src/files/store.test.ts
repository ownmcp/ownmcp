import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { appendFileSync, chmodSync, cpSync, existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import fs from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { nodeHost } from "@ownmcp.dev/mirror/storage";
import { Context, Effect, Exit, Fiber, Latch, Layer, Option, Result, type Scope, Stream } from "effect";
import { TestClock } from "effect/testing";
import { accountFolder, attachment, block, blockOf, digestOf, type OpenedFiles, openFiles, partsFolder, photo, placed, running, type Serving, serving, sha256Of, stopped, wanted } from "../../test/files.ts";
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

const erased = ({ files }: Pick<OpenedFiles, "files">) => Effect.tap(files.erase("a"), () => files.tidy("a"));

const standings = ({ files }: OpenedFiles) => Effect.map(files.list, (rows) => Object.fromEntries(rows.map(({ reference, standing }) => [reference.name, standing])));

const states = ({ fence }: OpenedFiles) => Effect.map(fence.files, (rows) => rows.map(({ state }): string => state));

const numbered = (count: number, overrides: Partial<FileRequest> = {}) => Array.from({ length: count }, (_, index) => wanted(serving(photo).open, { source: attachment(String(index)), name: `${index}.png`, ...overrides }));

const onDevice = (lstat: typeof nodeHost.lstat, isMoved: (file: string) => boolean): typeof nodeHost.lstat => (file) => {
  const stats = lstat(file);
  if (!isMoved(file)) return stats;
  return Object.create(stats, Object.fromEntries([...(["ino", "mtimeNs", "size"] as const).map((name) => [name, { value: stats[name] }] as const), ["dev", { value: stats.dev + 4n }], ...(["isFile", "isDirectory"] as const).map((name) => [name, { value: () => stats[name]() }] as const)]));
};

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
      during: { refused: "FileRefused unavailable", asked: [], erased: "FilesHeld", standings: { "photo.png": "unavailable", "second.png": "unavailable" }, states: ["incomplete", "ready"] },
      after: { "photo.png": "verified", "second.png": "incomplete" },
    });
  });

  test("starts empty beside the files that an account left behind", async () => {
    const root = scratch();
    await using(root, ({ files }) => Effect.andThen(files.finished(wanted(serving(photo).open)), Effect.andThen(Effect.exit(files.finished(second(cut(2)))), files.abandon("a"))));
    await using(root, ({ files }) => files.recover);
    rmSync(path.dirname(mirrorLayout(root).fence), { recursive: true });
    expect({ started: await ensured(root), names: readdirSync(accountFolder(root)) }).toEqual({ started: { state: "Started", current: "Started" }, names: ["photo.png"] });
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

  const held = { refused: ["FileRefused held", "FileRefused held", "FilesHeld"], held: ["held", "held"], asked: [], kept: true };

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

describe("a folder replaced by a link while the store works in it", () => {
  const foreign = "foreign";

  const contents = (folder: string) => readdirSync(folder, { recursive: true }).map((name) => [String(name), statSync(path.join(folder, String(name))).isFile() ? readFileSync(path.join(folder, String(name)), "utf8") : "folder"]).toSorted();

  const swapping = (root: string, folder: string) => {
    const outside = path.join(scratch(), "outside");
    const inside = path.relative(folder, partsFolder(root));
    let before: ReturnType<typeof contents> | undefined;
    const swap = () => {
      if (before !== undefined) return;
      mkdirSync(path.join(outside, inside), { recursive: true });
      for (const name of [...(existsSync(partsFolder(root)) ? readdirSync(partsFolder(root)) : []), "0123456789abcdefghij"]) writeFileSync(path.join(outside, inside, name), foreign);
      if (folder !== partsFolder(root)) for (const name of placed(root).names) writeFileSync(path.join(outside, name), foreign);
      before = contents(outside);
      renameSync(folder, path.join(root, "aside"));
      symlinkSync(outside, folder, "junction");
    };
    const swapBack = () => {
      unlinkSync(folder);
      renameSync(path.join(root, "aside"), folder);
    };
    return { swap, swapBack, isUntouched: () => before !== undefined && Bun.deepEquals(contents(outside), before) };
  };

  const places = [
    ["the parts", partsFolder],
    ["the folder of the account", accountFolder],
  ] as const;

  const moments: ReadonlyArray<readonly [string, number, (swap: Effect.Effect<void>) => { readonly serves?: Serving; readonly options?: Partial<FilesOptions> }]> = [
    ["while the source of a new file answers", 0, (swap) => ({ serves: { asking: swap } })],
    ["while the source goes on with a prefix", 2, (swap) => ({ serves: { asking: swap } })],
    ["while the source answers with another version", 2, (swap) => ({ serves: { asking: swap, version: "v2" } })],
    ["between the link and the end", 0, (swap) => ({ options: { at: (step) => (step === "listed" ? swap : Effect.void) } })],
  ];

  const observed = async (folderOf: (root: string) => string, blocks: number, moment: (typeof moments)[number][2]) => {
    const root = scratch();
    if (blocks > 0) await using(root, ({ files }) => Effect.exit(files.finished(wanted(cut(blocks)))));
    const { swap, isUntouched } = swapping(root, folderOf(root));
    const { serves, options } = moment(Effect.sync(swap));
    const result = await using(root, ({ files }) => Effect.result(files.finished(wanted(serving(photo, serves).open))), options);
    return { outcome: outcomeOf(result), isUntouched: isUntouched() };
  };

  const refused = { outcome: "FileRefused held", isUntouched: true };

  describe.each(places)("%s", (_, folderOf) => {
    test.each(moments)("%s: nothing outside changes", async (_name, blocks, moment) => {
      expect(await observed(folderOf, blocks, moment)).toEqual(refused);
    });

    test.skipIf(process.platform === "win32")("while the bytes of a wrong digest arrive: nothing outside changes", async () => {
      expect(await observed(folderOf, 0, (swap) => ({ serves: { sha256: "0".repeat(64), before: (index) => (index === 2 ? swap : Effect.void) } }))).toEqual(refused);
    });

    test.each([
      ["a new part", 0],
      ["a prefix", 2],
    ])("between the look at the folder and the opening of %s: nothing outside changes", async (_name, blocks) => {
      const root = scratch();
      if (blocks > 0) await using(root, ({ files }) => Effect.exit(files.finished(wanted(cut(blocks)))));
      const { swap, isUntouched } = swapping(root, folderOf(root));
      const open = fs.open;
      const spy = spyOn(fs, "open").mockImplementation((...args: Parameters<typeof open>) => {
        swap();
        return open(...args);
      });
      try {
        const result = await using(root, ({ files }) => Effect.result(files.finished(wanted(serving(photo).open))));
        expect({ outcome: outcomeOf(result), isUntouched: isUntouched() }).toEqual(refused);
      } finally {
        spy.mockRestore();
      }
    });
  });

  test("only for the moment in which a prefix is opened for its next bytes: nothing outside changes", async () => {
    const root = scratch();
    await using(root, ({ files }) => Effect.exit(files.finished(wanted(cut(2)))));
    const { swap, swapBack, isUntouched } = swapping(root, partsFolder(root));
    const open = fs.open;
    let opened = 0;
    const spy = spyOn(fs, "open").mockImplementation(async (...args: Parameters<typeof open>) => {
      if (++opened !== 2) return open(...args);
      swap();
      const handle = await open(...args);
      swapBack();
      return handle;
    });
    try {
      const result = await using(root, ({ files }) => Effect.result(files.finished(wanted(serving(photo).open))));
      expect({ outcome: outcomeOf(result), isUntouched: isUntouched() }).toEqual(refused);
    } finally {
      spy.mockRestore();
    }
  });

  test.each([1, 2, 3])("during the deletion of the account, at look %i into its folder: nothing outside changes and the deletion stays open", async (look) => {
    const root = scratch();
    await using(root, ({ files }) => files.finished(wanted(serving(photo).open)));
    const { swap, isUntouched } = swapping(root, accountFolder(root));
    const folder = realpathSync(accountFolder(root));
    let looks: number | undefined;
    const outcome = await running(
      root,
      Effect.flatMap(
        openFiles(root, {
          host: {
            lstat: (file) => {
              const stats = nodeHost.lstat(file);
              if (looks !== undefined && path.dirname(file) === folder && ++looks === look) swap();
              return stats;
            },
          },
        }),
        ({ files }) => Effect.andThen(Effect.sync(() => void (looks = 0)), Effect.result(files.erase("a"))),
      ),
    );
    expect({ outcome: outcomeOf(outcome), isUntouched: isUntouched() }).toEqual({ outcome: "FilesHeld", isUntouched: true });
  });

  test("during the cleaning of parts without a record: nothing outside changes", async () => {
    const root = scratch();
    mkdirSync(partsFolder(root), { recursive: true });
    writeFileSync(path.join(partsFolder(root), "0123456789abcdefghij"), "stray");
    const { swap, isUntouched } = swapping(root, accountFolder(root));
    await running(
      root,
      Effect.flatMap(
        openFiles(root, {}, (fence) => ({ ...fence, files: Effect.tap(fence.files, () => Effect.sync(swap)) })),
        ({ files }) => files.recover,
      ),
    );
    expect(isUntouched()).toBe(true);
  });
});

test.skipIf(process.platform === "win32")("a part that is a link to a file outside is not followed", async () => {
  const root = scratch();
  await using(root, ({ files }) => Effect.exit(files.finished(wanted(cut(2)))));
  const outside = path.join(scratch(), "outside.png");
  const [part = ""] = readdirSync(partsFolder(root));
  renameSync(path.join(partsFolder(root), part), outside);
  appendFileSync(outside, "mine");
  const before = readFileSync(outside);
  symlinkSync(outside, path.join(partsFolder(root), part));
  await using(root, ({ files }) => Effect.exit(files.finished(wanted(serving(photo).open))));
  expect(readFileSync(outside).equals(before)).toBe(true);
});

test("cleaning removes a part without a record and leaves a folder, a link and a file of another name", async () => {
  const root = scratch();
  const parts = partsFolder(root);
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

  test("B goes with the folder when its account is deleted with its files", async () => {
    const { root, file } = await planted();
    const left = await using(root, (opened) => Effect.andThen(opened.files.erase("a"), states(opened)));
    expect({ left, isThere: existsSync(file), placed: placed(root) }).toEqual({ left: [], isThere: false, placed: { names: [], parts: 0 } });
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

describe("a process killed before the end, and a file B in the place of its part", () => {
  const planted = async (step: string) => {
    const root = scratch();
    await killedAt(root, step);
    const [name = ""] = readdirSync(partsFolder(root));
    const part = path.join(partsFolder(root), name);
    rmSync(part);
    writeFileSync(part, "B");
    return { root, isKept: () => existsSync(part) && readFileSync(part, "utf8") === "B" };
  };

  test("B stays and the record goes once the message is protected", async () => {
    const { root, isKept } = await planted("publishing");
    const left = await using(root, (opened) => Effect.andThen(opened.files.recover, states(opened)), { stateOf: () => Effect.succeed("protected") });
    expect({ left, isKept: isKept() }).toEqual({ left: [], isKept: true });
  });

  test("B stays after the link while the file under its name becomes ready", async () => {
    const { root, isKept } = await planted("linked");
    const left = await using(root, (opened) => Effect.andThen(opened.files.recover, standings(opened)));
    expect({ left, isKept: isKept() }).toEqual({ left: { "photo.png": "verified" }, isKept: true });
  });

  test("B stays before the link, and the next caller gets the whole file", async () => {
    const { root, isKept } = await planted("publishing");
    const source = serving(photo);
    const outcome = await using(root, ({ files }) => Effect.result(files.finished(wanted(source.open))));
    expect({ outcome: outcomeOf(outcome), asked: source.asked, isKept: isKept(), names: placed(root).names, digest: sha256Of(path.join(accountFolder(root), "photo.png")) }).toEqual({ outcome: "success", asked: [0], isKept: true, names: ["photo.png"], digest: digestOf(photo) });
  });
});

test("cleaning removes the part of a finished file and leaves the file", async () => {
  const root = scratch();
  const { id } = await using(root, ({ files }) => files.finished(wanted(serving(photo).open)));
  linkSync(path.join(accountFolder(root), "photo.png"), path.join(partsFolder(root), id));
  const left = await using(root, (opened) => Effect.andThen(opened.files.recover, standings(opened)));
  expect({ left, placed: placed(root) }).toEqual({ left: { "photo.png": "verified" }, placed: { names: ["photo.png"], parts: 0 } });
});

describe("a disk without hard links", () => {
  const failing = (code: string) => () => {
    throw Object.assign(new Error(`${code}: link`), { code });
  };

  test.each(["EIO", "EPERM", "ENOTSUP"])("answers %s with a refusal, the next call gets the same one and asks for no byte again, and the file is ready once it lies on a disk that has them", async (code) => {
    const root = scratch();
    const again = serving(photo);
    const refused = await using(root, ({ files }) => Effect.map(Effect.all([Effect.result(files.finished(wanted(serving(photo).open))), Effect.result(files.start(wanted(again.open))), Effect.result(files.finished(wanted(again.open)))]), (all) => all.map(outcomeOf)), { link: failing(code) });
    const moved = await using(root, ({ files }) => Effect.result(files.finished(wanted(again.open))));
    expect({ refused, moved: outcomeOf(moved), asked: again.asked, placed: placed(root) }).toEqual({ refused: ["FileRefused noLinks", "FileRefused noLinks", "FileRefused noLinks"], moved: "success", asked: [], placed: { names: ["photo.png"], parts: 0 } });
  });

  test("is not taken for a full one", async () => {
    const result = await using(scratch(), ({ files }) => Effect.result(files.finished(wanted(serving(photo).open))), { link: failing("ENOSPC") });
    expect(outcomeOf(result)).toBe("StorageFull");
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

test("a finished file goes once its message is protected and a caller asks again", async () => {
  const root = scratch();
  let state: SourceState = "normal";
  const observed = await using(
    root,
    (opened) =>
      Effect.gen(function* () {
        yield* opened.files.finished(wanted(serving(photo).open));
        state = "protected";
        return { refused: outcomeOf(yield* Effect.result(opened.files.start(wanted(serving(photo).open)))), states: yield* states(opened) };
      }),
    { stateOf: () => Effect.sync(() => state) },
  );
  expect({ ...observed, placed: placed(root) }).toEqual({ refused: "FileRefused protected", states: [], placed: { names: [], parts: 0 } });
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
      const removed = yield* inTime(erased({ files }));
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
      const removed = yield* inTime(erased({ files }));
      const left = existsSync(accountFolder(root));
      yield* gate.open;
      yield* Effect.promise(() => Bun.sleep(100));
      return { removed, left, later: existsSync(accountFolder(root)), standings: (yield* files.list).map(({ account, standing }) => [account, standing]) };
    }),
  );
  expect(observed).toEqual({ removed: 2, left: false, later: false, standings: [["b", "verified"]] });
});

test("an account given up in the moment a transfer starts, and the next transfer ends", async () => {
  const root = scratch();
  const observed = await using(root, ({ files }) =>
    Effect.gen(function* () {
      const caller = yield* Effect.forkChild(files.start(wanted(serving(photo).open)));
      yield* Effect.yieldNow;
      const left = yield* inTime(files.abandon("a"));
      yield* inTime(Fiber.await(caller));
      return { left, next: yield* inTime(Effect.map(files.finished(wanted(serving(photo).open)), ({ state }) => state)) };
    }),
  );
  expect(observed).toEqual({ left: { files: 0, bytes: 0, folder: accountFolder(root) }, next: "ready" });
});

test("a transfer that begins during the deletion of its account is refused", async () => {
  const root = scratch();
  const observed = await running(
    root,
    Effect.gen(function* () {
      const reached = yield* Latch.make(false);
      const gate = yield* Latch.make(false);
      const { files } = yield* openFiles(root, {}, (fence) => ({ ...fence, fileGone: (id) => Effect.andThen(reached.open, Effect.andThen(gate.await, fence.fileGone(id))) }));
      yield* files.finished(wanted(serving(photo).open));
      const deletion = yield* Effect.forkChild(erased({ files }));
      yield* reached.await;
      const source = serving(photo);
      const refused = outcomeOf(yield* Effect.result(files.start(second(source.open))));
      yield* gate.open;
      return { refused, asked: source.asked, removed: yield* Fiber.join(deletion), files: yield* files.list };
    }),
  );
  expect({ ...observed, left: existsSync(accountFolder(root)) }).toEqual({ refused: "FileRefused held", asked: [], removed: 1, files: [], left: false });
});

test("the deletion of an account waits for a check of its file", async () => {
  const root = scratch();
  const { id } = await using(root, ({ files }) => files.finished(wanted(serving(photo).open)));
  utimesSync(path.join(accountFolder(root), "photo.png"), 1, 1);
  const observed = await running(
    root,
    Effect.gen(function* () {
      const reached = yield* Latch.make(false);
      const gate = yield* Latch.make(false);
      const opened = yield* openFiles(root, {}, (fence) => ({ ...fence, fileSaved: (row) => Effect.andThen(reached.open, Effect.andThen(gate.await, fence.fileSaved(row))) }));
      const check = yield* Effect.forkChild(Effect.result(opened.files.check(id)));
      yield* reached.await;
      const deletion = yield* Effect.forkChild(erased(opened));
      yield* Effect.promise(() => Bun.sleep(300));
      const during = placed(root).names;
      yield* gate.open;
      return { during, check: yield* Fiber.join(check), removed: yield* Fiber.join(deletion), states: yield* states(opened) };
    }),
  );
  expect({ ...observed, left: existsSync(accountFolder(root)) }).toEqual({ during: ["photo.png"], check: Result.succeed("verified"), removed: 1, states: [], left: false });
});

describe("a file that cannot be removed", () => {
  const among = async (overrides: Partial<FileRequest>) => {
    const root = scratch();
    const kept = path.join("trip", "kept.png");
    await using(root, ({ files }) =>
      Effect.gen(function* () {
        yield* Effect.forEach(numbered(6, overrides), files.finished);
        const [first] = yield* files.list;
        mkdirSync(path.join(accountFolder(root), "trip"));
        renameSync(path.join(accountFolder(root), first?.path ?? ""), path.join(accountFolder(root), kept));
        yield* files.check(first?.reference.id ?? "");
      }),
    );
    chmodSync(path.join(accountFolder(root), "trip"), 0o500);
    return { root, kept, open: () => chmodSync(path.join(accountFolder(root), "trip"), 0o700) };
  };

  const heldBack = { error: { _tag: "FilesHeld", cause: "fileError", open: { _tag: "Files", first: path.join("trip", "kept.png") }, files: 1, bytes: photo.blocks * block }, standings: { "kept.png": "verified" }, names: ["trip"] };

  test.skipIf(!hasModes)("is named when the account is deleted, all others go, and every record waits for it", async () => {
    const { root, open } = await among({});
    const observed = await using(root, (opened) =>
      Effect.gen(function* () {
        const error = yield* Effect.flip(opened.files.erase("a"));
        const during = { error, standings: yield* standings(opened), names: placed(root).names };
        open();
        return { during, removed: yield* opened.files.erase("a") };
      }),
    );
    expect(observed.during).toMatchObject(heldBack);
    expect(Object.values(observed.during.standings).toSorted()).toEqual([...Array.from({ length: 5 }, () => "missing" as const), "verified"]);
    expect({ removed: observed.removed, left: existsSync(path.join(accountFolder(root), "trip", "kept.png")) }).toEqual({ removed: 1, left: false });
  });

  test.skipIf(!hasModes)("stays with its record and is named when space is reclaimed, and all others go", async () => {
    const { root, open } = await among({ class: "cache" });
    const observed = await using(root, (opened) =>
      Effect.gen(function* () {
        const error = yield* Effect.flip(opened.files.reclaim);
        return { error, standings: yield* standings(opened), names: placed(root).names };
      }),
    );
    open();
    expect(observed).toMatchObject(heldBack);
  });
});

const detached = (root: string, isLinked: boolean) => {
  const { media } = mirrorLayout(root);
  const disk = isLinked ? path.join(root, "disk") : media;
  if (isLinked) {
    mkdirSync(disk);
    symlinkSync(disk, media, "junction");
  }
  return {
    detach: () => {
      renameSync(disk, `${disk}-away`);
      mkdirSync(disk);
    },
    attach: () => {
      rmSync(disk, { recursive: true });
      renameSync(`${disk}-away`, disk);
    },
  };
};

const mounts = [
  ["behind a link", true],
  ["mounted on the folder itself", false],
] as const;

const unconfirmed = {
  "between the record of its first block and the block": (root: string) =>
    running(
      root,
      Effect.flatMap(
        openFiles(root, {}, (fence) => ({ ...fence, fileSaved: (row) => Effect.andThen(fence.fileSaved(row), Effect.die("the engine ends")) })),
        ({ files }) => Effect.exit(files.finished(wanted(serving(photo).open))),
      ),
    ),
  "in its first step": (root: string) => using(root, ({ files }) => Effect.exit(files.finished(wanted(cut(2)))), { step: photo.blocks * block }),
  "with its only block written and its message read again": async (root: string) => {
    const reading = Latch.makeUnsafe(false);
    let reads = 0;
    const stateOf = () => Effect.suspend(() => (reads++ === 0 ? Effect.succeed("normal" as const) : Effect.andThen(reading.open, Effect.never)));
    await using(root, ({ files }) => Effect.andThen(files.start(wanted(serving({ ...photo, blocks: 1 }).open)), reading.await), { stateOf });
  },
  "within its first block, on a full volume": async (root: string) => {
    const open = fs.open;
    const spy = spyOn(fs, "open").mockImplementation(async (...args: Parameters<typeof open>) => {
      const handle = await open(...args);
      const write = handle.write.bind(handle);
      let isFull = false;
      return Object.assign(handle, {
        write: async (bytes: Uint8Array, from: number, _length: number, position: number) => {
          if (isFull) throw Object.assign(new Error("ENOSPC: write"), { code: "ENOSPC" });
          isFull = true;
          return await write(bytes, from, block / 2, position);
        },
      });
    });
    try {
      expect(outcomeOf(await using(root, ({ files }) => Effect.result(files.finished(wanted(serving(photo).open)))))).toBe("StorageFull");
    } finally {
      spy.mockRestore();
    }
  },
};

describe.each(mounts)("a disk %s", (_, isLinked) => {
  test("that is missing keeps every record, the deletion stays open, and its files are back with it", async () => {
    const root = scratch();
    const { detach, attach } = detached(root, isLinked);
    await using(root, ({ files }) => Effect.andThen(files.finished(wanted(serving(photo).open)), Effect.exit(files.finished(second(cut(2))))));
    detach();
    const source = serving(photo);
    const during = await running(
      root,
      clocked(
        Effect.gen(function* () {
          const opened = yield* openFiles(root);
          yield* TestClock.adjust("8 days");
          yield* opened.files.recover;
          const refused = [yield* Effect.result(opened.files.start(wanted(source.open))), yield* Effect.result(opened.files.start(wanted(source.open, { source: attachment("3") }))), yield* Effect.result(opened.files.erase("a"))].map(outcomeOf);
          return { refused, standings: yield* standings(opened) };
        }),
      ),
    );
    const isEmpty = !existsSync(accountFolder(root));
    attach();
    expect({ ...during, asked: source.asked, isEmpty, after: await using(root, standings) }).toEqual({
      refused: ["FileRefused unavailable", "FileRefused unavailable", "FilesHeld"],
      standings: { "photo.png": "unavailable", "second.png": "unavailable" },
      asked: [],
      isEmpty: true,
      after: { "photo.png": "verified", "second.png": "incomplete" },
    });
  });

  test.each(Object.entries(unconfirmed))("that is missing after a transfer that stopped %s keeps the record, and the deletion ends with the disk", async (_way, stop) => {
    const root = scratch();
    const { detach, attach } = detached(root, isLinked);
    await stop(root);
    detach();
    const error = await using(root, ({ files }) => Effect.flip(files.erase("a")));
    attach();
    const after = await using(root, (opened) => Effect.gen(function* () {
      const before = yield* states(opened);
      return { before, removed: yield* erased(opened), left: existsSync(accountFolder(root)) };
    }));
    expect(error).toMatchObject({ _tag: "FilesHeld", open: { _tag: "Folder", folder: accountFolder(root) }, files: 1 });
    expect(after).toEqual({ before: ["incomplete"], removed: 1, left: false });
  });

  test("that does not come back is given up by a call of its own: the records go, the answer says what stays, and the files are untouched when it returns", async () => {
    const root = scratch();
    const { detach, attach } = detached(root, isLinked);
    await using(root, ({ files }) => Effect.forEach([wanted(serving(photo).open), second(), wanted(serving(photo).open, { account: "b" })], files.finished));
    const before = sha256Of(path.join(accountFolder(root), "photo.png"));
    detach();
    const observed = await using(root, ({ files }) =>
      Effect.gen(function* () {
        const left = yield* files.abandon("a");
        const accounts = (yield* files.list).map(({ account }) => account);
        return { left, accounts };
      }),
    );
    attach();
    expect(observed).toEqual({ left: { files: 2, bytes: 2 * photo.blocks * block, folder: accountFolder(root) }, accounts: ["b"] });
    expect({ names: placed(root).names, digest: sha256Of(path.join(accountFolder(root), "photo.png")) }).toEqual({ names: ["photo.png", "second.png"], digest: before });
  });
});

test.skipIf(!hasModes)("a folder for files that cannot be read holds the deletion of an account, and a transfer is refused", async () => {
  const root = scratch();
  const { media } = mirrorLayout(root);
  const observed = await using(root, ({ files }) =>
    Effect.gen(function* () {
      yield* files.finished(wanted(serving(photo).open));
      chmodSync(media, 0);
      const refused = outcomeOf(yield* Effect.result(files.start(second())));
      const held = yield* Effect.flip(files.erase("a"));
      chmodSync(media, 0o700);
      return { refused, held, removed: yield* files.erase("a") };
    }),
  );
  expect(observed).toMatchObject({ refused: "FileRefused unavailable", held: { _tag: "FilesHeld", open: { _tag: "Folder", folder: accountFolder(root) }, files: 1 }, removed: 1 });
});

describe("the records of an account", () => {
  test("are given up while its folder is there, and nothing on the disk changes", async () => {
    const root = scratch();
    const listing = () => readdirSync(accountFolder(root), { recursive: true }).map(String).toSorted();
    const observed = await using(root, (opened) =>
      Effect.gen(function* () {
        const { files } = opened;
        yield* files.finished(second());
        yield* Effect.exit(files.finished(wanted(cut(2))));
        const before = listing();
        const left = yield* files.abandon("a");
        return { left, states: yield* states(opened), isUntouched: listing().join() === before.join() };
      }),
    );
    expect(observed).toEqual({ left: { files: 2, bytes: (photo.blocks + 2) * block, folder: accountFolder(root) }, states: [], isUntouched: true });
  });

  test.skipIf(process.platform === "win32")("are given up with a running transfer, which ends and leaves no record", async () => {
    const root = scratch();
    const observed = await using(root, (opened) =>
      Effect.gen(function* () {
        const { files } = opened;
        const gate = yield* Latch.make(false);
        const source = serving(photo, { before: (index) => (index < 2 ? Effect.void : gate.await) });
        const caller = yield* Effect.forkChild(files.finished(wanted(source.open)));
        yield* until(Effect.map(opened.fence.files, ([row]) => row?.committed === 2 * block));
        renameSync(accountFolder(root), path.join(root, "aside"));
        const left = yield* inTime(files.abandon("a"));
        yield* gate.open;
        const isEnded = Exit.isFailure(yield* Fiber.await(caller));
        return { left, isEnded, states: yield* states(opened) };
      }),
    );
    expect({ ...observed, isThere: existsSync(accountFolder(root)) }).toEqual({ left: { files: 1, bytes: 2 * block, folder: accountFolder(root) }, isEnded: true, states: [], isThere: false });
  });
});

describe("a deletion that waits for a disk behind a link", () => {
  const stored = async () => {
    const root = scratch();
    const disk = path.join(root, "disk");
    mkdirSync(disk);
    symlinkSync(disk, mirrorLayout(root).media, "junction");
    await using(root, ({ files }) => Effect.andThen(files.finished(wanted(serving(photo).open)), Effect.exit(files.finished(second(cut(2))))));
    const away = path.join(root, "away");
    return { root, disk, away, detach: () => renameSync(disk, away) };
  };

  const relinked = (root: string, target: string) => {
    unlinkSync(mirrorLayout(root).media);
    symlinkSync(target, mirrorLayout(root).media, "junction");
  };

  const waiting = (root: string) => ({ _tag: "FilesHeld", open: { _tag: "Folder", folder: accountFolder(root) }, files: 2, bytes: (photo.blocks + 2) * block });

  test("says which folder is open, and the next attempt ends it although the disk was missing at the start", async () => {
    const { root, disk, away, detach } = await stored();
    detach();
    const observed = await using(root, (opened) =>
      Effect.gen(function* () {
        const error = yield* Effect.flip(opened.files.erase("a"));
        renameSync(away, disk);
        return { error, removed: yield* erased(opened), states: yield* states(opened) };
      }),
    );
    expect(observed.error).toMatchObject(waiting(root));
    expect({ removed: observed.removed, states: observed.states, left: existsSync(accountFolder(root)) }).toEqual({ removed: 2, states: [], left: false });
  });

  test("ends once the disk is back at another place, while lists and transfers keep the place of the start", async () => {
    const { root, away, detach } = await stored();
    const source = serving(photo);
    const observed = await using(root, (opened) =>
      Effect.gen(function* () {
        const { files } = opened;
        detach();
        const error = yield* Effect.flip(files.erase("a"));
        relinked(root, away);
        const others = { standings: yield* standings(opened), started: outcomeOf(yield* Effect.result(files.start(wanted(source.open)))) };
        return { error, others, removed: yield* erased(opened), states: yield* states(opened) };
      }),
    );
    expect(observed.error).toMatchObject(waiting(root));
    expect({ ...observed, error: undefined, asked: source.asked, left: existsSync(accountFolder(root)) }).toEqual({ error: undefined, others: { standings: { "photo.png": "unavailable", "second.png": "unavailable" }, started: "FileRefused unavailable" }, removed: 2, states: [], asked: [], left: false });
  });

  test("follows no link in the place of the account at the new place", async () => {
    const { root, away, detach } = await stored();
    const outside = path.join(root, "outside");
    const observed = await using(root, (opened) =>
      Effect.gen(function* () {
        detach();
        renameSync(path.join(away, "a"), outside);
        symlinkSync(outside, path.join(away, "a"), "junction");
        relinked(root, away);
        return { error: yield* Effect.flip(opened.files.erase("a")), states: (yield* states(opened)).toSorted() };
      }),
    );
    expect(observed.error).toMatchObject(waiting(root));
    expect({ states: observed.states, names: readdirSync(outside).toSorted(), parts: readdirSync(path.join(outside, ".parts")).length }).toEqual({ states: ["incomplete", "ready"], names: [".parts", "photo.png"], parts: 1 });
  });
});

test("one missing file in the folder of an account does not hold its deletion", async () => {
  const root = scratch();
  const observed = await using(root, (opened) =>
    Effect.gen(function* () {
      yield* opened.files.finished(wanted(serving(photo).open));
      yield* opened.files.finished(second());
      rmSync(path.join(accountFolder(root), "photo.png"));
      return { removed: yield* erased(opened), states: yield* states(opened) };
    }),
  );
  expect({ ...observed, left: existsSync(accountFolder(root)) }).toEqual({ removed: 1, states: [], left: false });
});

test.each([
  ["that ended before its first byte", [cut(0)]],
  ["that went on and lost its bytes for their digest", [cut(2), serving(photo, { sha256: "0".repeat(64) }).open]],
] as const)("a transfer %s counts as no file, so an account without a folder is given up, and the next transfer ends", async (_way, opens) => {
  const root = scratch();
  const observed = await using(root, (opened) =>
    Effect.gen(function* () {
      const { files } = opened;
      const emptied = Effect.andThen(Effect.forEach(opens, (open) => Effect.exit(files.finished(wanted(open)))), Effect.sync(() => rmSync(accountFolder(root), { recursive: true })));
      yield* emptied;
      const before = yield* states(opened);
      const known = yield* files.survey("a");
      const left = { files: (yield* files.abandon("a")).files, states: yield* states(opened) };
      yield* emptied;
      return { before, known, left, next: (yield* files.finished(wanted(serving(photo).open))).state };
    }),
  );
  expect(observed).toEqual({ before: ["incomplete"], known: { folder: accountFolder(root), state: "gone", files: 0, bytes: 0, others: "none" }, left: { files: 0, states: [] }, next: "ready" });
});

test("the list of twice as many copied files takes about twice the work", async () => {
  const workFor = async (count: number) => {
    const root = scratch();
    const { media } = mirrorLayout(root);
    await using(root, ({ files }) => Effect.forEach(numbered(count), files.finished));
    renameSync(media, `${media}-away`);
    cpSync(`${media}-away`, media, { recursive: true });
    let work = 0;
    const lstat: typeof nodeHost.lstat = (file) => {
      work++;
      return nodeHost.lstat(file);
    };
    const isUnverified = await using(root, ({ files }) => Effect.andThen(Effect.sync(() => void (work = 0)), Effect.map(files.list, (rows) => rows.every(({ standing }) => standing === "unverified"))), { host: { lstat } });
    expect({ isUnverified, isCounted: work > count }).toEqual({ isUnverified: true, isCounted: true });
    return work;
  };
  expect((await workFor(24)) / (await workFor(12))).toBeLessThan(2.5);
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

  test("that lies on another device than its folder gives no bytes", async () => {
    const observed = await kept(scratch(), () => undefined, { host: { lstat: onDevice(nodeHost.lstat, (file) => path.basename(file) === "photo.png") } });
    expect(observed).toEqual({ standing: "missing", path: undefined, read: "no bytes", reclaimed: 0, checked: "missing", after: "missing" });
  });

  test("whose folder is replaced by a link to that folder elsewhere gives no bytes and is not reclaimed", async () => {
    const root = scratch();
    const outside = path.join(root, "outside");
    const trip = path.join(accountFolder(root), "trip");
    const observed = await using(root, ({ files }) =>
      Effect.gen(function* () {
        const { id } = yield* files.finished(wanted(serving(photo).open, { class: "cache" }));
        mkdirSync(trip);
        renameSync(path.join(accountFolder(root), "photo.png"), path.join(trip, "photo.png"));
        const checked = yield* files.check(id);
        renameSync(trip, outside);
        symlinkSync(outside, trip, "junction");
        return { checked, read: outcomeOf(yield* Effect.result(Effect.scoped(files.read(id)))), reclaimed: yield* files.reclaim, standing: (yield* files.list)[0]?.standing };
      }),
    );
    expect({ ...observed, names: readdirSync(outside) }).toEqual({ checked: "verified", read: "FileRefused missing", reclaimed: [], standing: "missing", names: ["photo.png"] });
  });

  test("whose facts another record has after a move is not taken for the file of that record", async () => {
    const root = scratch();
    const observed = await using(root, (opened) =>
      Effect.gen(function* () {
        const { files, fence } = opened;
        const { id } = yield* files.finished(wanted(serving(photo).open));
        const gone = yield* files.finished(second(serving({ ...photo, seed: 7 }).open));
        const rows = yield* fence.files;
        const [mine, other] = [id, gone.id].map((wantedId) => rows.find((row) => row.id === wantedId));
        if (mine === undefined || other === undefined) return "no record";
        rmSync(path.join(accountFolder(root), "second.png"));
        renameSync(path.join(accountFolder(root), "photo.png"), path.join(accountFolder(root), "moved.png"));
        yield* fence.fileSaved({ ...mine, path: "moved.png" });
        yield* fence.fileSaved({ ...other, inode: mine.inode, modified: mine.modified });
        return { standings: yield* standings(opened), read: outcomeOf(yield* Effect.result(Effect.scoped(files.read(gone.id)))) };
      }),
    );
    expect(observed).toEqual({ standings: { "moved.png": "verified", "second.png": "missing" }, read: "FileRefused missing" });
  });

  test.skipIf(process.platform === "win32")("and its part are open to the owner alone", async () => {
    const root = scratch();
    const modeOf = (file: string) => statSync(file).mode & 0o777;
    let part = 0;
    await using(root, ({ files }) => files.finished(wanted(serving(photo, { before: (index) => Effect.sync(() => void (part = index === 2 ? modeOf(path.join(partsFolder(root), readdirSync(partsFolder(root))[0] ?? "")) : part)) }).open)));
    expect({ part, file: modeOf(path.join(accountFolder(root), "photo.png")) }).toEqual({ part: 0o600, file: 0o600 });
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
  const observed = await using(root, (opened) => Effect.andThen(opened.files.recover, standings(opened)), { host: { lstat: onDevice(nodeHost.lstat, () => true) } });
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

  test("whose caller leaves before its first step does not hold the next caller", async () => {
    const observed = await using(
      scratch(),
      ({ files }) =>
        Effect.gen(function* () {
          const caller = yield* Effect.forkChild(files.receive(part("u1", 0), bytes(0, 5)));
          yield* Effect.yieldNow;
          yield* Fiber.interrupt(caller);
          return yield* inTime(Effect.map(files.receive(part("u1", 0), bytes(0, 5)), ({ state }) => state));
        }),
      noBridge,
    );
    expect(observed).toBe("ready");
  });

  test("with the id of a finished one is refused if its size or its digest differs", async () => {
    const root = scratch();
    const observed = await using(
      root,
      ({ files }) =>
        Effect.gen(function* () {
          const first = yield* files.receive(part("u1", 0), bytes(0, 5));
          const others = [{ size: 2 * block, name: "other.png" }, { sha256: "0".repeat(64) }];
          const refused = yield* Effect.forEach(others, (other) => Effect.result(files.receive({ ...part("u1", 0), ...other }, bytes(0, 2))));
          const again = yield* files.receive({ ...part("u1", 0), sha256: digestOf(photo).toUpperCase() }, bytes(0, 5));
          return { refused: refused.map(outcomeOf), isSame: again.id === first.id };
        }),
      noBridge,
    );
    expect({ ...observed, names: placed(root).names }).toEqual({ refused: ["FileRefused changed", "FileRefused changed"], isSame: true, names: ["photo.png"] });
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

describe("the folder of an account that is deleted with its files", () => {
  const filled = async () => {
    const root = scratch();
    const folder = accountFolder(root);
    await using(root, ({ files }) => Effect.andThen(files.finished(wanted(serving(photo).open)), Effect.exit(files.finished(second(cut(2))))));
    mkdirSync(path.join(folder, "trip", "day"), { recursive: true });
    for (const file of ["mine.txt", path.join("trip", "day", "mine.txt"), path.join(".parts", "mine.txt")]) writeFileSync(path.join(folder, file), "mine");
    return { root, folder };
  };

  test("goes with the files of a person, in folders and beside the parts, and the folder of another account stays", async () => {
    const { root, folder } = await filled();
    const observed = await using(root, (opened) =>
      Effect.gen(function* () {
        yield* opened.files.finished(wanted(serving(photo).open, { account: "b" }));
        return { removed: yield* opened.files.erase("a"), left: readdirSync(folder), accounts: (yield* opened.files.list).map(({ account, standing }) => [account, standing]) };
      }),
    );
    expect(observed).toEqual({ removed: 5, left: [], accounts: [["b", "verified"]] });
  });

  test.each([
    ["the folder of the account goes away for one look", accountFolder, true],
    ["the folder for all files goes away for good", (root: string) => mirrorLayout(root).media, false],
  ] as const)("is held when %s, whichever look it is, and every record waits", async (_, pick, isBack) => {
    const seen: Array<{ readonly isErased: boolean; readonly records: number; readonly left: number }> = [];
    for (let look = 1, isReached = true; isReached; look++) {
      const root = scratch();
      await using(root, ({ files }) => Effect.andThen(files.finished(wanted(serving(photo).open)), files.finished(second(serving(photo).open))));
      const folder = pick(root);
      const away = path.join(root, "away");
      const inside = realpathSync(accountFolder(root));
      let looks: number | undefined;
      const back = () => existsSync(away) && renameSync(away, folder);
      const lstat: typeof nodeHost.lstat = (file) => {
        if (looks !== undefined && path.dirname(file) === inside && ++looks >= look) {
          if (looks === look) renameSync(folder, away);
          else if (isBack) back();
        }
        return nodeHost.lstat(file);
      };
      const outcome = await using(
        root,
        (opened) =>
          Effect.gen(function* () {
            looks = 0;
            const result = yield* Effect.result(opened.files.erase("a"));
            return { isErased: Result.isSuccess(result), records: (yield* opened.fence.files).length };
          }),
        { host: { lstat } },
      );
      isReached = (looks ?? 0) >= look;
      back();
      if (isReached) seen.push({ ...outcome, left: placed(root).names.length });
    }
    expect(seen.length).toBeGreaterThan(3);
    expect(seen.filter(({ isErased, records, left }) => (isErased ? records + left > 0 : records !== 2))).toEqual([]);
    expect(seen.some(({ isErased, left }) => !isErased && left > 0)).toBe(true);
  });

  test.skipIf(process.platform !== "linux")("goes with names that are no UTF-8, of a file and of a folder", async () => {
    const { root, folder } = await filled();
    const odd = Buffer.concat([Buffer.from(`${folder}/trip/f`), Buffer.from([0xfc]), Buffer.from("r")]);
    mkdirSync(odd);
    for (const file of [Buffer.concat([odd, Buffer.from("/mine.txt")]), Buffer.concat([Buffer.from(`${folder}/`), Buffer.from([0xff, 0xfe])])]) writeFileSync(file, "mine");
    const outside = scratch();
    writeFileSync(path.join(outside, "stays.txt"), "stays");
    symlinkSync(outside, Buffer.concat([odd, Buffer.from("/link")]));
    const observed = await using(root, ({ files }) => Effect.all({ before: files.survey("a"), removed: files.erase("a"), after: files.survey("a") }));
    expect({ others: observed.before.others, removed: observed.removed, after: observed.after, left: readdirSync(folder), outside: readdirSync(outside) }).toMatchObject({ others: "some", removed: 8, after: { files: 0, others: "none" }, left: [], outside: ["stays.txt"] });
  });

  test.skipIf(process.platform !== "linux")("holds something while its only file has a name that is no UTF-8", async () => {
    const root = scratch();
    mkdirSync(accountFolder(root), { recursive: true });
    writeFileSync(Buffer.concat([Buffer.from(`${accountFolder(root)}/`), Buffer.from([0xff, 0xfe])]), "mine");
    expect(await using(root, ({ files }) => files.survey("a"))).toMatchObject({ files: 0, others: "some" });
  });

  test.each([
    ["was made again", true],
    ["was missing at the start", false],
  ])("is no obstacle when it was never made and the folder for all files %s", async (_, isThere) => {
    const root = scratch();
    const { media } = mirrorLayout(root);
    if (isThere) mkdirSync(media, { recursive: true });
    const removed = await using(root, ({ files }) => {
      if (isThere) renameSync(media, `${media}-before`);
      mkdirSync(media, { recursive: true });
      return files.erase("a");
    });
    expect(removed).toBe(0);
  });

  test.each([
    ["on the disk below", () => ({})],
    ["on another disk whose root has the same number", (ino: bigint) => ({ ino })],
    ["on another disk whose root has the same number and that keeps no birth time", (ino: bigint) => ({ ino, birthtimeNs: 0n })],
  ])("is held while a copy lies in the place of the disk, %s, and goes once the disk is back", async (_, shown) => {
    const { root, folder } = await filled();
    const media = realpathSync(mirrorLayout(root).media);
    const first = nodeHost.lstat(media).ino;
    let shift = 0n;
    const lstat: typeof nodeHost.lstat = (file) => {
      const stats = nodeHost.lstat(file);
      const { ino = stats.ino, birthtimeNs = stats.birthtimeNs }: { readonly ino?: bigint; readonly birthtimeNs?: bigint } = shown(first);
      return Object.assign(stats, { ino: file === media ? ino : stats.ino, birthtimeNs, dev: stats.dev + shift });
    };
    const before = placed(root).names;
    const swapped = ({ files, fence }: OpenedFiles) =>
      Effect.gen(function* () {
        renameSync(media, `${media}-away`);
        shift = 1n;
        mkdirSync(path.join(media, "a"), { recursive: true });
        for (const name of readdirSync(path.join(`${media}-away`, "a"))) cpSync(path.join(`${media}-away`, "a", name), path.join(media, "a", name), { recursive: true });
        const error = yield* Effect.flip(files.erase("a"));
        const copy = placed(root).names;
        rmSync(media, { recursive: true });
        renameSync(`${media}-away`, media);
        shift = 0n;
        const back = placed(root).names;
        const records = (yield* fence.files).length;
        return { error, copy, back, records, removed: yield* files.erase("a"), left: readdirSync(folder) };
      });
    const observed = await using(root, swapped, { host: { lstat } });
    expect(observed).toMatchObject({ error: { _tag: "FilesHeld", open: { _tag: "Folder", folder } }, copy: before, back: [...before], records: 2, removed: 5, left: [] });
  });

  test("goes after a person deleted it by hand and the next file made it again", async () => {
    const root = scratch();
    const folder = accountFolder(root);
    mkdirSync(folder, { recursive: true });
    const observed = await using(root, ({ files }) =>
      Effect.gen(function* () {
        rmSync(folder, { recursive: true });
        yield* files.finished(wanted(serving(photo).open, { source: attachment("3"), name: "third.png" }));
        return { removed: yield* files.erase("a"), left: readdirSync(folder) };
      }),
    );
    expect(observed).toEqual({ removed: 1, left: [] });
  });

  const personsAlone = () => {
    const root = scratch();
    mkdirSync(accountFolder(root), { recursive: true });
    writeFileSync(path.join(accountFolder(root), "mine.txt"), "mine");
    return { root, media: realpathSync(mirrorLayout(root).media) };
  };

  const otherDisk = (media: string, differs: Partial<Record<"dev" | "ino" | "birthtimeNs", bigint>>) => {
    const { dev, ino, birthtimeNs } = nodeHost.lstat(media);
    const known = { dev, ino, birthtimeNs };
    let isAway = false;
    const lstat: typeof nodeHost.lstat = (file) => Object.assign(nodeHost.lstat(file), isAway && file === media ? { ...known, ...differs } : {});
    return {
      host: { lstat },
      comes: () => {
        renameSync(media, `${media}-away`);
        mkdirSync(media);
        isAway = true;
      },
      goes: () => {
        rmSync(media, { recursive: true });
        renameSync(`${media}-away`, media);
        isAway = false;
      },
    };
  };

  describe.each([
    ["device number", { dev: 1n }],
    ["number of its root", { ino: 1n }],
    ["birth of its root", { birthtimeNs: 1n }],
  ] as const)("without a record, while another disk with another %s is in the place of its disk", (_, differs) => {
    test.each([
      ["and has no folder of the account", false],
      ["and a new file made the folder there", true],
    ])("%s, is held, and goes once its disk is back", async (_way, hasNew) => {
      const { root, media } = personsAlone();
      const disk = otherDisk(media, differs);
      const observed = await using(
        root,
        ({ files, fence }) =>
          Effect.gen(function* () {
            disk.comes();
            if (hasNew) yield* files.finished(wanted(serving(photo).open));
            const error = yield* Effect.flip(files.erase("a"));
            const records = (yield* fence.files).length;
            const kept = readdirSync(path.join(`${media}-away`, "a"));
            disk.goes();
            return { error, records, kept, removed: yield* files.erase("a") };
          }),
        { host: disk.host },
      );
      expect(observed).toMatchObject({ error: { _tag: "FilesHeld" }, records: hasNew ? 1 : 0, kept: ["mine.txt"], removed: 1 });
    });
  });

  test.each([1, 2, 3, 4])("is held when its disk goes after look %i at the folder for all files", async (last) => {
    const { root, media } = personsAlone();
    let looks: number | undefined;
    const lstat: typeof nodeHost.lstat = (file) => {
      const stats = nodeHost.lstat(file);
      if (looks !== undefined && file === media && ++looks === last) {
        renameSync(media, `${media}-away`);
        mkdirSync(media);
      }
      return stats;
    };
    const observed = await using(
      root,
      ({ files }) =>
        Effect.gen(function* () {
          looks = 0;
          return { error: yield* Effect.flip(files.erase("a")), kept: readdirSync(path.join(`${media}-away`, "a")) };
        }),
      { host: { lstat } },
    );
    expect(observed).toMatchObject({ error: { _tag: "FilesHeld" }, kept: ["mine.txt"] });
  });

  test("is held on an older copy below when its disk goes between two files", async () => {
    const { root } = await filled();
    const media = realpathSync(mirrorLayout(root).media);
    cpSync(media, `${media}-below`, { recursive: true });
    const older = readdirSync(path.join(`${media}-below`, "a"));
    let looks: number | undefined;
    let shift = 0n;
    const lstat: typeof nodeHost.lstat = (file) => {
      if (looks !== undefined && path.dirname(file) === path.join(media, "a") && path.basename(file) !== ".parts" && ++looks === 2) {
        renameSync(media, `${media}-away`);
        renameSync(`${media}-below`, media);
        shift = 1n;
      }
      const stats = nodeHost.lstat(file);
      return Object.assign(stats, { dev: stats.dev + shift });
    };
    const observed = await using(
      root,
      ({ files }) =>
        Effect.gen(function* () {
          looks = 0;
          return { error: yield* Effect.flip(files.erase("a")), below: readdirSync(path.join(media, "a")) };
        }),
      { host: { lstat } },
    );
    expect({ ...observed, isSwapped: shift === 1n }).toMatchObject({ error: { _tag: "FilesHeld" }, below: older, isSwapped: true });
  });

  test(`${process.platform === "win32" ? "is held" : "goes"} after its disk came back with another device number`, async () => {
    const { root, folder } = await filled();
    const before = readdirSync(folder);
    let shift = 0n;
    const lstat: typeof nodeHost.lstat = (file) => {
      const stats = nodeHost.lstat(file);
      return Object.assign(stats, { dev: stats.dev + shift });
    };
    const removed = await using(
      root,
      ({ files }) => {
        shift = 1n;
        return Effect.orElseSucceed(files.erase("a"), () => "held");
      },
      { host: { lstat } },
    );
    expect({ removed, left: readdirSync(folder) }).toEqual(process.platform === "win32" ? { removed: "held", left: before } : { removed: 5, left: [] });
  });

  test("is held when the disk comes back right after the look that missed it, without a record", async () => {
    const root = scratch();
    const { media } = mirrorLayout(root);
    mkdirSync(accountFolder(root), { recursive: true });
    writeFileSync(path.join(accountFolder(root), "mine.txt"), "mine");
    const folder = realpathSync(accountFolder(root));
    let isAway = false;
    const lstat: typeof nodeHost.lstat = (file) => {
      try {
        return nodeHost.lstat(file);
      } finally {
        if (isAway && file === folder) {
          isAway = false;
          rmSync(media, { recursive: true });
          renameSync(`${media}-away`, media);
        }
      }
    };
    const observed = await using(
      root,
      ({ files }) =>
        Effect.gen(function* () {
          renameSync(media, `${media}-away`);
          mkdirSync(media);
          isAway = true;
          const error = yield* Effect.flip(files.erase("a"));
          return { error, left: readdirSync(folder), removed: yield* files.erase("a") };
        }),
      { host: { lstat } },
    );
    expect(observed).toMatchObject({ error: { _tag: "FilesHeld" }, left: ["mine.txt"], removed: 1 });
  });

  test("is held when an empty folder of another disk is in its place after the last removal", async () => {
    const { root } = await filled();
    const inside = realpathSync(accountFolder(root));
    const lstat: typeof nodeHost.lstat = (file) => {
      const stats = nodeHost.lstat(file);
      return file === inside && readdirSync(inside).length === 0 ? Object.assign(stats, { dev: stats.dev + 1n }) : stats;
    };
    const observed = await using(root, ({ files, fence }) => Effect.all({ error: Effect.flip(files.erase("a")), records: Effect.map(fence.files, ({ length }) => length) }), { host: { lstat } });
    expect(observed).toMatchObject({ error: { _tag: "FilesHeld" }, records: 2 });
  });

  test("is no obstacle when it was never made", async () => {
    expect(await using(scratch(), ({ files }) => files.erase("a"))).toBe(0);
  });

  test("goes without a record, and is held while the disk is away", async () => {
    const root = scratch();
    const { media } = mirrorLayout(root);
    mkdirSync(accountFolder(root), { recursive: true });
    writeFileSync(path.join(accountFolder(root), "mine.txt"), "mine");
    const observed = await using(root, ({ files }) =>
      Effect.gen(function* () {
        renameSync(media, `${media}-away`);
        mkdirSync(media);
        const error = yield* Effect.flip(files.erase("a"));
        const isEmpty = readdirSync(media).length === 0;
        rmSync(media, { recursive: true });
        renameSync(`${media}-away`, media);
        return { error, isEmpty, removed: yield* files.erase("a") };
      }),
    );
    expect(observed).toMatchObject({ error: { _tag: "FilesHeld", open: { _tag: "Folder", folder: accountFolder(root) } }, isEmpty: true, removed: 1 });
  });

  test("loses its links and leaves what they point to", async () => {
    const { root, folder } = await filled();
    const outside = scratch();
    writeFileSync(path.join(outside, "mine.txt"), "outside");
    symlinkSync(outside, path.join(folder, "trip", "link"), "junction");
    if (process.platform !== "win32") symlinkSync(path.join(outside, "mine.txt"), path.join(folder, "link.txt"));
    await using(root, ({ files }) => files.erase("a"));
    expect({ left: readdirSync(folder), outside: readFileSync(path.join(outside, "mine.txt"), "utf8") }).toEqual({ left: [], outside: "outside" });
  });

  test("keeps another disk that is mounted inside, says where it is, and keeps the records until it is gone", async () => {
    const { root, folder } = await filled();
    const disk = path.join(folder, "trip", "day");
    const observed = await using(
      root,
      (opened) => Effect.gen(function* () {
        const error = yield* Effect.flip(opened.files.erase("a"));
        return { error, states: (yield* states(opened)).toSorted() };
      }),
      { host: { lstat: onDevice(nodeHost.lstat, (file) => file.includes(`${path.sep}day`)) } },
    );
    expect(observed).toMatchObject({ error: { _tag: "FilesHeld", open: { _tag: "Folder", folder: disk } }, states: ["incomplete", "ready"] });
    expect({ left: readdirSync(folder, { recursive: true }).map(String).toSorted(), after: await using(root, (opened) => Effect.andThen(opened.files.erase("a"), states(opened))) }).toEqual({ left: ["trip", path.join("trip", "day"), path.join("trip", "day", "mine.txt")], after: [] });
  });

  test("ends its deletion after the engine stopped between the last file and the records", async () => {
    const { root, folder } = await filled();
    await running(
      root,
      Effect.flatMap(
        openFiles(root, {}, (fence) => ({ ...fence, fileGone: () => Effect.die("the engine ends") })),
        ({ files }) => Effect.exit(files.erase("a")),
      ),
    );
    const between = readdirSync(folder);
    const after = await using(root, (opened) => Effect.gen(function* () {
      const before = (yield* states(opened)).length;
      return { before, removed: yield* erased(opened), states: yield* states(opened) };
    }));
    expect({ between, after, left: existsSync(folder) }).toEqual({ between: [], after: { before: 2, removed: 0, states: [] }, left: false });
  });
});

describe("the survey of an account", () => {
  const surveyed = async (root: string, change: (folder: string) => void) => {
    await using(root, ({ files }) => Effect.andThen(files.finished(wanted(serving(photo).open)), Effect.exit(files.finished(second(cut(2))))));
    change(accountFolder(root));
    const { state, files, bytes, others, folder } = await using(root, ({ files }) => files.survey("a"));
    expect({ files, bytes, folder }).toEqual({ files: 2, bytes: (photo.blocks + 2) * block, folder: accountFolder(root) });
    return { state, others };
  };

  test.each<readonly [string, (folder: string) => void, Awaited<ReturnType<typeof surveyed>>]>([
    ["only its own files", () => undefined, { state: "there", others: "none" }],
    ["its own file under another name", (folder) => renameSync(path.join(folder, "photo.png"), path.join(folder, "beach.png")), { state: "there", others: "none" }],
    ["the files that the system writes, and an empty folder", (folder) => {
      for (const name of [".DS_Store", "Thumbs.db", "desktop.ini"]) writeFileSync(path.join(folder, name), "system");
      mkdirSync(path.join(folder, "trip"));
    }, { state: "there", others: "none" }],
    ["a file of a person in a folder", (folder) => {
      mkdirSync(path.join(folder, "trip"));
      writeFileSync(path.join(folder, "trip", "mine.txt"), "mine");
    }, { state: "there", others: "some" }],
    ["that nobody can tell, since the folder is away", (folder) => renameSync(folder, `${folder}-away`), { state: "gone", others: "unknown" }],
    ["nothing, since the disk is away", (folder) => {
      renameSync(path.dirname(folder), `${path.dirname(folder)}-away`);
      symlinkSync(path.join(folder, "nowhere"), path.dirname(folder), "junction");
    }, { state: "gone", others: "unknown" }],
    ["a link in the place of the folder", (folder) => {
      renameSync(folder, `${folder}-away`);
      symlinkSync(`${folder}-away`, folder, "junction");
    }, { state: "refused", others: "unknown" }],
  ])("finds %s", async (_, change, expected) => {
    expect(await surveyed(scratch(), change)).toEqual(expected);
  });
});

test("the empty folder of an account goes, and one with a file of a person stays", async () => {
  const root = scratch();
  for (const account of ["a", "b"]) mkdirSync(partsFolder(root, account), { recursive: true });
  writeFileSync(path.join(accountFolder(root, "b"), "mine.txt"), "mine");
  await using(root, ({ files }) => Effect.andThen(files.tidy("a"), files.tidy("b")));
  expect({ a: existsSync(accountFolder(root)), b: placed(root, "b").names }).toEqual({ a: false, b: ["mine.txt"] });
});

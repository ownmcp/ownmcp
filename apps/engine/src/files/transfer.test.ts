import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { appendFileSync, mkdtempSync, readdirSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import fs, { type FileHandle } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Effect, Exit, Latch, Predicate, Result } from "effect";
import { accountFolder, attachment, block, digestOf, type Fixture, growthWith, openFiles, partsFolder, photo, placed, running, type Serving, serving, sha256Of, stopped, wanted } from "../../test/files.ts";
import type { FilesOptions } from "./store.ts";
import { type FileRequest, SourceFailed } from "./transfer.ts";

const child = path.join(import.meta.dir, "..", "..", "test", "files-child.ts");

const roots: Array<string> = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const scratch = () => {
  const root = mkdtempSync(path.join(tmpdir(), "ownmcp-files-"));
  roots.push(root);
  return root;
};

const fetched = (root: string, request: FileRequest, options: Partial<FilesOptions> = {}) => running(root, Effect.flatMap(openFiles(root, options), ({ files }) => Effect.result(files.finished(request))));

const outcomeOf = (result: Result.Result<{ readonly state: string }, unknown>) => {
  if (Result.isSuccess(result)) return result.success.state;
  const error = result.failure;
  if (typeof error !== "object" || error === null || !("_tag" in error)) return String(error);
  return "reason" in error ? `${String(error._tag)} ${String(error.reason)}` : String(error._tag);
};

const isWhole = (root: string, name: string, fixture: Fixture) => sha256Of(path.join(accountFolder(root), name)) === digestOf(fixture);

const partIn = (root: string) => path.join(partsFolder(root), readdirSync(partsFolder(root))[0] ?? "");

const cutAfter = (blocks: number, serves: Serving = {}) => serving(photo, { ...serves, before: (index) => (index < blocks ? Effect.void : stopped) });

test("300 MB arrive in 300 steps and equal the digest of the source", async () => {
  const root = scratch();
  const large: Fixture = { blocks: 300, bytes: 1024 * 1024, seed: 3 };
  const source = serving(large);
  const result = await fetched(root, wanted(source.open), { step: large.bytes });
  const digest = await running(
    root,
    Effect.gen(function* () {
      const { fence } = yield* openFiles(root);
      const hash = new Bun.CryptoHasher("sha256");
      yield* Effect.promise(async () => {
        for await (const chunk of Bun.file(path.join(accountFolder(root), "photo.png")).stream()) hash.update(chunk);
      });
      return { read: hash.digest("hex"), recorded: (yield* fence.files).map(({ sha256, committed }) => [sha256, committed]) };
    }),
  );
  const expected = digestOf(large);
  expect({ outcome: outcomeOf(result), digest, placed: placed(root) }).toEqual({ outcome: "ready", digest: { read: expected, recorded: [[expected, large.blocks * large.bytes]] }, placed: { names: ["photo.png"], parts: 0 } });
}, 300_000);

describe("a process killed", () => {
  test.each([
    ["between the bytes and the record", "synced", 3, [2 * block]],
    ["after the record", "committed", 3, [3 * block]],
    ["before the record of the whole file", "synced", 5, [4 * block]],
    ["after the record of its name", "publishing", 1, []],
    ["after the link", "linked", 1, []],
    ["after the link and before the name of the part goes", "listed", 1, []],
    ["after the name of the part is gone", "parted", 1, []],
    ["after the end", "ready", 1, []],
  ] as const)(
    "%s leaves a file that the next caller gets whole, under one name and with no committed byte asked for twice",
    async (_, step, count, asked) => {
      const root = scratch();
      const killed = Bun.spawn([process.execPath, child, root, step, String(count)], { stdout: "pipe", stderr: "pipe" });
      expect(await new Response(killed.stdout).text()).toBe("halted\n");
      await killed.exited;
      const source = serving(photo);
      const result = await running(
        root,
        Effect.gen(function* () {
          const { files } = yield* openFiles(root);
          yield* files.recover;
          return yield* Effect.result(files.finished(wanted(source.open)));
        }),
      );
      expect({ outcome: outcomeOf(result), asked: source.asked, placed: placed(root), whole: isWhole(root, "photo.png", photo) }).toEqual({ outcome: "ready", asked: [...asked], placed: { names: ["photo.png"], parts: 0 }, whole: true });
    },
    120_000,
  );
});

describe("a source", () => {
  test("that sends more than it stated ends without a file, and the next transfer starts at 0", async () => {
    const root = scratch();
    const long = serving(photo, { size: 3 * block });
    const first = await fetched(root, wanted(long.open));
    const left = placed(root);
    const right = serving(photo);
    const second = await fetched(root, wanted(right.open));
    expect({ first: outcomeOf(first), left, second: outcomeOf(second), asked: right.asked, whole: isWhole(root, "photo.png", photo) }).toEqual({ first: "BoundReached", left: { names: [], parts: 0 }, second: "ready", asked: [0], whole: true });
  });

  test("that ends cleanly before its stated size gives no file, and the next transfer goes on", async () => {
    const root = scratch();
    const first = await fetched(root, wanted(serving(photo, { blocks: 3 }).open));
    const left = placed(root);
    const rest = serving(photo);
    const second = await fetched(root, wanted(rest.open));
    expect({ first: outcomeOf(first), left, second: outcomeOf(second), asked: rest.asked, whole: isWhole(root, "photo.png", photo) }).toEqual({ first: "incomplete", left: { names: [], parts: 1 }, second: "ready", asked: [3 * block], whole: true });
  });

  test("that stalls until its address expires keeps what is committed, and a new address of the same version goes on", async () => {
    const root = scratch();
    const stalling = serving(photo, { before: (index) => (index < 2 ? Effect.void : Effect.andThen(Effect.sleep("50 millis"), stopped)) });
    const first = await fetched(root, wanted(stalling.open));
    const left = placed(root);
    const renewed = serving(photo);
    const second = await fetched(root, wanted(renewed.open));
    expect({ first: outcomeOf(first), left, second: outcomeOf(second), asked: renewed.asked, sent: renewed.sent, whole: isWhole(root, "photo.png", photo) }).toEqual({
      first: "SourceFailed stopped",
      left: { names: [], parts: 1 },
      second: "ready",
      asked: [2 * block],
      sent: [2, 3, 4],
      whole: true,
    });
  });

  test("whose bytes differ from its stated digest gives no file, and the next transfer starts at 0", async () => {
    const root = scratch();
    const first = await fetched(root, wanted(serving(photo, { sha256: "0".repeat(64) }).open));
    const left = placed(root);
    const right = serving(photo, { sha256: digestOf(photo).toUpperCase() });
    const second = await fetched(root, wanted(right.open));
    expect({ first: outcomeOf(first), left, second: outcomeOf(second), asked: right.asked }).toEqual({ first: "SourceFailed digest", left: { names: [], parts: 0 }, second: "ready", asked: [0] });
  });
});

describe("a prefix is thrown away and the file is whole", () => {
  const other: Fixture = { ...photo, seed: 9 };
  const changed = (change: (part: string) => void) => (root: string) => change(partIn(root));

  test.each<readonly [string, Serving, Fixture, Serving, (root: string) => void, ReadonlyArray<number>]>([
    ["when the source has another version", {}, other, { version: "v2" }, () => undefined, [3 * block]],
    ["when a source of another version goes on in the middle", {}, other, { version: "v2", answers: (resume) => ({ from: resume?.from ?? 0 }) }, () => undefined, [3 * block, 0]],
    ["when the source has no version", { version: undefined }, other, { version: undefined, answers: (resume) => ({ from: resume?.from ?? 0 }) }, () => undefined, [0]],
    ["when the source has another size with the same version", {}, { ...other, blocks: 6 }, {}, () => undefined, [3 * block, 0]],
    ["when the prefix is shorter than its record", {}, photo, {}, changed((part) => truncateSync(part, 2 * block)), [0]],
    ["when a byte of the prefix has changed", {}, photo, {}, changed((part) => writeFileSync(part, new Uint8Array([255]), { flag: "r+" })), [0]],
  ])("%s", async (_, first, next, answers, between, asked) => {
    const root = scratch();
    const cut = await fetched(root, wanted(cutAfter(3, first).open));
    between(root);
    const source = serving(next, answers);
    const second = await fetched(root, wanted(source.open));
    expect({ cut: outcomeOf(cut), second: outcomeOf(second), asked: source.asked, whole: isWhole(root, "photo.png", next), placed: placed(root) }).toEqual({ cut: "SourceFailed stopped", second: "ready", asked: [...asked], whole: true, placed: { names: ["photo.png"], parts: 0 } });
  });
});

test("bytes behind the last checkpoint are cut off, also when they reach beyond the end of the file", async () => {
  const root = scratch();
  await fetched(root, wanted(cutAfter(3).open));
  appendFileSync(partIn(root), new Uint8Array(photo.blocks * block));
  const rest = serving(photo);
  const second = await fetched(root, wanted(rest.open));
  expect({ second: outcomeOf(second), asked: rest.asked, whole: isWhole(root, "photo.png", photo) }).toEqual({ second: "ready", asked: [3 * block], whole: true });
});

describe("room", () => {
  const size = photo.blocks * block;

  test.each<readonly [string, number | undefined, Serving, object]>([
    ["a full volume", size - 1, {}, { _tag: "StorageFull", store: "the file store", limit: "volume" }],
    ["unknown room", undefined, {}, { _tag: "GrowthDeferred", reason: "UnknownCapacity" }],
    ["an unknown size", 100 * size, { size: undefined }, { _tag: "GrowthDeferred", reason: "UnknownPeak" }],
  ])("%s refuses before the first byte and leaves no record", async (_, available, serves, refusal) => {
    const root = scratch();
    const source = serving(photo, serves);
    const observed = await running(
      root,
      Effect.gen(function* () {
        const { files } = yield* openFiles(root, { growth: yield* growthWith(root, () => available) });
        return { error: yield* Effect.flip(files.start(wanted(source.open))), files: yield* files.list };
      }),
    );
    expect(observed.error).toMatchObject(refusal);
    expect({ files: observed.files, sent: source.sent, placed: placed(root) }).toEqual({ files: [], sent: [], placed: { names: [], parts: 0 } });
  });

  test("a volume that the store did not know at its start defers before the first byte", async () => {
    const root = scratch();
    const source = serving(photo);
    const result = await running(
      root,
      Effect.gen(function* () {
        const { files } = yield* openFiles(root, { growth: { ...(yield* growthWith(root, () => 100 * size)), poolOf: () => "volume:attached" } });
        return yield* Effect.result(files.start(wanted(source.open)));
      }),
    );
    expect(Result.isFailure(result) ? result.failure : result).toMatchObject({ _tag: "GrowthDeferred", reason: "UnknownCapacity" });
    expect({ sent: source.sent, placed: placed(root) }).toEqual({ sent: [], placed: { names: [], parts: 0 } });
  });

  test("two transfers that fit only one at a time run one after the other", async () => {
    const root = scratch();
    const observed = await running(
      root,
      Effect.gen(function* () {
        const { files } = yield* openFiles(root, { growth: yield* growthWith(root, () => size + block) });
        const gate = yield* Latch.make(false);
        const first = wanted(serving(photo, { before: () => gate.await }).open);
        const second = wanted(serving(photo).open, { source: attachment("2"), name: "second.png" });
        yield* files.start(first);
        const beside = yield* Effect.result(files.finished(second));
        yield* gate.open;
        const done = yield* Effect.result(files.finished(first));
        return [beside, done, yield* Effect.result(files.finished(second))].map(outcomeOf);
      }),
    );
    expect({ observed, names: placed(root).names }).toEqual({ observed: ["StorageFull", "ready", "ready"], names: ["photo.png", "second.png"] });
  });

  test("a volume that fills up in the middle ends without a file, and the transfer goes on once there is room", async () => {
    const root = scratch();
    let left = 2 * block + 100;
    const open = fs.open;
    const spy = spyOn(fs, "open").mockImplementation(async (...args: Parameters<typeof open>) => {
      const handle = await open(...args);
      const write: (bytes: Uint8Array, offset: number, length: number, position: number) => Promise<{ readonly bytesWritten: number }> = handle.write.bind(handle);
      const limited = async (bytes: Uint8Array, offset: number, length: number, position: number) => {
        if (left === 0) throw Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" });
        const answer = await write(bytes, offset, Math.min(left, length), position);
        left -= answer.bytesWritten;
        return answer;
      };
      return Object.assign(handle, { write: limited }) as FileHandle;
    });
    try {
      const first = await fetched(root, wanted(serving(photo).open));
      const between = placed(root);
      left = Number.MAX_SAFE_INTEGER;
      const rest = serving(photo);
      const second = await fetched(root, wanted(rest.open));
      expect({ first: Result.isFailure(first) ? first.failure : first, between, second: outcomeOf(second), asked: rest.asked, whole: isWhole(root, "photo.png", photo) }).toEqual({
        first: { _tag: "StorageFull", store: "the file store", limit: "volume" },
        between: { names: [], parts: 1 },
        second: "ready",
        asked: [2 * block],
        whole: true,
      });
    } finally {
      spy.mockRestore();
    }
  });
});

test("a call returns while the bytes are still coming, and a failed transfer keeps its prefix", async () => {
  const root = scratch();
  const observed = await running(
    root,
    Effect.gen(function* () {
      const { files } = yield* openFiles(root);
      const gate = yield* Latch.make(false);
      const request = wanted(serving(photo, { before: (index) => (index < 3 ? Effect.void : Effect.andThen(gate.await, Effect.fail(new SourceFailed({ reason: "stopped" })))) }).open);
      const begun = yield* files.start(request);
      yield* gate.open;
      const ended = yield* Effect.exit(files.finished(request));
      const rest = serving(photo);
      const reference = yield* files.finished(wanted(rest.open));
      return { begun, failed: Exit.isFailure(ended), asked: rest.asked, reference };
    }),
  );
  const described = { id: observed.begun.id, name: "photo.png", type: "image/png", size: 5 * block };
  expect(Predicate.isString(observed.begun.id)).toBe(true);
  expect(observed).toEqual({ begun: { ...described, state: "incomplete" }, failed: true, asked: [3 * block], reference: { ...described, state: "ready", sha256: digestOf(photo) } });
});

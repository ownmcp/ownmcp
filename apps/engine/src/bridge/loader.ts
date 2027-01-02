import type { Dirent } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { Data, Effect, Exit, Result, Scope } from "effect";
import type { Build } from "../version.ts";
import { lockedMembers } from "./fingerprint.ts";
import { codeOf, type Generations } from "./generation.ts";
import { type LockedBridges, type Placement, placementsOf } from "./lock.ts";

export type IncompatibleReason = "not in the lock" | "not fetched" | "archive" | "missing file" | "changed file" | "added file" | "unreadable file";

export class Incompatible extends Data.TaggedError("Incompatible")<{ readonly reason: IncompatibleReason }> {}

export type CheckedWasm = { readonly placement: string; readonly member: string; readonly bytes: Uint8Array };
export type Library = { readonly root: string; readonly wasm: readonly CheckedWasm[] };

const filesAtOnce = 16;
const archives = "archives";

export const keptArchive = ({ archive }: Pick<Placement, "archive">) => `${archives}/${archive.digest.slice("sha512:".length).slice(0, 32)}.tgz`;

const incompatible = (reason: IncompatibleReason) => new Incompatible({ reason });
const unread = (error: unknown) => incompatible(codeOf(error) === "ENOENT" ? "missing file" : "unreadable file");

const foldersAbove = (file: string) => {
  const segments = file.split("/");
  return segments.slice(1).map((_, index) => `${segments.slice(0, index + 1).join("/")}/`);
};

const kindOf = (entry: Dirent) => (entry.isFile() ? "" : entry.isDirectory() ? "/" : "|");

const entriesOf = async (root: string, folder = ""): Promise<readonly string[]> => {
  const entries = await fs.readdir(path.join(root, folder), { withFileTypes: true });
  const nested = await Promise.all(entries.map(async (entry) => {
    const name = `${folder}${entry.name}${kindOf(entry)}`;
    return entry.isDirectory() ? [name, ...(await entriesOf(root, name))] : [name];
  }));
  return nested.flat();
};

const checkedTree = (root: string, placements: readonly Placement[]): Effect.Effect<Library, Incompatible> =>
  Effect.gen(function* () {
    const found = new Set(yield* Effect.tryPromise({ try: () => entriesOf(root), catch: unread }));
    const expected = new Set<string>();
    const expect = (entry: string) => {
      const needed = [...foldersAbove(entry), entry];
      for (const each of needed) expected.add(each);
      return needed.every((each) => found.has(each)) ? Effect.void : Effect.fail(incompatible("missing file"));
    };
    const read = (entry: string) => Effect.andThen(expect(entry), Effect.tryPromise({ try: () => fs.readFile(path.join(root, entry)), catch: unread }));
    const wasm = yield* Effect.forEach(placements, (placement) =>
      Effect.gen(function* () {
        const members = lockedMembers(placement, yield* read(keptArchive(placement)));
        if (Result.isFailure(members)) return yield* incompatible("archive");
        yield* Effect.forEach(
          members.success,
          ({ path: member, type, bytes }) =>
            type === "directory"
              ? expect(`${placement.path}/${member}/`)
              : Effect.flatMap(read(`${placement.path}/${member}`), (held) => (Buffer.compare(held, bytes) === 0 ? Effect.void : Effect.fail(incompatible("changed file")))),
          { concurrency: filesAtOnce, discard: true },
        );
        return members.success.flatMap(({ path: member, bytes }) => (placement.wasm.some((locked) => locked.member === member) ? [{ placement: placement.path, member, bytes: bytes.slice() }] : []));
      }),
    );
    if (found.size !== expected.size) return yield* incompatible("added file");
    return { root, wasm: wasm.flat() };
  });

export const checkedInPlace = (generations: Generations, folder: string, placements: readonly Placement[]): Effect.Effect<Library, Incompatible> =>
  Effect.gen(function* () {
    const isInPlace = yield* Effect.mapError(generations.isInPlace(folder), ({ cause }) => unread(cause));
    return yield* isInPlace ? checkedTree(folder, placements) : Effect.fail(incompatible("missing file"));
  });

export type BridgeOptions = { readonly generations: Generations; readonly lock: LockedBridges; readonly target: Build["target"] };

export const loadLibrary = ({ generations, lock, target }: BridgeOptions, id: string): Effect.Effect<Library | undefined, Incompatible, Scope.Scope> =>
  Effect.gen(function* () {
    const placements = placementsOf(lock, id, target);
    if (placements === undefined) return yield* incompatible("not in the lock");
    if (placements.length === 0) return undefined;
    const outer = yield* Effect.scope;
    const attempt = (folder: string) =>
      Effect.gen(function* () {
        const scope = yield* Scope.fork(outer);
        yield* Scope.provide(generations.lease(folder), scope);
        return yield* Effect.onError(checkedInPlace(generations, folder, placements), () => Scope.close(scope, Exit.void));
      });
    const [selected, previous] = yield* Effect.mapError(generations.candidates(id), () => incompatible("unreadable file"));
    if (selected === undefined) return yield* incompatible("not fetched");
    if (previous === undefined) return yield* attempt(selected);
    return yield* Effect.catch(attempt(selected), (error) => Effect.mapError(attempt(previous), () => error));
  });

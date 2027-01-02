import fs from "node:fs/promises";
import path from "node:path";
import { Data, Duration, Effect, Exit } from "effect";
import { lockedMembers } from "./fingerprint.ts";
import { onDisk, type PublishStep, syncedFolder, writtenOnce } from "./generation.ts";
import { type BridgeOptions, checkedInPlace, keptArchive } from "./loader.ts";
import { npmRegistry, type Placement, placementsOf } from "./lock.ts";
import type { Member } from "./tar.ts";

export type NotFetchedReason = "not in the lock" | "registry" | "archive" | "disk";

export class NotFetched extends Data.TaggedError("NotFetched")<{ readonly reason: NotFetchedReason; readonly placement?: string; readonly cause?: unknown }> {}

export type IntakeStep = "writing" | PublishStep;

export type IntakeOptions = BridgeOptions & { readonly registry?: string; readonly at?: (step: IntakeStep) => Effect.Effect<void> };

type Proven = { readonly placement: Placement; readonly bytes: Uint8Array; readonly members: readonly Member[] };

const archivesAtOnce = 4;
const filesAtOnce = 8;
const longestFetch = Duration.minutes(5);

const received = async (address: string, size: number, signal: AbortSignal) => {
  const response = await fetch(address, { signal, redirect: "error", credentials: "omit", decompress: false });
  if (response.status !== 200) throw new Error(`The registry answers with status ${response.status}.`);
  const bytes = new Uint8Array(size);
  let length = 0;
  for await (const chunk of response.body ?? []) {
    if (length + chunk.length > size) throw new Error(`The registry sends more than ${size} bytes.`);
    bytes.set(chunk, length);
    length += chunk.length;
  }
  return bytes.subarray(0, length);
};

const proven = (registry: string, placement: Placement): Effect.Effect<Proven, NotFetched> =>
  Effect.gen(function* () {
    const refused = (reason: NotFetchedReason) => (cause: unknown) => new NotFetched({ reason, placement: placement.path, cause });
    const address = `${registry}${placement.address.slice(npmRegistry.length)}`;
    const bytes = yield* Effect.tryPromise({ try: (signal) => received(address, placement.archive.size, signal), catch: refused("registry") }).pipe(Effect.timeout(longestFetch), Effect.mapError((error) => (error._tag === "NotFetched" ? error : refused("registry")(error))));
    const members = yield* Effect.mapError(Effect.fromResult(lockedMembers(placement, bytes)), refused("archive"));
    return { placement, bytes, members };
  });

const staged = (folder: string, tree: readonly Proven[], at: Effect.Effect<void>) =>
  Effect.gen(function* () {
    const archives = new Map(tree.map(({ placement, bytes }) => [keptArchive(placement), bytes]));
    const files = tree.map(({ placement, members }) => members.filter(({ type }) => type === "file").map((member) => ({ file: path.join(folder, placement.path, member.path), bytes: member.bytes })));
    const inside = tree.flatMap(({ placement, members }) => members.filter(({ type }) => type === "directory").map((member) => path.join(folder, placement.path, member.path)));
    const kept = [...archives].map(([name, bytes]) => ({ file: path.join(folder, name), bytes }));
    for (const directory of new Set([...inside, ...[...files.flat(), ...kept].map(({ file }) => path.dirname(file))])) yield* onDisk(() => fs.mkdir(directory, { recursive: true, mode: 0o700 }));
    for (const group of [kept, ...files]) {
      yield* Effect.forEach(group, ({ file, bytes }) => onDisk(() => writtenOnce(file, bytes)), { concurrency: filesAtOnce, discard: true });
      yield* at;
    }
    const entries = yield* onDisk(() => fs.readdir(folder, { recursive: true, withFileTypes: true }));
    const directories = entries.filter((entry) => entry.isDirectory()).map((entry) => path.join(entry.parentPath, entry.name));
    yield* Effect.forEach([...directories, folder], (directory) => onDisk(() => syncedFolder(directory)), { concurrency: filesAtOnce, discard: true });
  });

export const fetchLibrary = ({ generations, lock, target, registry = npmRegistry, at = () => Effect.void }: IntakeOptions, id: string): Effect.Effect<void, NotFetched> =>
  Effect.gen(function* () {
    const placements = placementsOf(lock, id, target);
    if (placements === undefined) return yield* new NotFetched({ reason: "not in the lock" });
    if (placements.length === 0) return;
    const tree = yield* Effect.forEach(placements, (placement) => proven(registry, placement), { concurrency: archivesAtOnce });
    const folder = yield* generations.staging(id, placements);
    yield* Effect.gen(function* () {
      yield* staged(folder, tree, at("writing"));
      yield* checkedInPlace(generations, folder, placements);
      yield* generations.publish(id, folder, at);
    }).pipe(Effect.mapError((cause) => new NotFetched({ reason: "disk", cause })), Effect.onExit((exit) => (Exit.isSuccess(exit) ? Effect.void : Effect.ignore(onDisk(() => fs.rm(folder, { recursive: true, force: true }))))));
  });

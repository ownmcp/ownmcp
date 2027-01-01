import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { Data, Duration, Effect, Result, Schedule, Schema, type Scope, Semaphore } from "effect";
import { system } from "../system.ts";
import type { Placement } from "./lock.ts";

const Generation = Schema.String.check(Schema.isPattern(/^[0-9a-f]{16}$/u));
const Selection = Schema.Struct({ selected: Generation, previous: Schema.optionalKey(Generation) });
type Selection = typeof Selection.Type;
const selectionJson = Schema.fromJsonString(Selection);
const decodeSelection = Schema.decodeUnknownResult(selectionJson, { onExcessProperty: "error" });
const encodeSelection = Schema.encodeSync(selectionJson);

const selectionName = "selection.json";
const partial = ".partial";
const libraryLength = 8;
const libraryOf = (generation: string) => generation.slice(0, libraryLength);
const libraryName = (placements: readonly Placement[]) => libraryOf(createHash("sha256").update(JSON.stringify(placements.map((placement) => `${placement.path} ${placement.archive.digest}`).toSorted())).digest("hex"));
const isGeneration = (name: string): boolean => Schema.is(Generation)(name);

export type TreeState = "selected" | "previous" | "unselected" | "incomplete";
export type Tree = { readonly folder: string; readonly state: TreeState; readonly bytes: number; readonly leases: number };

export type PublishStep = "renamed" | "selected";

export const codeOf = (error: unknown) => (error instanceof Error && "code" in error ? error.code : undefined);

export const writtenOnce = async (file: string, bytes: Uint8Array | string) => {
  const handle = await fs.open(file, "wx", 0o600);
  try {
    await handle.writeFile(bytes);
    await handle.sync();
  } finally {
    await handle.close();
  }
};

export const syncedFolder = async (folder: string) => {
  if (system === "win32") return;
  const handle = await fs.open(folder, "r");
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
};

export class DiskFailed extends Data.TaggedError("DiskFailed")<{ readonly cause: unknown }> {}

export const onDisk = <A>(work: () => Promise<A>): Effect.Effect<A, DiskFailed> => Effect.uninterruptible(Effect.tryPromise({ try: work, catch: (cause) => new DiskFailed({ cause }) }));

const heldCodes: ReadonlySet<unknown> = new Set(["EACCES", "EBUSY", "EPERM"]);

const onceFree = (times: number, work: () => Promise<void>) =>
  onDisk(work).pipe(Effect.retry({ while: ({ cause }) => system === "win32" && heldCodes.has(codeOf(cause)), schedule: Schedule.spaced(Duration.millis(100)), times }));

const renamed = (from: string, to: string) => onceFree(100, () => fs.rename(from, to));

export const removedOnceFree = (folder: string) => onceFree(10, () => fs.rm(folder, { recursive: true, force: true }));

const listed = async (folder: string) => {
  try {
    return await fs.readdir(folder, { withFileTypes: true });
  } catch (error) {
    if (codeOf(error) === "ENOENT") return [];
    throw error;
  }
};

const bytesIn = async (folder: string): Promise<number> => {
  let bytes = 0;
  for (const entry of await listed(folder)) {
    const file = path.join(folder, entry.name);
    bytes += entry.isDirectory() ? await bytesIn(file) : (await fs.lstat(file)).size;
  }
  return bytes;
};

export const makeGenerations = (installation: string) => {
  const leases = new Map<string, number>();
  const publishing = Semaphore.makeUnsafe(1);
  const folderOf = (id: string) => path.join(installation, "bridges", id);
  const treeOf = (id: string, generation: string) => path.join(folderOf(id), generation);

  const selection = (id: string): Effect.Effect<Selection | undefined, DiskFailed> =>
    onDisk(() => fs.readFile(path.join(folderOf(id), selectionName), "utf8")).pipe(
      Effect.map((text) => Result.getOrElse(decodeSelection(text), () => undefined)),
      Effect.catch((error) => (codeOf(error.cause) === "ENOENT" ? Effect.succeed(undefined) : Effect.fail(error))),
    );

  const previousOf = (generation: string, before: Selection | undefined) => (before !== undefined && libraryOf(before.selected) === libraryOf(generation) ? before.previous : before?.selected);

  const select = (id: string, chosen: Selection) => {
    const file = path.join(folderOf(id), selectionName);
    return Effect.gen(function* () {
      yield* onDisk(() => fs.rm(`${file}${partial}`, { force: true }));
      yield* onDisk(() => writtenOnce(`${file}${partial}`, encodeSelection(chosen)));
      yield* renamed(`${file}${partial}`, file);
      yield* onDisk(() => syncedFolder(folderOf(id)));
    });
  };

  return {
    staging: (id: string, placements: readonly Placement[]) => Effect.sync(() => `${treeOf(id, `${libraryName(placements)}${Buffer.from(crypto.getRandomValues(new Uint8Array(4))).toString("hex")}`)}${partial}`),

    publish: (id: string, staged: string, at: (step: PublishStep) => Effect.Effect<void>): Effect.Effect<void, DiskFailed> =>
      publishing.withPermit(
        Effect.gen(function* () {
          const generation = path.basename(staged, partial);
          const previous = previousOf(generation, yield* selection(id));
          yield* renamed(staged, treeOf(id, generation));
          yield* onDisk(() => syncedFolder(folderOf(id)));
          yield* at("renamed");
          yield* select(id, { selected: generation, ...(previous === undefined ? {} : { previous }) });
          yield* at("selected");
        }),
      ),

    candidates: (id: string): Effect.Effect<readonly string[], DiskFailed> =>
      Effect.map(selection(id), (chosen) => (chosen === undefined ? [] : [chosen.selected, ...(chosen.previous === undefined ? [] : [chosen.previous])].map((generation) => treeOf(id, generation)))),

    isInPlace: (folder: string): Effect.Effect<boolean, DiskFailed> => onDisk(async () => (await fs.realpath(folder)) === path.join(await fs.realpath(installation), path.relative(installation, folder))),

    lease: (folder: string): Effect.Effect<void, never, Scope.Scope> =>
      Effect.acquireRelease(
        Effect.sync(() => void leases.set(folder, (leases.get(folder) ?? 0) + 1)),
        () =>
          Effect.sync(() => {
            const left = (leases.get(folder) ?? 1) - 1;
            if (left === 0) leases.delete(folder);
            else leases.set(folder, left);
          }),
      ),

    trees: (id: string): Effect.Effect<readonly Tree[], DiskFailed> =>
      Effect.gen(function* () {
        const chosen = yield* selection(id);
        const stateOf = (name: string): TreeState | undefined => {
          if (!isGeneration(name)) return name.endsWith(partial) && isGeneration(path.basename(name, partial)) ? "incomplete" : undefined;
          return name === chosen?.selected ? "selected" : name === chosen?.previous ? "previous" : "unselected";
        };
        const entries = yield* onDisk(() => listed(folderOf(id)));
        const found = entries.flatMap((entry) => {
          const state = entry.isDirectory() ? stateOf(entry.name) : undefined;
          return state === undefined ? [] : [{ folder: treeOf(id, entry.name), state }];
        });
        return yield* Effect.forEach(found, ({ folder, state }) =>
          Effect.map(onDisk(() => bytesIn(folder)), (bytes): Tree => ({ folder, state, bytes, leases: leases.get(folder) ?? 0 })),
        );
      }),
  };
};

export type Generations = ReturnType<typeof makeGenerations>;

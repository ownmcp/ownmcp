import { randomBytes } from "node:crypto";
import { lstatSync, readdirSync, rmSync } from "node:fs";
import path from "node:path";
import { Context, Effect, Result, Schema } from "effect";
import type { CredentialRef } from "./credential.ts";
import type { Erasure, Fence } from "./fence.ts";
import type { StoreLocked } from "./gate.ts";
import { type Handles, StoreRetired } from "./lifetime.ts";
import { copyFiles } from "./migrate.ts";
import { selectorName, stagedSelectorName } from "./rotation.ts";
import { nodeHost } from "./storage.ts";
import { partialFiles, storeFiles } from "./store.ts";

export class ClassHeld extends Schema.TaggedError<ClassHeld>()("ClassHeld", { cause: Schema.Literals(["locked", "inUse", "fileError"]) }) {}

export interface ErasedScope {
  readonly account: string;
  readonly generation: string;
}

export interface ClassEraser {
  readonly name: string;
  readonly needsChoice?: true;
  readonly erase: (scope: ErasedScope) => Effect.Effect<number, ClassHeld>;
  readonly present: (scope: ErasedScope) => Effect.Effect<boolean, ClassHeld>;
}

export type ClassOutcome = { readonly name: string } & ({ readonly _tag: "Erased"; readonly removed: number } | { readonly _tag: "Held"; readonly cause: ClassHeld["cause"] | "unknownClass" });

export const ClassErasers = Context.Reference<ReadonlyArray<ClassEraser>>("ownmcp/mirror/ClassErasers", { defaultValue: () => [] });

export interface EraseOptions {
  readonly handles: Handles;
  readonly fence: Fence;
  readonly storeOf: (account: string, generation: string) => string;
  readonly directoryOf: (account: string) => string;
  readonly removeCredential: (ref: CredentialRef) => Effect.Effect<boolean, StoreLocked>;
  readonly classes?: ReadonlyArray<ClassEraser>;
  readonly afterIntent?: (account: string) => Effect.Effect<void>;
  readonly besides?: (account: string) => Effect.Effect<() => ReadonlyArray<string>>;
}

export const ownedParts = ["store", "wal", "shm", "migrationCopy", "selector", "stagedSelector", "credential"] as const;

type Part = (typeof ownedParts)[number];

const parts: ReadonlySet<string> = new Set(ownedParts);

export const mirrorClass = "mirror";

const codeOf = (error: unknown) => (error instanceof Error && "code" in error ? error.code : undefined);

export const heldBy = (error: unknown) => {
  const code = codeOf(error);
  return new ClassHeld({ cause: code === "EBUSY" || (process.platform === "win32" && code === "EPERM") ? "inUse" : "fileError" });
};

const listed = (directory: string) => {
  try {
    return readdirSync(directory, { withFileTypes: true });
  } catch (error) {
    if (codeOf(error) === "ENOENT") return [];
    throw error;
  }
};

const tombstonesIn = (directory: string) => listed(directory).flatMap((entry) => (entry.isFile() && entry.name.includes(".reclaim-") ? [path.join(directory, entry.name)] : []));

const onDisk = (files: ReadonlyArray<string>) => files.filter((file) => lstatSync(file, { throwIfNoEntry: false }) !== undefined);

export const removedFiles = (filesOf: () => ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const files = yield* Effect.try({ try: filesOf, catch: heldBy });
    const present = yield* Effect.try({ try: () => onDisk(files), catch: heldBy });
    const removals = yield* Effect.forEach(present, (file) => Effect.result(Effect.try({ try: () => rmSync(file), catch: heldBy })));
    const directories = yield* Effect.try({ try: () => onDisk([...new Set(files.map((file) => path.dirname(file)))]), catch: heldBy });
    if (process.platform !== "win32") for (const directory of directories) yield* Effect.try({ try: () => nodeHost.syncDirectory(directory), catch: heldBy });
    return yield* Effect.fromResult(Result.map(Result.all(removals), ({ length }) => length));
  });

type Renew = (from: string, to: string) => Effect.Effect<void>;

const freshGeneration = () => randomBytes(6).toString("hex");

const totalOf = (counts: ReadonlyArray<number>) => counts.reduce((total, removed) => total + removed, 0);

export const makeEraser = (options: EraseOptions) => {
  const { handles, fence, storeOf, directoryOf } = options;
  const afterIntent = options.afterIntent ?? (() => Effect.void);

  const removedKey = (account: string, generation: string) =>
    Effect.mapBoth(options.removeCredential({ purpose: "mirror", account, generation }), { onSuccess: (removed) => (removed ? 1 : 0), onFailure: () => new ClassHeld({ cause: "locked" }) });

  const filesOf = (account: string, generation: string, part: Exclude<Part, "credential">): ReadonlyArray<string> => {
    if (part === "selector") return [path.join(directoryOf(account), selectorName)];
    if (part === "stagedSelector") return [path.join(directoryOf(account), stagedSelectorName)];
    if (part === "migrationCopy") return copyFiles(storeOf(account, generation));
    return [storeFiles(storeOf(account, generation))[part]];
  };

  const partOf = (part: Part) => ({
    name: part,
    erase: ({ account, generation }: ErasedScope) => (part === "credential" ? removedKey(account, generation) : removedFiles(() => filesOf(account, generation, part))),
  });

  const generationsOf = ({ account, generation }: ErasedScope) =>
    Effect.try({ try: () => [...new Set([generation, ...listed(directoryOf(account)).flatMap((entry) => (entry.isDirectory() ? [entry.name] : []))])], catch: heldBy });

  const storedFiles = (store: string) => [...Object.values(storeFiles(store)), `${store}-journal`, ...partialFiles(store), ...copyFiles(store), ...tombstonesIn(path.dirname(store))];

  const mirrorFiles = (account: string, generations: ReadonlyArray<string>) => {
    const directory = directoryOf(account);
    return [
      path.join(directory, selectorName),
      path.join(directory, stagedSelectorName),
      ...tombstonesIn(directory).filter((file) => path.basename(file).startsWith(stagedSelectorName)),
      ...generations.flatMap((generation) => storedFiles(storeOf(account, generation))),
    ];
  };

  const storesOf = (scope: ErasedScope) =>
    Effect.map(Effect.orDie(Effect.all([fence.removals, fence.lifetimes])), ([removals, lifetimes]): ReadonlyArray<ErasedScope> => [
      scope,
      ...removals.flatMap(({ account, store, generation }) => (account !== scope.account || store === null || generation === null || lifetimes.some((held) => held.account === store) ? [] : [{ account: store, generation }])),
    ]);

  const erasedStore = (scope: ErasedScope) =>
    Effect.gen(function* () {
      const listing = yield* Effect.result(generationsOf(scope));
      const generations = Result.getOrElse(listing, () => [scope.generation]);
      const files = yield* Effect.result(removedFiles(() => mirrorFiles(scope.account, generations)));
      const keys = yield* Effect.forEach(generations, (generation) => Effect.result(removedKey(scope.account, generation)));
      yield* Effect.fromResult(listing);
      return totalOf(yield* Effect.fromResult(Result.all([files, ...keys])));
    });

  const mirror: ClassEraser = {
    name: mirrorClass,
    erase: (scope) =>
      Effect.gen(function* () {
        const stores = yield* Effect.forEach(yield* storesOf(scope), (store) => Effect.result(erasedStore(store)));
        const besides = yield* Effect.result(removedFiles(options.besides === undefined ? () => [] : yield* options.besides(scope.account)));
        return totalOf(yield* Effect.fromResult(Result.all([...stores, besides])));
      }),
    present: (scope) =>
      Effect.gen(function* () {
        const stores = yield* Effect.forEach(yield* storesOf(scope), (store) => Effect.map(generationsOf(store), (generations) => [store.account, generations] as const));
        return yield* Effect.try({ try: () => onDisk(stores.flatMap(([account, generations]) => mirrorFiles(account, generations))).length > 0, catch: heldBy });
      }),
  };

  const known: ReadonlyArray<ClassEraser> = [mirror, ...(options.classes ?? [])];

  const classes: ReadonlyMap<string, Pick<ClassEraser, "erase">> = new Map([...ownedParts.map(partOf), ...known].map((eraser) => [eraser.name, eraser] as const));

  const outcomeOf = (name: string, scope: ErasedScope): Effect.Effect<ClassOutcome> => {
    const eraser = classes.get(name);
    if (eraser === undefined) return Effect.succeed({ name, _tag: "Held", cause: "unknownClass" });
    return Effect.match(eraser.erase(scope), { onSuccess: (removed): ClassOutcome => ({ name, _tag: "Erased", removed }), onFailure: ({ cause }): ClassOutcome => ({ name, _tag: "Held", cause }) });
  };

  const erasedAll = ({ account, generation, selection }: Erasure, renew: Renew) =>
    Effect.gen(function* () {
      const outcomes: Array<ClassOutcome> = [];
      for (const name of selection) {
        const before = parts.has(name) ? outcomes.find((outcome) => outcome._tag === "Held" && parts.has(outcome.name)) : undefined;
        outcomes.push(before === undefined ? yield* outcomeOf(name, { account, generation }) : { ...before, name });
      }
      if (outcomes.some(({ _tag }) => _tag === "Held")) return outcomes;
      const removed = outcomes.reduce((total, outcome) => total + (outcome._tag === "Erased" ? outcome.removed : 0), 0);
      const next = selection.some((name) => name === mirrorClass || parts.has(name)) ? freshGeneration() : generation;
      yield* Effect.ignore(Effect.uninterruptible(Effect.andThen(fence.erased(account, generation, removed, next), renew(generation, next))));
      return outcomes;
    });

  const completed = <E>(account: string, release: Effect.Effect<void>, renew: Renew, durable: Effect.Effect<Erasure | undefined, E>) =>
    Effect.flatMap(
      Effect.uninterruptible(Effect.flatMap(durable, (row) => (row === undefined || row.removed !== null ? Effect.succeed(undefined) : Effect.as(Effect.andThen(afterIntent(account), release), row)))),
      (row) => (row === undefined ? Effect.succeed([]) : erasedAll(row, renew)),
    );

  const rotating = (account: string) => Effect.map(Effect.orDie(fence.rotations), (rows) => rows.some((row) => row.account === account));

  const generationOf = (account: string) => Effect.map(Effect.orDie(fence.lifetimes), (rows) => rows.find((row) => row.account === account)?.generation ?? freshGeneration());

  const erase = (account: string, selection: ReadonlyArray<string>, without: ReadonlyArray<string> = []) =>
    handles.exclusive(account, (release, _reopen, _settle, renew) =>
      Effect.gen(function* () {
        if (yield* rotating(account)) return yield* new StoreRetired({ account, reason: "Disconnected" });
        const generation = yield* generationOf(account);
        return yield* completed(account, release, renew, fence.intended(account, generation, selection, without));
      }),
    );

  const left = (account: string) =>
    Effect.gen(function* () {
      const scope = { account, generation: yield* generationOf(account) };
      const found = yield* Effect.filter(known, ({ present }) => Effect.orElseSucceed(present(scope), () => true));
      return found.map(({ name }) => name);
    });

  const recovered = Effect.flatMap(fence.pending, (pending) =>
    Effect.forEach(pending, ({ account, generation }) => handles.exclusive(account, (release, _reopen, _settle, renew) => completed(account, release, renew, fence.erasure(account, generation)))),
  );

  return { erase, left, recovered, names: known.flatMap(({ name, needsChoice }) => (needsChoice === true ? [] : [name])) };
};

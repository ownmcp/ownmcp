import { randomInt } from "node:crypto";
import { type BigIntStats, constants, existsSync, linkSync, mkdirSync, readdirSync, realpathSync, rmdirSync, statSync } from "node:fs";
import path from "node:path";
import type { FileReference } from "@ownmcp.dev/contracts/file";
import { ClassHeld, removedFiles } from "@ownmcp.dev/mirror/erase";
import type { Fence, FileRow, FileSource } from "@ownmcp.dev/mirror/fence";
import { type Host, nodeHost } from "@ownmcp.dev/mirror/storage";
import { type Growth, volumeGrowth } from "@ownmcp.dev/mirror/storage-authority";
import { syncedDirectory } from "@ownmcp.dev/mirror/store";
import { Clock, Deferred, Duration, Effect, Fiber, Stream } from "effect";
import { mirrorLayout } from "../mirror-layout.ts";
import { isAbsent } from "../staged-file.ts";
import { numbered, safeName, storedType } from "./names.ts";
import { bytesOf, type Download, emptied, FileIoFailed, FileRefused, type FileRequest, hashed, io, ioFailed, OffsetRefused, opened, saved, type Step, transferred, type TransferFailure } from "./transfer.ts";

const parts = ".parts";

const idForm = /^[0-9a-z]{20}$/u;

const alphabet = "0123456789abcdefghijklmnopqrstuvwxyz";

const freshId = () => Array.from({ length: 20 }, () => alphabet[randomInt(alphabet.length)]).join("");

const checkpointBytes = 8 * 1024 * 1024;

const keptFor = Duration.toMillis("7 days");

const privateFolder = { recursive: true, mode: 0o700 } as const;

const mediaIn = (installation: string) => {
  const { media } = mirrorLayout(installation);
  try {
    mkdirSync(media, privateFolder);
    return statSync(media).isDirectory() ? [media] : [];
  } catch {
    return [];
  }
};

export const installationGrowth = (installation: string) => Effect.suspend(() => volumeGrowth([...mediaIn(installation), installation]));

export const holdsFiles = (media: string) => {
  try {
    return readdirSync(media).some((account) => existsSync(path.join(media, account, parts)));
  } catch {
    return false;
  }
};

export type SourceState = "normal" | "protected" | "unknown";

export interface FilesOptions {
  readonly media: string;
  readonly fence: Pick<Fence, "files" | "fileAdded" | "fileSaved" | "fileGone">;
  readonly growth: Growth;
  readonly stateOf: (account: string, source: FileSource) => Effect.Effect<SourceState>;
  readonly step?: number;
  readonly at?: (step: Step) => Effect.Effect<void>;
  readonly host?: Pick<Host, "lstat">;
}

export interface Upload extends Pick<FileRequest, "account" | "generation" | "name" | "type">, Pick<Download, "sha256"> {
  readonly principal: string;
  readonly upload: string;
  readonly offset: number;
  readonly size: number;
}

export type Standing = "incomplete" | "verified" | "unverified" | "missing" | "held" | "unavailable";

export interface ListedFile extends Pick<FileRow, "account" | "source" | "class"> {
  readonly reference: FileReference;
  readonly standing: Standing;
  readonly path: string | undefined;
}

export interface Range {
  readonly start: number;
  readonly end: number;
}

type Facts = Pick<FileRow, "inode" | "modified" | "size">;

interface Running {
  readonly account: string;
  readonly begun: Deferred.Deferred<FileReference, TransferFailure>;
  readonly ended: Deferred.Deferred<FileReference, TransferFailure>;
  readonly fiber: Fiber.Fiber<unknown, unknown>;
}

const factsOf = ({ ino, mtimeNs, size }: BigIntStats): Facts => ({ inode: String(ino), modified: String(mtimeNs), size: Number(size) });

const isSame = (left: Facts, right: Facts) => left.inode === right.inode && left.modified === right.modified && left.size === right.size;

const referenceOf = ({ id, path: file, type, size, state, sha256 }: FileRow): FileReference => {
  const described = { id, name: path.basename(file), type, size };
  return state === "ready" ? { ...described, state, sha256 } : { ...described, state: "incomplete" };
};

const keyOf = (account: string, source: FileSource) => JSON.stringify([account, ...Object.entries(source).toSorted(([left], [right]) => left.localeCompare(right))]);

const makePlaces = (media: string, lstat: Host["lstat"]) => {
  const statOf = (file: string) => {
    try {
      return lstat(file);
    } catch (error) {
      if (isAbsent(error)) return undefined;
      throw error;
    }
  };

  const resolved = () => {
    try {
      return realpathSync(media);
    } catch {
      return undefined;
    }
  };
  const root = resolved();

  const isReal = (folder: string) => {
    const stats = statOf(folder);
    if (stats !== undefined && !stats.isDirectory()) throw new FileRefused({ reason: "held" });
    return stats !== undefined;
  };

  const rootFolder = () => {
    if (root === undefined || statOf(root)?.isDirectory() !== true) throw new FileRefused({ reason: "unavailable" });
    return root;
  };

  const folderOf = (account: string) => {
    const folder = path.join(rootFolder(), account);
    if (path.dirname(folder) !== root || path.basename(folder) !== account) throw new FileRefused({ reason: "held" });
    if (!isReal(folder)) return undefined;
    isReal(path.join(folder, parts));
    return folder;
  };

  const madeFor = (account: string) => {
    const known = folderOf(account);
    const folder = path.join(rootFolder(), account);
    for (const wanted of known === undefined ? [folder, path.join(folder, parts)] : [path.join(folder, parts)]) if (mkdirSync(wanted, privateFolder) !== undefined) syncedDirectory(path.dirname(wanted));
    folderOf(account);
    return folder;
  };

  const factsAt = (folder: string, file: string): Facts | undefined => {
    const whole = path.join(folder, file);
    const parent = path.dirname(whole);
    if (!whole.startsWith(`${folder}${path.sep}`) || statOf(parent) === undefined || realpathSync(parent) !== parent) return undefined;
    const stats = statOf(whole);
    return stats?.isFile() === true && stats.dev === statOf(folder)?.dev ? factsOf(stats) : undefined;
  };

  const filesIn = (folder: string, below = ""): ReadonlyArray<string> =>
    readdirSync(path.join(folder, below)).flatMap((name) => {
      const file = path.join(below, name);
      if (file === parts) return [];
      const stats = statOf(path.join(folder, file));
      if (stats?.isDirectory() === true) return filesIn(folder, file);
      return stats?.isFile() === true ? [file] : [];
    });

  const partsIn = (folder: string) => {
    const own = path.join(folder, parts);
    return isReal(own) ? readdirSync(own).filter((name) => idForm.test(name) && statOf(path.join(own, name))?.isFile() === true) : [];
  };

  const partOf = (folder: string, id: string) => path.join(folder, parts, id);

  const allParts = () =>
    readdirSync(rootFolder()).flatMap((account) => {
      try {
        const folder = folderOf(account);
        return folder === undefined ? [] : partsIn(folder).map((id) => ({ id, file: partOf(folder, id) }));
      } catch {
        return [];
      }
    });

  const freeName = (folder: string, name: string) => {
    for (let number = 1; ; number++) {
      const free = numbered(name, number);
      if (statOf(path.join(folder, free)) === undefined) return free;
    }
  };

  return { folderOf, madeFor, factsAt, filesIn, partsIn, allParts, freeName, partOf };
};

export const makeFiles = (options: FilesOptions) =>
  Effect.gen(function* () {
    const { fence, growth, step = checkpointBytes, at = () => Effect.void } = options;
    const scope = yield* Effect.scope;
    const places = makePlaces(options.media, (options.host ?? nodeHost).lstat);
    const busy = new Map<string, Deferred.Deferred<void>>();
    const running = new Map<string, Running>();
    const ending = new Set<string>();

    const alone = <A, E, R>(key: string, work: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
      Effect.uninterruptibleMask((restore) =>
        Effect.suspend(() => {
          const held = busy.get(key);
          if (held !== undefined) return restore(Effect.andThen(Deferred.await(held), alone(key, work)));
          const free = Deferred.makeUnsafe<void>();
          busy.set(key, free);
          return Effect.ensuring(
            restore(work),
            Effect.suspend(() => {
              busy.delete(key);
              return Deferred.succeed(free, undefined);
            }),
          );
        }),
      );

    const stateOf = ({ account, source }: Pick<FileRow, "account" | "source">) => (source._tag === "Upload" ? Effect.succeed<SourceState>("normal") : options.stateOf(account, source));

    const recordOf = (id: string) => Effect.map(fence.files, (rows) => rows.find((row) => row.id === id));

    const foundFor = (row: FileRow, rows: ReadonlyArray<FileRow>) => {
      const folder = places.folderOf(row.account);
      if (folder === undefined) return undefined;
      const foundAt = (file: string) => ({ path: file, file: path.join(folder, file), facts: () => places.factsAt(folder, file) });
      const isOwn = (facts: Facts | undefined) => facts !== undefined && isSame(facts, row);
      const isFree = (facts: Facts | undefined) => facts !== undefined && !rows.some((other) => other.id !== row.id && other.account === row.account && isSame(facts, other));
      const there = foundAt(row.path);
      if (isOwn(there.facts())) return { ...there, standing: "verified" as const };
      const moved = places.filesIn(folder).map(foundAt).find(({ facts }) => isOwn(facts()) && isFree(facts()));
      if (moved !== undefined) return { ...moved, standing: "unverified" as const };
      return isFree(there.facts()) ? { ...there, standing: "unverified" as const } : undefined;
    };

    const standingOf = (row: FileRow, rows: ReadonlyArray<FileRow>): Pick<ListedFile, "standing" | "path"> => {
      try {
        const found = foundFor(row, rows);
        if (row.state !== "ready") return { standing: "incomplete", path: undefined };
        return { standing: found?.standing ?? "missing", path: found?.path };
      } catch (error) {
        return { standing: error instanceof FileRefused && error.reason === "held" ? "held" : "unavailable", path: undefined };
      }
    };

    const withdrawn = (row: FileRow) =>
      Effect.gen(function* () {
        const rows = yield* fence.files;
        const own = yield* io(() => {
          const folder = places.folderOf(row.account);
          if (folder === undefined) return [];
          const found = row.state === "incomplete" ? undefined : foundFor(row, rows);
          const facts = found?.facts();
          const isOwn = facts !== undefined && isSame(facts, row);
          return [...(found !== undefined && isOwn ? [found.file] : []), ...(places.partsIn(folder).includes(row.id) ? [places.partOf(folder, row.id)] : [])];
        });
        const removed = yield* removedFiles(() => own);
        yield* fence.fileGone(row.id);
        return removed;
      });

    const linked = (folder: string, row: FileRow) => {
      const there = places.factsAt(folder, row.path);
      const part = places.factsAt(folder, path.join(parts, row.id));
      if (part === undefined || (there !== undefined && isSame(there, row))) return "done";
      if (!isSame(part, row)) return "changed";
      try {
        linkSync(places.partOf(folder, row.id), path.join(folder, row.path));
        return "done";
      } catch (error) {
        if (error instanceof Error && "code" in error && error.code === "EEXIST") return "taken";
        throw error;
      }
    };

    const published = (row: FileRow) =>
      Effect.uninterruptible(
        Effect.gen(function* () {
          const folder = yield* io(() => places.madeFor(row.account));
          const part = places.partOf(folder, row.id);
          let current = row;
          for (let outcome = yield* io(() => linked(folder, current)); outcome !== "done"; outcome = yield* io(() => linked(folder, current))) {
            if (outcome === "changed") return yield* Effect.flatMap(emptied(part, current), (empty) => saved(fence, empty));
            current = yield* saved(fence, { ...current, path: yield* io(() => places.freeName(folder, current.path)) });
          }
          yield* at("linked");
          yield* io(() => syncedDirectory(folder));
          yield* at("listed");
          yield* removedFiles(() => [part]);
          yield* at("parted");
          const ready = yield* saved(fence, { ...current, state: "ready" });
          yield* at("ready");
          return ready;
        }),
      );

    const completed = (row: FileRow) =>
      Effect.gen(function* () {
        const state = yield* stateOf(row);
        if (state === "protected") {
          yield* withdrawn(row);
          return yield* new FileRefused({ reason: "protected" });
        }
        const publishing = yield* io((): FileRow => {
          const folder = places.madeFor(row.account);
          const facts = places.factsAt(folder, path.join(parts, row.id));
          if (facts === undefined || facts.size !== row.size) throw new FileIoFailed({ code: "changed" });
          return { ...row, ...facts, state: "publishing", path: places.freeName(folder, row.path) };
        });
        yield* saved(fence, publishing);
        yield* at("publishing");
        return state === "normal" ? yield* published(publishing) : yield* new FileRefused({ reason: "stateUnknown" });
      });

    const checked = (row: FileRow) =>
      Effect.gen(function* () {
        const rows = yield* fence.files;
        const found = yield* io(() => foundFor(row, rows));
        if (found?.standing !== "unverified") return found?.standing ?? "missing";
        const before = yield* io(found.facts);
        const sha256 = yield* Effect.scoped(Effect.flatMap(opened(found.file, constants.O_RDONLY), (handle) => io(async () => (await hashed(handle, Number.MAX_SAFE_INTEGER)).digest("hex"))));
        const after = yield* io(found.facts);
        if (before === undefined || after === undefined || !isSame(before, after) || sha256 !== row.sha256) return "unverified";
        yield* saved(fence, { ...row, ...after, path: found.path });
        return "verified";
      });

    const transfer = (request: FileRequest, name: string, type: string, begun: (row: FileRow) => Effect.Effect<void>): Effect.Effect<FileRow, TransferFailure> =>
      Effect.gen(function* () {
        const { account, source } = request;
        const key = keyOf(account, source);
        const own = Effect.map(fence.files, (rows) => rows.filter((row) => keyOf(row.account, row.source) === key));
        const state = yield* stateOf(request);
        if (state === "protected") {
          yield* Effect.forEach(yield* own, withdrawn, { discard: true });
          return yield* new FileRefused({ reason: "protected" });
        }
        const folder = yield* io(() => places.madeFor(account));
        if (state === "normal") yield* Effect.forEach((yield* own).filter((row) => row.state === "publishing"), published, { discard: true });
        const rows = yield* own;
        for (const row of rows.filter((held) => held.state === "ready")) {
          const standing = yield* checked(row);
          if (standing === "verified") return (yield* recordOf(row.id)) ?? row;
          if (standing === "missing") yield* fence.fileGone(row.id);
        }
        if (state === "unknown") return yield* new FileRefused({ reason: "stateUnknown" });
        const held = rows.find((row) => row.state === "incomplete");
        const wanted = { id: held?.id ?? freshId(), path: name, type };
        const row = yield* Effect.scoped(transferred({ fence, growth, step, at }, request, wanted, held, places.partOf(folder, wanted.id), begun));
        return row.committed === row.size ? yield* completed(row) : row;
      });

    const entered = (request: FileRequest) => {
      const media = storedType(request.type);
      if (media === undefined) return Effect.fail(new FileRefused({ reason: "type" }));
      if (ending.has(request.account)) return Effect.fail(new FileRefused({ reason: "held" }));
      const key = keyOf(request.account, request.source);
      return Effect.uninterruptible(
        Effect.gen(function* () {
          const begun = Deferred.makeUnsafe<FileReference, TransferFailure>();
          const ended = Deferred.makeUnsafe<FileReference, TransferFailure>();
          const work = Effect.map(alone(key, transfer(request, safeName(request.name, media.extension), media.type, (row) => Effect.asVoid(Deferred.succeed(begun, referenceOf(row))))), referenceOf);
          const fiber = yield* Effect.forkIn(
            Effect.uninterruptibleMask((restore) =>
              Effect.onExit(restore(work), (exit) =>
                Effect.suspend(() => {
                  running.delete(key);
                  return Effect.andThen(Deferred.done(begun, exit), Deferred.done(ended, exit));
                }),
              ),
            ),
            scope,
          );
          const entry: Running = { account: request.account, begun, ended, fiber };
          running.set(key, entry);
          return entry;
        }),
      );
    };

    const joined = (request: FileRequest) => Effect.suspend((): Effect.Effect<Running, FileRefused> => {
      const held = running.get(keyOf(request.account, request.source));
      return held === undefined ? entered(request) : Effect.succeed(held);
    });

    const start = (request: FileRequest) => Effect.flatMap(joined(request), ({ begun }) => Deferred.await(begun));

    const finished = (request: FileRequest) => Effect.flatMap(joined(request), ({ ended }) => Deferred.await(ended));

    const receive = ({ principal, upload, offset, size, sha256, ...asked }: Upload, content: Download["content"]): Effect.Effect<FileReference, TransferFailure> => {
      const source: FileSource = { _tag: "Upload", principal, upload };
      const open: FileRequest["open"] = (resume) => {
        const committed = resume?.from ?? 0;
        return offset === committed ? Effect.succeed({ from: offset, version: upload, size, ...(sha256 === undefined ? {} : { sha256 }), content }) : Effect.fail(new OffsetRefused({ committed }));
      };
      const taken: Effect.Effect<FileReference, TransferFailure> = Effect.suspend(() => {
        const held = running.get(keyOf(asked.account, source));
        if (held !== undefined) return Effect.andThen(Effect.exit(Deferred.await(held.ended)), taken);
        return Effect.uninterruptibleMask((restore) => Effect.flatMap(entered({ ...asked, source, open }), ({ ended, fiber }) => Effect.onInterrupt(restore(Deferred.await(ended)), () => Fiber.interrupt(fiber))));
      });
      return taken;
    };

    const list = Effect.flatMap(fence.files, (rows) =>
      Effect.sync(() =>
        rows.map((row): ListedFile => {
          const { account, source, class: listing } = row;
          return { account, source, class: listing, reference: referenceOf(row), ...standingOf(row, rows) };
        }),
      ),
    );

    const read = (id: string, range: Range = { start: 0, end: Number.MAX_SAFE_INTEGER }) =>
      Effect.gen(function* () {
        const rows = yield* fence.files;
        const row = rows.find((held) => held.id === id);
        if (row === undefined) return yield* new FileRefused({ reason: "missing" });
        if (row.state !== "ready") return yield* new FileRefused({ reason: "notReady" });
        const found = yield* io(() => foundFor(row, rows));
        if (found === undefined) return yield* new FileRefused({ reason: "missing" });
        const handle = yield* opened(found.file, constants.O_RDONLY);
        const facts = factsOf(yield* io(() => handle.stat({ bigint: true })));
        if (!isSame(facts, row)) return yield* new FileRefused({ reason: "changed" });
        const content = Stream.fromAsyncIterable(bytesOf(handle, Math.max(0, range.start), Math.min(row.size, range.end)), ioFailed);
        return { verified: found.standing === "verified", size: row.size, type: row.type, content };
      });

    const check = (id: string) =>
      Effect.gen(function* () {
        const known = yield* recordOf(id);
        if (known === undefined) return yield* new FileRefused({ reason: "missing" });
        const work = Effect.flatMap(recordOf(id), (row) => (row === undefined ? Effect.fail(new FileRefused({ reason: "missing" })) : row.state === "ready" ? checked(row) : Effect.fail(new FileRefused({ reason: "notReady" }))));
        return yield* alone(keyOf(known.account, known.source), work);
      });

    const isBusy = (row: FileRow) => busy.has(keyOf(row.account, row.source));

    const alsoAlone = <A, E, R>(row: FileRow, work: (row: FileRow) => Effect.Effect<A, E, R>) => alone(keyOf(row.account, row.source), Effect.flatMap(recordOf(row.id), (now) => (now === undefined ? Effect.succeed(undefined) : work(now))));

    const reclaim = Effect.gen(function* () {
      const reclaimed: Array<string> = [];
      for (const row of yield* fence.files) {
        if (row.class !== "cache" || row.state !== "ready" || isBusy(row)) continue;
        yield* alsoAlone(row, (now) =>
          Effect.gen(function* () {
            const rows = yield* fence.files;
            if (now.state !== "ready" || standingOf(now, rows).standing !== "verified") return;
            yield* withdrawn(now);
            reclaimed.push(now.id);
          }),
        );
      }
      return reclaimed;
    });

    const cleaned = (row: FileRow) =>
      Effect.gen(function* () {
        if (row.state === "ready") return;
        const isOld = row.progressed + keptFor <= (yield* Clock.currentTimeMillis);
        if (row.state === "incomplete") return isOld ? yield* Effect.asVoid(withdrawn(row)) : undefined;
        const state = yield* stateOf(row);
        const isDone = state === "normal" && (yield* Effect.isSuccess(published(row)));
        if (!isDone && (isOld || state === "protected")) yield* withdrawn(row);
      });

    const pass = Effect.gen(function* () {
      const left = yield* io(places.allParts);
      const rows = yield* fence.files;
      const isKept = (id: string) => rows.some((row) => row.id === id && row.state !== "ready");
      yield* Effect.ignore(removedFiles(() => left.flatMap(({ id, file }) => (isKept(id) ? [] : [file]))));
      for (const row of rows) if (!isBusy(row)) yield* Effect.exit(alsoAlone(row, cleaned));
    });

    const recover = Effect.andThen(Effect.exit(pass), Effect.asVoid(Effect.forkIn(Effect.forever(Effect.andThen(Effect.sleep("1 hour"), Effect.exit(pass))), scope)));

    const erase = (account: string) =>
      Effect.gen(function* () {
        ending.add(account);
        yield* Fiber.interruptAll([...running.values()].flatMap((entry) => (entry.account === account ? [entry.fiber] : [])));
        const rows = (yield* fence.files).filter((row) => row.account === account);
        const folder = yield* io(() => places.folderOf(account)).pipe(Effect.catchTag("FileRefused", (refused) => (refused.reason === "unavailable" && rows.length === 0 ? Effect.succeed(undefined) : Effect.fail(refused))));
        let removed = 0;
        for (const row of rows) removed += (yield* alsoAlone(row, withdrawn)) ?? 0;
        if (folder === undefined) return removed;
        removed += yield* removedFiles(() => places.partsIn(folder).map((id) => places.partOf(folder, id)));
        yield* Effect.ignore(Effect.try(() => rmdirSync(path.join(folder, parts))));
        yield* Effect.ignore(Effect.try(() => rmdirSync(folder)));
        return removed;
      }).pipe(
        Effect.mapError((error) => (error instanceof ClassHeld ? error : new ClassHeld({ cause: "fileError" }))),
        Effect.ensuring(Effect.sync(() => ending.delete(account))),
      );

    return { start, finished, receive, list, read, check, reclaim, recover, erase };
  });

export type Files = Effect.Success<ReturnType<typeof makeFiles>>;

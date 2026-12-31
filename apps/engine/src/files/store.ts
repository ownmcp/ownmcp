import { randomInt } from "node:crypto";
import { accessSync, type BigIntStats, constants, existsSync, linkSync, lstatSync, mkdirSync, readdirSync, realpathSync, rmdirSync, statSync, unlinkSync } from "node:fs";
import path from "node:path";
import type { FileReference } from "@ownmcp.dev/contracts/file";
import { ClassHeld, heldBy, removedFiles } from "@ownmcp.dev/mirror/erase";
import type { Fence, FileRow, FileSource } from "@ownmcp.dev/mirror/fence";
import { type Host, nodeHost } from "@ownmcp.dev/mirror/storage";
import { type Growth, volumeGrowth } from "@ownmcp.dev/mirror/storage-authority";
import { syncedDirectory } from "@ownmcp.dev/mirror/store";
import { Clock, Deferred, Duration, Effect, Fiber, Result, Schema, Stream } from "effect";
import { mirrorLayout } from "../mirror-layout.ts";
import { isAbsent } from "../staged-file.ts";
import { numbered, safeName, storedType } from "./names.ts";
import { bytesOf, type Download, emptyDigest, FileIoFailed, FileRefused, type FileRequest, hashed, io, ioFailed, OffsetRefused, opened, saved, type Step, transferred, type TransferFailure } from "./transfer.ts";

const parts = ".parts";

const idForm = /^[0-9a-z]{20}$/u;

const alphabet = "0123456789abcdefghijklmnopqrstuvwxyz";

const madeBySystem: ReadonlySet<string> = new Set([".DS_Store", "Thumbs.db", "desktop.ini"]);

const freshId = () => Array.from({ length: 20 }, () => alphabet[randomInt(alphabet.length)]).join("");

const checkpointBytes = 8 * 1024 * 1024;

const keptFor = Duration.toMillis("7 days");

type Place = string | Buffer;

const within = (folder: Place, name: Buffer): Place => {
  const text = name.toString();
  if (typeof folder === "string" && Buffer.from(text).equals(name)) return path.join(folder, text);
  return Buffer.concat([Buffer.from(folder), Buffer.from(path.sep), name]);
};

const namesIn = (folder: Place): ReadonlyArray<Buffer> => (process.platform === "win32" && typeof folder === "string" ? readdirSync(folder).map((name) => Buffer.from(name)) : readdirSync(folder, { encoding: "buffer" }));

const isItself = (folder: Place) => (typeof folder === "string" ? realpathSync(folder) === folder : realpathSync(folder, { encoding: "buffer" }).equals(folder));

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
  readonly link?: typeof linkSync;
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

export interface Total {
  readonly files: number;
  readonly bytes: number;
}

export interface Abandoned extends Total {
  readonly folder: string;
}

export interface Survey extends Abandoned {
  readonly state: "there" | "gone" | "refused";
  readonly others: "none" | "some" | "unknown";
}

export class FilesHeld extends Schema.TaggedError<FilesHeld>()("FilesHeld", {
  cause: ClassHeld.fields.cause,
  open: Schema.TaggedUnion({ Folder: { folder: Schema.String }, Files: { first: Schema.String } }),
  files: Schema.Number,
  bytes: Schema.Number,
}) {}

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

const factsKey = (account: string, { inode, modified, size }: Facts) => JSON.stringify([account, inode, modified, size]);

const holdsBytes = (row: FileRow) => row.state !== "incomplete" || row.sha256 !== emptyDigest;

const totalOf = (rows: ReadonlyArray<FileRow>): Total => ({ files: rows.filter(holdsBytes).length, bytes: rows.reduce((bytes, { committed }) => bytes + committed, 0) });

const isStated = (row: FileRow, { size = row.size, sha256 = row.sha256 }: NonNullable<FileRequest["stated"]>) => size === row.size && sha256.toLowerCase() === row.sha256;

const codeOf = (error: unknown) => (error instanceof Error && "code" in error ? error.code : undefined);

const withoutLinks: ReadonlySet<unknown> = new Set(["EIO", "EPERM", "ENOTSUP", "EOPNOTSUPP", "ENOSYS"]);

const referenceOf = ({ id, path: file, type, size, state, sha256 }: FileRow): FileReference => {
  const described = { id, name: path.basename(file), type, size };
  return state === "ready" ? { ...described, state, sha256 } : { ...described, state: "incomplete" };
};

const keyOf = (account: string, source: FileSource) => JSON.stringify([account, ...Object.entries(source).toSorted(([left], [right]) => left.localeCompare(right))]);

type Identity = Pick<BigIntStats, "dev" | "ino" | "birthtimeNs">;

interface Seen {
  readonly media: Identity;
  readonly born: bigint | undefined;
}

const isOneDisk = (left: Identity, right: Identity, hasOneDevice = left.dev === right.dev) => hasOneDevice && left.ino === right.ino && left.birthtimeNs === right.birthtimeNs;

const makePlaces = (media: string, lstat: Host["lstat"], seen: Map<string, Seen>) => {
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

  const isReadable = (folder: string) => {
    try {
      accessSync(folder, constants.R_OK | constants.X_OK);
      return true;
    } catch {
      return false;
    }
  };

  const rootFolder = () => {
    if (root === undefined || statOf(root)?.isDirectory() !== true || !isReadable(root)) throw new FileRefused({ reason: "unavailable" });
    return root;
  };

  const home = () => {
    const stats = statOf(rootFolder());
    if (stats === undefined) throw new FileRefused({ reason: "unavailable" });
    return stats;
  };

  const folderOf = (account: string) => {
    const folder = path.join(rootFolder(), account);
    if (path.dirname(folder) !== root || path.basename(folder) !== account) throw new FileRefused({ reason: "held" });
    if (!isReal(folder)) return undefined;
    const { dev, ino, birthtimeNs } = home();
    if (!seen.has(account)) seen.set(account, { media: { dev, ino, birthtimeNs }, born: statOf(folder)?.birthtimeNs });
    isReal(path.join(folder, parts));
    return folder;
  };

  const existing = (account: string) => {
    const folder = folderOf(account);
    if (folder === undefined) throw new FileRefused({ reason: "unavailable" });
    return folder;
  };

  const madeFor = (account: string) => {
    const known = folderOf(account);
    const folder = path.join(rootFolder(), account);
    for (const wanted of known === undefined ? [folder, path.join(folder, parts)] : [path.join(folder, parts)]) if (mkdirSync(wanted, privateFolder) !== undefined) syncedDirectory(path.dirname(wanted));
    const before = seen.get(account);
    if (known === undefined && before !== undefined && isOneDisk(home(), before.media)) seen.delete(account);
    folderOf(account);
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

  const partOf = (account: string, id: string) => path.join(existing(account), parts, id);

  const allParts = () =>
    readdirSync(rootFolder()).flatMap((account) => {
      try {
        const folder = folderOf(account);
        return folder === undefined || !isReal(path.join(folder, parts)) ? [] : [{ account, ids: partsIn(folder), own: path.join(folder, parts) }];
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

  const isStrange = (folder: string, isRecorded: (file: string) => boolean, below = ""): boolean =>
    readdirSync(path.join(folder, below)).some((name) => {
      const file = path.join(below, name);
      if (madeBySystem.has(name)) return false;
      if (file === parts) return readdirSync(path.join(folder, parts)).some((part) => !idForm.test(part) && !madeBySystem.has(part));
      const stats = statOf(path.join(folder, file));
      if (stats?.isDirectory() === true && stats.dev === statOf(folder)?.dev) return isStrange(folder, isRecorded, file);
      return stats === undefined || !isRecorded(file);
    });

  return { home, folderOf, existing, madeFor, factsAt, filesIn, partsIn, allParts, freeName, partOf, statOf, isStrange };
};

export const makeFiles = (options: FilesOptions) =>
  Effect.gen(function* () {
    const { fence, growth, step = checkpointBytes, at = () => Effect.void, link = linkSync } = options;
    const scope = yield* Effect.scope;
    const seen: Parameters<typeof makePlaces>[2] = new Map();
    const placesNow = () => makePlaces(options.media, (options.host ?? nodeHost).lstat, seen);
    const places = placesNow();
    yield* Effect.ignore(io(places.allParts));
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

    const surveyOf = (rows: ReadonlyArray<FileRow>, at = places) => {
      const holders = Map.groupBy(rows, (row) => factsKey(row.account, row));
      const storing = new Set(rows.filter(holdsBytes).map(({ account }) => account));
      const listings = new Map<string, ReadonlyMap<string, string>>();

      const folderOf = (account: string) => {
        const folder = at.folderOf(account);
        if (folder === undefined && storing.has(account)) throw new FileRefused({ reason: "unavailable" });
        return folder;
      };

      const listingOf = (account: string, folder: string) => {
        const known = listings.get(account);
        if (known !== undefined) return known;
        const listing = new Map<string, string>();
        for (const file of at.filesIn(folder)) {
          const facts = at.factsAt(folder, file);
          if (facts !== undefined && !listing.has(factsKey(account, facts))) listing.set(factsKey(account, facts), file);
        }
        listings.set(account, listing);
        return listing;
      };

      const find = (row: FileRow) => {
        const folder = folderOf(row.account);
        if (folder === undefined) return undefined;
        const foundAt = (file: string) => ({ path: file, file: path.join(folder, file), facts: () => at.factsAt(folder, file) });
        const isFree = (facts: Facts) => (holders.get(factsKey(row.account, facts)) ?? []).every(({ id }) => id === row.id);
        const there = foundAt(row.path);
        const facts = there.facts();
        if (facts !== undefined && isSame(facts, row)) return { ...there, standing: "verified" as const };
        const moved = isFree(row) ? listingOf(row.account, folder).get(factsKey(row.account, row)) : undefined;
        if (moved !== undefined) return { ...foundAt(moved), standing: "unverified" as const };
        return facts !== undefined && isFree(facts) ? { ...there, standing: "unverified" as const } : undefined;
      };

      return { folderOf, find };
    };

    const standingOf = (row: FileRow, survey: ReturnType<typeof surveyOf>): Pick<ListedFile, "standing" | "path"> => {
      try {
        survey.folderOf(row.account);
        if (row.state !== "ready") return { standing: "incomplete", path: undefined };
        const found = survey.find(row);
        return { standing: found?.standing ?? "missing", path: found?.path };
      } catch (error) {
        return { standing: error instanceof FileRefused && error.reason === "held" ? "held" : "unavailable", path: undefined };
      }
    };

    const ownPart = (row: FileRow) => {
      const facts = places.factsAt(places.existing(row.account), path.join(parts, row.id));
      return facts !== undefined && (row.state === "incomplete" || isSame(facts, row)) ? [places.partOf(row.account, row.id)] : [];
    };

    const removed = (filesOf: () => ReadonlyArray<string>) => Effect.flatMap(io(filesOf), (files) => removedFiles(() => files));

    const withdrawn = (row: FileRow) =>
      Effect.gen(function* () {
        const rows = yield* fence.files;
        const count = yield* removed(() => {
          const survey = surveyOf(rows);
          if (survey.folderOf(row.account) === undefined) return [];
          const found = row.state === "incomplete" ? undefined : survey.find(row);
          const facts = found?.facts();
          return [...(found !== undefined && facts !== undefined && isSame(facts, row) ? [found.file] : []), ...ownPart(row)];
        });
        yield* fence.fileGone(row.id);
        return count;
      });

    const linked = (row: FileRow) => {
      const folder = places.existing(row.account);
      const there = places.factsAt(folder, row.path);
      const part = places.factsAt(folder, path.join(parts, row.id));
      if (part === undefined || (there !== undefined && isSame(there, row))) return "done";
      if (!isSame(part, row)) return "changed";
      try {
        link(places.partOf(row.account, row.id), path.join(folder, row.path));
        return "done";
      } catch (error) {
        if (codeOf(error) === "EEXIST") return "taken";
        if (withoutLinks.has(codeOf(error))) throw new FileRefused({ reason: "noLinks" });
        throw error;
      }
    };

    const published = (row: FileRow) =>
      Effect.uninterruptible(
        Effect.gen(function* () {
          let current = row;
          for (let outcome = yield* io(() => linked(current)); outcome !== "done"; outcome = yield* io(() => linked(current))) {
            if (outcome === "changed") {
              yield* fence.fileGone(current.id);
              return undefined;
            }
            current = yield* saved(fence, { ...current, path: yield* io(() => places.freeName(places.existing(current.account), current.path)) });
          }
          yield* at("linked");
          yield* io(() => syncedDirectory(places.existing(current.account)));
          yield* at("listed");
          yield* removed(() => ownPart(current));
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
          const folder = places.existing(row.account);
          const facts = places.factsAt(folder, path.join(parts, row.id));
          if (facts === undefined || facts.size !== row.size) throw new FileIoFailed({ code: "changed" });
          return { ...row, ...facts, state: "publishing", path: places.freeName(folder, row.path) };
        });
        yield* saved(fence, publishing);
        yield* at("publishing");
        if (state !== "normal") return yield* new FileRefused({ reason: "stateUnknown" });
        return (yield* published(publishing)) ?? (yield* new FileRefused({ reason: "changed" }));
      });

    const checked = (row: FileRow) =>
      Effect.gen(function* () {
        const rows = yield* fence.files;
        const found = yield* io(() => surveyOf(rows).find(row));
        if (found?.standing !== "unverified") return found?.standing ?? "missing";
        const before = yield* io(found.facts);
        const sha256 = yield* Effect.scoped(Effect.flatMap(opened(found.file), (handle) => io(async () => (await hashed(handle, Number.MAX_SAFE_INTEGER)).digest("hex"))));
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
        const known = yield* fence.files;
        yield* io(() => {
          surveyOf(known).folderOf(account);
          places.madeFor(account);
        });
        if (state === "normal") yield* Effect.forEach((yield* own).filter((row) => row.state === "publishing"), published, { discard: true });
        const rows = yield* own;
        for (const row of rows.filter((held) => held.state === "ready")) {
          const standing = yield* checked(row);
          if (standing === "verified") {
            if (request.stated !== undefined && !isStated(row, request.stated)) return yield* new FileRefused({ reason: "changed" });
            return (yield* recordOf(row.id)) ?? row;
          }
          if (standing === "missing") yield* fence.fileGone(row.id);
        }
        if (state === "unknown") return yield* new FileRefused({ reason: "stateUnknown" });
        const held = rows.find((row) => row.state === "incomplete");
        const wanted = { id: held?.id ?? freshId(), path: name, type };
        const row = yield* Effect.scoped(transferred({ fence, growth, step, at }, request, wanted, held, () => places.partOf(account, wanted.id), begun));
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
            Effect.onExit(Effect.interruptible(work), (exit) =>
              Effect.suspend(() => {
                running.delete(key);
                return Effect.andThen(Deferred.done(begun, exit), Deferred.done(ended, exit));
              }),
            ),
            scope,
            { uninterruptible: true },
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
      const stated = { size, ...(sha256 === undefined ? {} : { sha256 }) };
      const open: FileRequest["open"] = (resume) => {
        const committed = resume?.from ?? 0;
        return offset === committed ? Effect.succeed({ from: offset, version: upload, ...stated, content }) : Effect.fail(new OffsetRefused({ committed }));
      };
      const taken: Effect.Effect<FileReference, TransferFailure> = Effect.suspend(() => {
        const held = running.get(keyOf(asked.account, source));
        if (held !== undefined) return Effect.andThen(Effect.exit(Deferred.await(held.ended)), taken);
        return Effect.uninterruptibleMask((restore) => Effect.flatMap(entered({ ...asked, source, stated, open }), ({ ended, fiber }) => Effect.onInterrupt(restore(Deferred.await(ended)), () => Fiber.interrupt(fiber))));
      });
      return taken;
    };

    const list = Effect.map(fence.files, (rows) => {
      const survey = surveyOf(rows);
      return rows.map((row): ListedFile => {
        const { account, source, class: listing } = row;
        return { account, source, class: listing, reference: referenceOf(row), ...standingOf(row, survey) };
      });
    });

    const read = (id: string, range: Range = { start: 0, end: Number.MAX_SAFE_INTEGER }) =>
      Effect.gen(function* () {
        const rows = yield* fence.files;
        const row = rows.find((held) => held.id === id);
        if (row === undefined) return yield* new FileRefused({ reason: "missing" });
        if (row.state !== "ready") return yield* new FileRefused({ reason: "notReady" });
        const found = yield* io(() => surveyOf(rows).find(row));
        if (found === undefined) return yield* new FileRefused({ reason: "missing" });
        const handle = yield* opened(found.file);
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

    const isBusy = (row: FileRow) => ending.has(row.account) || busy.has(keyOf(row.account, row.source));

    const alsoAlone = <A, E, R>(row: FileRow, work: (row: FileRow) => Effect.Effect<A, E, R>) => alone(keyOf(row.account, row.source), Effect.flatMap(recordOf(row.id), (now) => (now === undefined ? Effect.succeed(undefined) : work(now))));

    const folderNamed = (account: string) => path.join(options.media, account);

    const eachOf = (rows: Iterable<FileRow>, work: (row: FileRow) => Effect.Effect<number, TransferFailure>) =>
      Effect.gen(function* () {
        const kept: Array<{ readonly row: FileRow; readonly error: TransferFailure }> = [];
        let count = 0;
        for (const row of rows) {
          const outcome = yield* Effect.result(alsoAlone(row, work));
          if (Result.isSuccess(outcome)) count += outcome.success ?? 0;
          else kept.push({ row, error: outcome.failure });
        }
        const [first] = kept;
        if (first === undefined) return count;
        const total = totalOf(kept.map(({ row }) => row));
        const refused = kept.find(({ error }) => error._tag === "FileRefused");
        if (refused !== undefined) return yield* new FilesHeld({ cause: "fileError", open: { _tag: "Folder", folder: folderNamed(refused.row.account) }, ...total });
        const name = standingOf(first.row, surveyOf(yield* fence.files)).path ?? first.row.path;
        return yield* new FilesHeld({ cause: first.error._tag === "ClassHeld" ? first.error.cause : "fileError", open: { _tag: "Files", first: name }, ...total, files: kept.length });
      });

    const reclaim = Effect.gen(function* () {
      const reclaimed: Array<string> = [];
      const cached = (yield* fence.files).values().filter((row) => row.class === "cache" && row.state === "ready" && !isBusy(row));
      yield* eachOf(cached, (now) =>
        Effect.gen(function* () {
          const rows = yield* fence.files;
          if (now.state !== "ready" || standingOf(now, surveyOf(rows)).standing !== "verified") return 0;
          const count = yield* withdrawn(now);
          reclaimed.push(now.id);
          return count;
        }),
      );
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
      for (const { account, ids, own } of left) {
        for (const id of ids) if (!isKept(id)) yield* Effect.ignore(removed(() => [places.partOf(account, id)]));
        const isUsed = rows.some((row) => row.account === account) || [...running.values()].some((entry) => entry.account === account);
        if (!isUsed) yield* Effect.ignore(Effect.try(() => rmdirSync(own)));
      }
      for (const row of rows) if (!isBusy(row)) yield* Effect.exit(alsoAlone(row, cleaned));
    });

    const recover = Effect.andThen(Effect.exit(pass), Effect.asVoid(Effect.forkIn(Effect.forever(Effect.andThen(Effect.sleep("1 hour"), Effect.exit(pass))), scope)));

    const ended = <A, E>(account: string, work: Effect.Effect<A, E>) =>
      alone(
        JSON.stringify([account]),
        Effect.suspend(() => {
          ending.add(account);
          const fibers = [...running.values()].flatMap((entry) => (entry.account === account ? [entry.fiber] : []));
          return Effect.ensuring(
            Effect.andThen(Fiber.interruptAll(fibers), work),
            Effect.sync(() => ending.delete(account)),
          );
        }),
      );

    const rowsOf = (account: string) => Effect.map(fence.files, (rows) => rows.filter((row) => row.account === account));

    const cleared = (account: string, at: typeof places, isRecorded: boolean) =>
      Effect.gen(function* () {
        const before = yield* io(at.home);
        const folder = yield* io(() => (isRecorded ? at.existing(account) : at.folderOf(account)));
        const after = yield* io(at.home);
        const { dev: device, birthtimeNs: born } = (folder === undefined ? undefined : yield* io(() => at.statOf(folder))) ?? {};
        const known = seen.get(account) ?? { media: before, born };
        const mayMove = process.platform !== "win32" && born !== undefined && born !== 0n;
        const isThere = [before, after].every((now) => isOneDisk(now, known.media, mayMove || now.dev === known.media.dev));
        if (!isThere || (folder !== undefined && born !== known.born)) return yield* new FileRefused({ reason: "unavailable" });
        if (folder === undefined) return 0;
        const left: Array<{ readonly file: string; readonly bytes: number; readonly cause: ClassHeld["cause"] }> = [];
        let mounted: string | undefined;
        let count = 0;
        const tried = (file: string, bytes: number, work: () => void) =>
          Effect.match(Effect.try({ try: work, catch: (error) => (isAbsent(error) ? undefined : heldBy(error).cause) }), {
            onSuccess: () => true,
            onFailure: (cause) => {
              if (cause !== undefined) left.push({ file, bytes, cause });
              return cause === undefined;
            },
          });
        const statAt = (whole: Place) => {
          if (typeof whole === "string") return at.statOf(whole);
          try {
            return lstatSync(whole, { bigint: true });
          } catch (error) {
            if (isAbsent(error)) return undefined;
            throw error;
          }
        };
        const checked = (directory: Place) => {
          if (!isItself(directory)) throw new FileRefused({ reason: "held" });
        };
        const emptied = (below: string, directory: Place): Effect.Effect<boolean> =>
          Effect.gen(function* () {
            let names: ReadonlyArray<Buffer> = [];
            const isListed = yield* tried(below, 0, () => {
              checked(directory);
              names = namesIn(directory);
            });
            let isEmpty = isListed;
            for (const name of names) if (!(yield* gone(path.join(below, name.toString()), directory, within(directory, name)))) isEmpty = false;
            return isEmpty;
          });
        const gone = (file: string, directory: Place, whole: Place): Effect.Effect<boolean> =>
          Effect.gen(function* () {
            let stats: BigIntStats | undefined;
            const isRead = yield* tried(file, 0, () => (stats = statAt(whole)));
            if (stats === undefined) return isRead;
            if (stats.dev !== device) {
              mounted ??= stats.isDirectory() ? file : path.dirname(file);
              return false;
            }
            if (!stats.isDirectory()) {
              const isGone = yield* tried(file, Number(stats.size), () => {
                checked(directory);
                unlinkSync(whole);
              });
              if (isGone) count++;
              return isGone;
            }
            return (yield* emptied(file, whole)) && (yield* tried(file, 0, () => rmdirSync(whole)));
          });
        yield* emptied("", folder);
        const remaining = yield* io(() => {
          const now = placesNow();
          if (now.existing(account) !== folder || now.statOf(folder)?.dev !== device) throw new FileRefused({ reason: "held" });
          return namesIn(folder).map(String);
        });
        if (left.length === 0 && mounted === undefined) left.push(...remaining.map((file) => ({ file, bytes: 0, cause: "fileError" as const })));
        const [first] = left;
        const total = { files: left.length, bytes: left.reduce((bytes, held) => bytes + held.bytes, 0) };
        const unread = mounted ?? (first?.file === "" ? "" : undefined);
        if (unread !== undefined) return yield* new FilesHeld({ cause: "fileError", open: { _tag: "Folder", folder: path.join(folderNamed(account), unread) }, ...total });
        if (first !== undefined) return yield* new FilesHeld({ cause: first.cause, open: { _tag: "Files", first: first.file }, ...total });
        yield* io(() => syncedDirectory(folder));
        return count;
      });

    const erase = (account: string) =>
      ended(
        account,
        Effect.gen(function* () {
          const rows = yield* rowsOf(account);
          for (const row of rows) yield* alsoAlone(row, () => Effect.void);
          const count = yield* Effect.mapError(cleared(account, placesNow(), rows.length > 0), (error) => (error instanceof FilesHeld ? error : new FilesHeld({ cause: "fileError", open: { _tag: "Folder", folder: folderNamed(account) }, ...totalOf(rows) })));
          for (const row of rows) yield* alsoAlone(row, ({ id }) => fence.fileGone(id));
          return count;
        }),
      ).pipe(Effect.mapError((error) => (error instanceof FilesHeld ? error : new ClassHeld({ cause: "fileError" }))));

    const survey = (account: string) =>
      Effect.map(fence.files, (all): Survey => {
        const rows = all.filter((row) => row.account === account);
        const known = { ...totalOf(rows), folder: folderNamed(account) };
        const at = placesNow();
        let state: Survey["state"] = "gone";
        try {
          const folder = at.folderOf(account);
          if (folder === undefined) return { ...known, state, others: known.files > 0 ? "unknown" : "none" };
          state = "there";
          const { find } = surveyOf(all, at);
          const recorded = new Set(rows.flatMap((row) => (row.state === "incomplete" ? [] : [find(row)?.path])));
          return { ...known, state, others: at.isStrange(folder, (file) => recorded.has(file)) ? "some" : "none" };
        } catch (error) {
          const isRefused = error instanceof FileRefused && error.reason === "held";
          return { ...known, state: isRefused ? "refused" : state, others: "unknown" };
        }
      });

    const tidy = (account: string) =>
      Effect.sync(() => {
        try {
          const folder = placesNow().existing(account);
          if (readdirSync(folder).includes(parts)) rmdirSync(path.join(folder, parts));
          rmdirSync(folder);
        } catch {
          return;
        }
      });

    const abandon = (account: string) =>
      ended(
        account,
        Effect.gen(function* () {
          const rows = yield* rowsOf(account);
          for (const row of rows) yield* alsoAlone(row, ({ id }) => fence.fileGone(id));
          return { ...totalOf(rows), folder: folderNamed(account) } satisfies Abandoned;
        }),
      );

    return { start, finished, receive, list, read, check, reclaim, recover, erase, abandon, survey, tidy };
  });

export type Files = Effect.Success<ReturnType<typeof makeFiles>>;

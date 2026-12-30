import { createHash, type Hash } from "node:crypto";
import { constants } from "node:fs";
import fs, { type FileHandle } from "node:fs/promises";
import type { ClassHeld } from "@ownmcp.dev/mirror/erase";
import type { Fence, FileRow, FileSource } from "@ownmcp.dev/mirror/fence";
import { BoundReached, fullOf, type Growth, type GrowthDeferred, type StorageFull, storageFull } from "@ownmcp.dev/mirror/storage-authority";
import { Clock, Effect, Exit, Schema, Scope, Stream } from "effect";
import type { SqlError } from "effect/sql";
import { isAbsent } from "../staged-file.ts";

export class FileRefused extends Schema.TaggedError<FileRefused>()("FileRefused", { reason: Schema.Literals(["type", "protected", "stateUnknown", "unavailable", "held", "notReady", "missing", "changed"]) }) {}

export class OffsetRefused extends Schema.TaggedError<OffsetRefused>()("OffsetRefused", { committed: Schema.Number }) {}

export class SourceFailed extends Schema.TaggedError<SourceFailed>()("SourceFailed", { reason: Schema.Literals(["stopped", "digest", "offset"]) }) {}

export class FileIoFailed extends Schema.TaggedError<FileIoFailed>()("FileIoFailed", { code: Schema.String }) {}

export type TransferFailure = FileRefused | OffsetRefused | SourceFailed | FileIoFailed | StorageFull | GrowthDeferred | BoundReached | ClassHeld | SqlError.SqlError;

export interface Resume {
  readonly from: number;
  readonly version: string;
}

export interface Download {
  readonly from: number;
  readonly version?: string;
  readonly size?: number;
  readonly sha256?: string;
  readonly content: Stream.Stream<Uint8Array, SourceFailed>;
}

export interface FileRequest {
  readonly account: string;
  readonly generation: string;
  readonly source: FileSource;
  readonly name: string;
  readonly type: string;
  readonly class?: FileRow["class"];
  readonly open: (resume: Resume | undefined) => Effect.Effect<Download, SourceFailed | OffsetRefused, Scope.Scope>;
}

export type Step = "synced" | "committed" | "publishing" | "linked" | "listed" | "parted" | "ready";

export interface TransferOptions {
  readonly fence: Pick<Fence, "fileAdded" | "fileSaved">;
  readonly growth: Growth;
  readonly step: number;
  readonly at: (step: Step) => Effect.Effect<void>;
}

const store = "the file store";

const chunkBytes = 64 * 1024;

export const emptyDigest = createHash("sha256").digest("hex");

export const ioFailed = (cause: unknown) => new FileIoFailed({ code: cause instanceof Error && "code" in cause ? String(cause.code) : "unknown" });

export const io = <A>(work: () => A | Promise<A>) =>
  Effect.tryPromise({
    try: async () => work(),
    catch: (cause): FileRefused | FileIoFailed | StorageFull => {
      if (cause instanceof FileRefused) return cause;
      return fullOf(store, "", cause) ?? ioFailed(cause);
    },
  });

export const opened = (file: string, flags: number) => Effect.acquireRelease(io(() => fs.open(file, flags | constants.O_NOFOLLOW, 0o600)), (handle) => Effect.promise(() => handle.close()));

export async function* bytesOf(handle: FileHandle, start: number, end: number) {
  for (let at = start; at < end; ) {
    const { bytesRead, buffer } = await handle.read(new Uint8Array(Math.min(chunkBytes, end - at)), 0, null, at);
    if (bytesRead === 0) return;
    yield buffer.subarray(0, bytesRead);
    at += bytesRead;
  }
}

export const hashed = async (handle: FileHandle, size: number) => {
  const hash = createHash("sha256");
  for await (const chunk of bytesOf(handle, 0, size)) hash.update(chunk);
  return hash;
};

const digestOf = (hash: Hash) => hash.copy().digest("hex");

const written = async (handle: FileHandle, bytes: Uint8Array, position: number) => {
  for (let at = 0; at < bytes.length; ) at += (await handle.write(bytes, at, bytes.length - at, position + at)).bytesWritten;
};

const prefixOf = (part: string, row: FileRow) =>
  io(async () => {
    if (row.version === null || row.committed === 0) return undefined;
    const handle = await fs.open(part, constants.O_RDWR | constants.O_NOFOLLOW).catch((error: unknown) => {
      if (isAbsent(error)) return undefined;
      throw error;
    });
    if (handle === undefined) return undefined;
    try {
      const hash = await hashed(handle, row.committed);
      if (digestOf(hash) !== row.sha256) return undefined;
      await handle.truncate(row.committed);
      return { hash, version: row.version };
    } finally {
      await handle.close();
    }
  });

const reserved = (growth: Growth, id: string, part: string, bytes: number | undefined) =>
  Effect.gen(function* () {
    const pool = yield* io(() => growth.poolOf(part));
    const reservation = yield* Effect.catchTag(growth.reserve({ operation: `file ${id}`, purpose: "optional", peak: [{ pool, bytes }] }), "GrowthDeferred", (deferred) =>
      Effect.fail(deferred.reason === "NoCapacity" ? storageFull(store, "volume") : deferred),
    );
    return (written: number) => reservation.grew(pool, written);
  });

export const saved = (fence: TransferOptions["fence"], row: FileRow) => Effect.flatMap(fence.fileSaved(row), (known) => (known ? Effect.succeed(row) : Effect.fail(new FileRefused({ reason: "missing" }))));

export const emptied = (part: string, row: FileRow) => Effect.as(io(() => fs.rm(part, { force: true })), { ...row, state: "incomplete", committed: 0, sha256: emptyDigest, inode: null, modified: null } satisfies FileRow);

export const transferred = (options: TransferOptions, request: FileRequest, wanted: Pick<FileRow, "id" | "path" | "type">, held: FileRow | undefined, part: string, begun: (row: FileRow) => Effect.Effect<void>) =>
  Effect.gen(function* () {
    const { fence, growth, step, at } = options;

    const opening = (known: FileRow | undefined): Effect.Effect<{ readonly download: Download; readonly known: FileRow | undefined; readonly hash: Hash }, TransferFailure, Scope.Scope> =>
      Effect.gen(function* () {
        const prefix = known === undefined ? undefined : yield* prefixOf(part, known);
        const scope = yield* Scope.fork(yield* Effect.scope);
        const download = yield* Scope.provide(request.open(prefix === undefined || known === undefined ? undefined : { from: known.committed, version: prefix.version }), scope);
        if (prefix !== undefined && known !== undefined && download.from === known.committed && download.version === prefix.version && (download.size ?? known.size) === known.size) return { download, known, hash: prefix.hash };
        const fresh = known === undefined ? undefined : yield* Effect.flatMap(emptied(part, known), (row) => saved(fence, row));
        if (download.from === 0) return { download, known: fresh, hash: createHash("sha256") };
        yield* Scope.close(scope, Exit.void);
        return prefix === undefined ? yield* new SourceFailed({ reason: "offset" }) : yield* opening(fresh);
      });

    const { download, known, hash } = yield* opening(held);
    const from = download.from;
    const size = download.size ?? (from > 0 ? known?.size : undefined);
    const grew = yield* reserved(growth, wanted.id, part, size === undefined ? undefined : size - from);
    const now = yield* Clock.currentTimeMillis;
    let row: FileRow = {
      ...wanted,
      account: request.account,
      generation: request.generation,
      source: request.source,
      version: download.version ?? null,
      class: request.class ?? "retained",
      size: size ?? 0,
      committed: from,
      sha256: digestOf(hash),
      state: "incomplete",
      inode: null,
      modified: null,
      progressed: known?.progressed ?? now,
    };
    if (known === undefined) yield* fence.fileAdded(row);
    else yield* saved(fence, row);
    yield* begun(row);

    const handle = yield* opened(part, constants.O_RDWR | constants.O_CREAT);
    let position = from;

    const checkpoint = Effect.gen(function* () {
      yield* io(() => handle.sync());
      yield* at("synced");
      row = yield* saved(fence, { ...row, committed: position, sha256: digestOf(hash), progressed: yield* Clock.currentTimeMillis });
      yield* at("committed");
    });

    const taken = (chunk: Uint8Array) =>
      Effect.uninterruptible(
        Effect.gen(function* () {
          yield* grew(chunk.length);
          yield* io(() => written(handle, chunk, position));
          hash.update(chunk);
          position += chunk.length;
          if (position - row.committed >= step && position < row.size) yield* checkpoint;
        }),
      );

    const dropped = Effect.flatMap(emptied(part, row), (empty) => saved(fence, empty));

    yield* Effect.tapError(Stream.runForEach(download.content, taken), (error) => (error instanceof BoundReached ? dropped : Effect.void));
    if (position < row.size) {
      if (position > row.committed) yield* Effect.uninterruptible(checkpoint);
      return row;
    }
    yield* io(() => handle.sync());
    yield* at("synced");
    const sha256 = digestOf(hash);
    if (download.sha256 === undefined || download.sha256.toLowerCase() === sha256) return { ...row, committed: position, sha256, progressed: yield* Clock.currentTimeMillis };
    yield* dropped;
    return yield* new SourceFailed({ reason: "digest" });
  });

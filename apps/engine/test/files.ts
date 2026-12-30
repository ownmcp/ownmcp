import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import type { Fence, FileSource } from "@ownmcp.dev/mirror/fence";
import { growthOf, makeAuthority, volumePool } from "@ownmcp.dev/mirror/storage-authority";
import { Effect, type Scope, Stream } from "effect";
import { openFence } from "../src/daemon.ts";
import { type Files, type FilesOptions, installationGrowth, makeFiles } from "../src/files/store.ts";
import { type Download, type FileRequest, type Resume, SourceFailed } from "../src/files/transfer.ts";
import { mirrorLayout } from "../src/mirror-layout.ts";
import { journalServicesAt } from "./mirror-start.ts";

export const block = 1024;

export interface Fixture {
  readonly blocks: number;
  readonly bytes: number;
  readonly seed: number;
}

export const photo: Fixture = { blocks: 5, bytes: block, seed: 1 };

export const blockOf = ({ bytes, seed }: Fixture, index: number) => {
  const made = new Uint8Array(bytes).fill((seed * 31 + index * 7) & 0xff);
  new DataView(made.buffer).setUint32(0, index);
  return made;
};

export const digestOf = (fixture: Fixture) => {
  const hash = createHash("sha256");
  for (let index = 0; index < fixture.blocks; index++) hash.update(blockOf(fixture, index));
  return hash.digest("hex");
};

export interface Serving {
  readonly version?: string | undefined;
  readonly size?: number | undefined;
  readonly sha256?: string;
  readonly blocks?: number;
  readonly asking?: Effect.Effect<void>;
  readonly before?: (index: number) => Effect.Effect<void, SourceFailed>;
  readonly end?: Effect.Effect<void, SourceFailed>;
  readonly answers?: (resume: Resume | undefined) => Partial<Download>;
}

export const serving = (fixture: Fixture, options: Serving = {}) => {
  const asked: Array<number> = [];
  const sent: Array<number> = [];
  const { version, size, sha256, blocks = fixture.blocks, asking = Effect.void, before = () => Effect.void, end = Effect.void, answers = () => ({}) } = { version: "v1", size: fixture.blocks * fixture.bytes, ...options };
  const open: FileRequest["open"] = (resume) =>
    Effect.map(asking, () => {
      const from = resume !== undefined && resume.version === version ? resume.from : 0;
      asked.push(resume?.from ?? 0);
      const answer = { from, ...answers(resume) };
      const indexes = Array.from({ length: Math.max(0, blocks - answer.from / fixture.bytes) }, (_, index) => index + answer.from / fixture.bytes);
      const content = Stream.concat(
        Stream.mapEffect(Stream.fromIterable(indexes), (index) =>
          Effect.map(before(index), () => {
            sent.push(index);
            return blockOf(fixture, index);
          }),
        ),
        Stream.drain(Stream.fromEffect(end)),
      );
      return { ...(version === undefined ? {} : { version }), ...(size === undefined ? {} : { size }), ...(sha256 === undefined ? {} : { sha256 }), content, ...answer };
    });
  return { asked, sent, open };
};

export const stopped = Effect.fail(new SourceFailed({ reason: "stopped" }));

export const attachment = (id = "1"): FileSource => ({ _tag: "Attachment", conversation: "c", message: "m", attachment: id });

export const wanted = (open: FileRequest["open"], overrides: Partial<FileRequest> = {}): FileRequest => ({ account: "a", generation: "g1", source: attachment(), name: "photo.png", type: "image/png", open, ...overrides });

export const growthWith = (root: string, available: () => number | undefined) => {
  const { media } = mirrorLayout(root);
  mkdirSync(media, { recursive: true });
  return Effect.map(makeAuthority({ pools: [volumePool(media)], sample: () => Effect.sync(available), recovered: Effect.succeed({ obligations: [], staged: [] }) }), growthOf);
};

export interface OpenedFiles {
  readonly files: Files;
  readonly fence: Fence;
}

export const openFiles = (root: string, options: Partial<FilesOptions> = {}, wrapped: (fence: Fence) => FilesOptions["fence"] = (fence) => fence) =>
  Effect.gen(function* () {
    const { fence: file, media } = mirrorLayout(root);
    const isNew = !existsSync(file);
    if (isNew) mkdirSync(path.dirname(file), { recursive: true });
    const fence = yield* openFence(root, isNew ? "fresh" : "retained");
    const growth = options.growth ?? (yield* installationGrowth(root));
    const files = yield* makeFiles({ media, fence: wrapped(fence), stateOf: () => Effect.succeed("normal"), step: block, ...options, growth });
    return { files, fence } satisfies OpenedFiles;
  });

export const running = <A, E>(root: string, work: Effect.Effect<A, E, Scope.Scope | Effect.Services<ReturnType<typeof openFiles>>>) => Effect.runPromise(work.pipe(Effect.scoped, Effect.provide(journalServicesAt(root))));

export const accountFolder = (root: string, account = "a") => path.join(mirrorLayout(root).media, account);

export const partsFolder = (root: string, account = "a") => path.join(accountFolder(root, account), ".parts");

const namesIn = (folder: string) => (existsSync(folder) ? readdirSync(folder).toSorted() : []);

export const placed = (root: string, account = "a") => {
  return { names: namesIn(accountFolder(root, account)).filter((name) => name !== ".parts"), parts: namesIn(partsFolder(root, account)).length };
};

export const sha256Of = (file: string) => createHash("sha256").update(readFileSync(file)).digest("hex");

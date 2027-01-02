import fs from "node:fs";
import path from "node:path";
import { fullOf, type StorageFull } from "@ownmcp.dev/mirror/storage-authority";
import { Data, Effect } from "effect";
import { system } from "../system.ts";
import { digestOf } from "./document.ts";

export type Observed =
  | { readonly _tag: "Absent"; readonly directory: boolean }
  | { readonly _tag: "Present"; readonly bytes: Uint8Array; readonly generation: string | undefined }
  | { readonly _tag: "Unreadable"; readonly isForbidden: boolean };

const codeOf = (error: unknown) => (typeof error === "object" && error !== null && "code" in error && typeof error.code === "string" ? error.code : undefined);

export const generationOf = (file: string | number, bytes: Uint8Array) => {
  const { dev, ino } = typeof file === "number" ? fs.fstatSync(file, { bigint: true }) : fs.statSync(file, { bigint: true });
  return `${dev}:${ino}:${bytes.length}:${digestOf(bytes)}`;
};

const unreadableBy = (error: unknown): Observed => ({ _tag: "Unreadable", isForbidden: ["EACCES", "EPERM"].includes(codeOf(error) ?? "") });

const directoryExists = (file: string) => fs.statSync(path.dirname(file), { throwIfNoEntry: false })?.isDirectory() === true;

const isLink = (file: string) => fs.lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink() === true;

const read = (file: string): Observed => {
  let descriptor: number;
  try {
    descriptor = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0));
  } catch (error) {
    return codeOf(error) === "ENOENT" ? { _tag: "Absent", directory: directoryExists(file) } : unreadableBy(error);
  }
  try {
    if (!fs.fstatSync(descriptor).isFile()) return { _tag: "Unreadable", isForbidden: false };
    const bytes = new Uint8Array(fs.readFileSync(descriptor));
    return { _tag: "Present", bytes, generation: isLink(file) ? undefined : generationOf(descriptor, bytes) };
  } catch (error) {
    return unreadableBy(error);
  } finally {
    fs.closeSync(descriptor);
  }
};

export const isLinked = (file: string) => Effect.sync(() => isLink(file));

export const mayWrite = (file: string) =>
  Effect.sync(() => {
    if (!fs.existsSync(file)) return true;
    try {
      fs.accessSync(path.dirname(fs.realpathSync(file)), fs.constants.W_OK);
      fs.closeSync(fs.openSync(file, "r+"));
      return true;
    } catch {
      return false;
    }
  });

export const observe = (file: string) => Effect.sync(() => read(file));

export type Contents = { readonly _tag: "Absent" } | { readonly _tag: "Present"; readonly text: string } | { readonly _tag: "Unreadable" };

const contentsOf = async (file: string): Promise<Contents> => {
  try {
    const handle = await fs.promises.open(file, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0));
    try {
      return (await handle.stat()).isFile() ? { _tag: "Present", text: await handle.readFile("utf8") } : { _tag: "Unreadable" };
    } finally {
      await handle.close();
    }
  } catch (error) {
    return { _tag: codeOf(error) === "ENOENT" ? "Absent" : "Unreadable" };
  }
};

export const sharedContents = (read: (file: string) => Promise<Contents> = contentsOf) => {
  const running = new Map<string, Promise<Contents>>();
  return (file: string) =>
    Effect.promise(() => {
      const known = running.get(file);
      if (known !== undefined) return known;
      const started = read(file).finally(() => running.delete(file));
      running.set(file, started);
      return started;
    });
};

export const stageOf = (file: string, operation: string) => path.join(path.dirname(file), `.${path.basename(file)}.${operation}.ownmcp-stage`);

export const asideOf = (file: string, operation: string) => path.join(path.dirname(file), `.${path.basename(file)}.${operation}.ownmcp-removed`);

type Failure = StorageFull | { readonly _tag: "Failed" };

export const failureAt = (file: string, error: unknown): Failure => fullOf(path.dirname(file), path.dirname(file), error) ?? { _tag: "Failed" };

export type Staged = { readonly _tag: "Staged"; readonly generation: string } | { readonly _tag: "Refused" } | Failure;

const refusals = new Set(["EACCES", "EPERM", "EROFS"]);

export const isRefusal = (error: unknown) => refusals.has(codeOf(error) ?? "");

export const stage = (file: string, bytes: Uint8Array) =>
  Effect.sync((): Staged => {
    let descriptor: number;
    try {
      descriptor = fs.openSync(file, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o600);
    } catch (error) {
      return isRefusal(error) ? { _tag: "Refused" } : failureAt(file, error);
    }
    try {
      fs.writeFileSync(descriptor, bytes);
      fs.fsyncSync(descriptor);
      return { _tag: "Staged", generation: generationOf(descriptor, bytes) };
    } catch (error) {
      return failureAt(file, error);
    } finally {
      fs.closeSync(descriptor);
    }
  });

export type Linked = { readonly _tag: "Linked" } | { readonly _tag: "Occupied" } | Failure;

export const publishVacant = (staged: string, file: string) =>
  Effect.sync((): Linked => {
    try {
      if (system !== "win32" && isLink(staged)) fs.symlinkSync(fs.readlinkSync(staged), file);
      else fs.linkSync(staged, file);
    } catch (error) {
      return codeOf(error) === "EEXIST" ? { _tag: "Occupied" } : failureAt(file, error);
    }
    return { _tag: "Linked" };
  });

export const identityOf = (generation: string) => generation.split(":").slice(0, 2).join(":");

export const inodeOf = (file: string) =>
  Effect.sync(() => {
    const info = fs.statSync(file, { bigint: true, throwIfNoEntry: false });
    return info === undefined ? undefined : `${info.dev}:${info.ino}`;
  });

export const generationAt = (file: string) => Effect.map(observe(file), (observed) => (observed._tag === "Present" ? observed.generation : undefined));

export const exists = (file: string) => Effect.sync(() => fs.existsSync(file));

export const removeFile = (file: string) => Effect.sync(() => fs.rmSync(file, { force: true }));

export type Moved = { readonly _tag: "Moved" } | { readonly _tag: "Gone" } | Failure;

export const moveAside = (file: string, aside: string) =>
  Effect.sync((): Moved => {
    try {
      fs.renameSync(file, aside);
      return { _tag: "Moved" };
    } catch (error) {
      return codeOf(error) === "ENOENT" ? { _tag: "Gone" } : failureAt(file, error);
    }
  });

export class Silent extends Data.TaggedError("Silent")<{ readonly file: string; readonly isUnfinished?: boolean }> {}

const lost = new Set(["ECONNABORTED", "ECONNRESET", "EHOSTDOWN", "EHOSTUNREACH", "EIO", "ENETDOWN", "ENETUNREACH", "ENODEV", "ENOTCONN", "ENXIO", "ESTALE", "ETIMEDOUT", ...(system === "win32" ? ["EFAULT", "EUNKNOWN"] : [])]);

const isLost = (error: unknown) => lost.has(codeOf(error) ?? "");

export const filesThrough = (answers: (file: string) => Effect.Effect<boolean>) => {
  const through =
    <Rest extends ReadonlyArray<unknown>, A>(use: (file: string, ...rest: Rest) => Effect.Effect<A>) =>
    (file: string, ...rest: Rest): Effect.Effect<A, Silent> =>
      Effect.flatMap(answers(file), (answered) => (answered ? Effect.catchDefect(use(file, ...rest), (defect) => (isLost(defect) ? Effect.fail(new Silent({ file })) : Effect.die(defect))) : Effect.fail(new Silent({ file }))));
  const reachable = (file: string) => Effect.catchDefect(Effect.orElseSucceed(through(inodeOf)(file), () => undefined), () => Effect.succeed(undefined));
  return {
    observe: through(observe),
    generationAt: through(generationAt),
    inodeOf: through(inodeOf),
    isLinked: through(isLinked),
    mayWrite: through(mayWrite),
    stage: through(stage),
    publishVacant: through(publishVacant),
    removeFile: through(removeFile),
    moveAside: through(moveAside),
    isSameFile: (one: string, other: string) => (one === other ? Effect.succeed(true) : Effect.map(Effect.all([reachable(one), reachable(other)], { concurrency: "unbounded" }), ([first, second]) => first !== undefined && first === second)),
    contents: (read: (file: string) => Effect.Effect<Contents>) => (file: string) => Effect.flatMap(answers(file), (answered): Effect.Effect<Contents> => (answered ? read(file) : Effect.succeed({ _tag: "Unreadable" }))),
  };
};

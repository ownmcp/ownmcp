import fs from "node:fs";
import path from "node:path";
import { Effect } from "effect";
import { digestOf } from "./document.ts";

export type Observed =
  | { readonly _tag: "Absent"; readonly directory: boolean }
  | { readonly _tag: "Present"; readonly bytes: Uint8Array; readonly generation: string }
  | { readonly _tag: "Unreadable" };

const codeOf = (error: unknown) => (typeof error === "object" && error !== null && "code" in error && typeof error.code === "string" ? error.code : undefined);

export const generationOf = (file: string | number, bytes: Uint8Array) => {
  const { dev, ino } = typeof file === "number" ? fs.fstatSync(file, { bigint: true }) : fs.statSync(file, { bigint: true });
  return `${dev}:${ino}:${bytes.length}:${digestOf(bytes)}`;
};

const directoryExists = (file: string) => fs.statSync(path.dirname(file), { throwIfNoEntry: false })?.isDirectory() === true;

const read = (file: string): Observed => {
  let descriptor: number;
  try {
    descriptor = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0));
  } catch (error) {
    return codeOf(error) === "ENOENT" ? { _tag: "Absent", directory: directoryExists(file) } : { _tag: "Unreadable" };
  }
  try {
    if (!fs.fstatSync(descriptor).isFile()) return { _tag: "Unreadable" };
    const bytes = new Uint8Array(fs.readFileSync(descriptor));
    return { _tag: "Present", bytes, generation: generationOf(descriptor, bytes) };
  } catch {
    return { _tag: "Unreadable" };
  } finally {
    fs.closeSync(descriptor);
  }
};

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

export type Staged = { readonly _tag: "Staged"; readonly generation: string } | { readonly _tag: "Refused" } | { readonly _tag: "Failed" };

const refusals = new Set(["EACCES", "EPERM", "EROFS"]);

export const isRefusal = (error: unknown) => refusals.has(codeOf(error) ?? "");

export const stage = (file: string, bytes: Uint8Array) =>
  Effect.sync((): Staged => {
    let descriptor: number;
    try {
      descriptor = fs.openSync(file, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o600);
    } catch (error) {
      return isRefusal(error) ? { _tag: "Refused" } : { _tag: "Failed" };
    }
    try {
      fs.writeFileSync(descriptor, bytes);
      fs.fsyncSync(descriptor);
      return { _tag: "Staged", generation: generationOf(descriptor, bytes) };
    } catch {
      return { _tag: "Failed" };
    } finally {
      fs.closeSync(descriptor);
    }
  });

export type Linked = { readonly _tag: "Linked" } | { readonly _tag: "Occupied" } | { readonly _tag: "Failed" };

export const publishVacant = (staged: string, file: string) =>
  Effect.sync((): Linked => {
    try {
      fs.linkSync(staged, file);
    } catch (error) {
      return codeOf(error) === "EEXIST" ? { _tag: "Occupied" } : { _tag: "Failed" };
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

export type Moved = { readonly _tag: "Moved" } | { readonly _tag: "Gone" } | { readonly _tag: "Failed" };

export const moveAside = (file: string, aside: string) =>
  Effect.sync((): Moved => {
    try {
      fs.renameSync(file, aside);
      return { _tag: "Moved" };
    } catch (error) {
      return codeOf(error) === "ENOENT" ? { _tag: "Gone" } : { _tag: "Failed" };
    }
  });

import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { Effect } from "effect";

export const replaceFile = (file: string, text: string) =>
  Effect.tryPromise(async () => {
    const staged = `${file}.${process.pid}.tmp`;
    await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    try {
      await fs.writeFile(staged, text, { mode: 0o600 });
      await fs.rename(staged, file);
    } catch (error) {
      await fs.rm(staged, { force: true });
      throw error;
    }
  });

export const isAbsent = (cause: unknown) => cause instanceof Error && "code" in cause && cause.code === "ENOENT";

export const copyOf = (file: string, bytes: Uint8Array | undefined) => `${file}.unread-${bytes === undefined ? "*" : createHash("sha256").update(bytes).digest("hex").slice(0, 16)}`;

const readIfThere = (file: string) =>
  fs.readFile(file).catch((error: unknown) => {
    if (isAbsent(error)) return undefined;
    throw error;
  });

const synced = async (file: string) => {
  const handle = await fs.open(file, "r+");
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
};

export const keepCopy = (file: string) =>
  Effect.tryPromise(async () => {
    const bytes = await readIfThere(file);
    if (bytes === undefined) return;
    const copy = copyOf(file, bytes);
    const staged = `${copy}.tmp`;
    await fs.rm(staged, { force: true });
    if ((await readIfThere(copy))?.equals(bytes) === true) return;
    const { mode } = await fs.stat(file);
    try {
      await fs.writeFile(staged, bytes, { mode: 0o600, flag: "wx" });
      await synced(staged);
      await fs.chmod(staged, mode);
      await fs.link(staged, copy);
    } finally {
      await fs.rm(staged, { force: true });
    }
  });

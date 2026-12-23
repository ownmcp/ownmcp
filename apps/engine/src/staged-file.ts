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

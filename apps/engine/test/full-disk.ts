import { Database } from "bun:sqlite";
import { spyOn } from "bun:test";
import fs from "node:fs";
import promises from "node:fs/promises";
import path from "node:path";
import { scratch } from "./harness.ts";

const volume = process.env["OWNMCP_TEST_FULL_VOLUME"];

const recorded = {
  SQLITE_FULL: { message: "database or disk is full", errno: 13 },
  SQLITE_IOERR_SHMSIZE: { message: "disk I/O error", errno: 4874 },
} as const;

type Refusal = keyof typeof recorded | "files" | "saves";

const refusing = (full: () => Refusal | undefined) => {
  const { exec, query } = Database.prototype;
  const { writeSync, writeFileSync } = fs;
  const { writeFile } = promises;
  const written = (by: "files" | "saves") => {
    const refusal = full();
    if (refusal !== undefined && (refusal !== "saves" || by === "saves")) throw Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC", errno: -28, syscall: "write" });
  };
  const stored = () => {
    const code = full();
    if (code !== undefined && code !== "files" && code !== "saves") throw Object.assign(new Error(recorded[code].message), { name: "SQLiteError", code, errno: recorded[code].errno });
  };
  const spies = [
    spyOn(fs, "writeSync").mockImplementation(((...args: Parameters<typeof writeSync>) => {
      written("files");
      return writeSync(...args);
    }) as typeof writeSync),
    spyOn(fs, "writeFileSync").mockImplementation((...args) => {
      written("files");
      writeFileSync(...args);
    }),
    spyOn(promises, "writeFile").mockImplementation(async (...args) => {
      if (full() !== undefined) await writeFile(args[0], "");
      written("saves");
      return writeFile(...args);
    }),
    spyOn(Database.prototype, "exec").mockImplementation(function (this: Database, ...args) {
      stored();
      return exec.apply(this, args);
    }),
    spyOn(Database.prototype, "query").mockImplementation(function (this: Database, sql: string) {
      const statement = query.call(this, sql);
      const run = statement.run.bind(statement);
      statement.run = (...args) => {
        stored();
        return run(...args);
      };
      return statement;
    } as typeof query),
  ];
  return () => {
    for (const spy of spies) spy.mockRestore();
  };
};

const filled = (file: string) => {
  const filler = fs.openSync(file, "w");
  try {
    for (;;) fs.writeSync(filler, new Uint8Array(4096));
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "ENOSPC")) throw error;
  } finally {
    fs.closeSync(filler);
  }
};

export type Disk = { readonly root: string; readonly fill: (refusal?: Refusal) => void; readonly free: () => void };

export const onDisk = async <A>(label: string, use: (disk: Disk) => Promise<A>): Promise<A> => {
  if (volume === undefined) {
    let full: Refusal | undefined;
    const restore = refusing(() => full);
    try {
      return await use({ root: scratch(label), fill: (refusal = "SQLITE_FULL") => void (full = refusal), free: () => void (full = undefined) });
    } finally {
      restore();
    }
  }
  const base = fs.mkdtempSync(path.join(volume, `${label}-`));
  const filler = path.join(base, "filler");
  const root = path.join(base, "root");
  fs.mkdirSync(root);
  try {
    return await use({ root, fill: () => filled(filler), free: () => fs.rmSync(filler, { force: true }) });
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
};

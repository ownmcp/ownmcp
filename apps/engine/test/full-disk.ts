import { Database } from "bun:sqlite";
import { spyOn } from "bun:test";
import fs from "node:fs";
import promises from "node:fs/promises";
import path from "node:path";
import type { Carrier } from "@ownmcp.dev/mirror/carrier";
import { scratch } from "./harness.ts";
import { nativeCarrier } from "./mirror-start.ts";

const volume = process.env["OWNMCP_TEST_FULL_VOLUME"];

export const onVolume = volume !== undefined;

const recorded = {
  SQLITE_FULL: { message: "database or disk is full", errno: 13 },
  SQLITE_IOERR_SHMSIZE: { message: "disk I/O error", errno: 4874 },
  SQLITE_CANTOPEN: { message: "unable to open database file", errno: 14 },
} as const;

type Refusal = keyof typeof recorded | "files" | "saves" | "entries";

const noSpace = (syscall: string) => Object.assign(new Error(`ENOSPC: no space left on device, ${syscall}`), { code: "ENOSPC", errno: -28, syscall });

const refusing = (full: () => Refusal | undefined, writing: () => void) => {
  const { exec, query } = Database.prototype;
  const { openSync, linkSync, renameSync, writeSync, writeFileSync } = fs;
  const { writeFile } = promises;
  const written = (by: "files" | "saves") => {
    writing();
    const refusal = full();
    if (refusal !== undefined && (refusal !== "saves" || by === "saves")) throw noSpace("write");
  };
  const entered = (syscall: string) => {
    if (full() === "entries") throw noSpace(syscall);
  };
  const stored = () => {
    writing();
    const code = full();
    if (code !== undefined && code !== "files" && code !== "saves" && code !== "entries") throw Object.assign(new Error(recorded[code].message), { name: "SQLiteError", code, errno: recorded[code].errno });
  };
  const spies = [
    spyOn(fs, "openSync").mockImplementation((...args) => {
      if (typeof args[1] === "number" && (args[1] & fs.constants.O_CREAT) !== 0) entered("open");
      return openSync(...args);
    }),
    spyOn(fs, "linkSync").mockImplementation((...args) => {
      entered("link");
      linkSync(...args);
    }),
    spyOn(fs, "renameSync").mockImplementation((...args) => {
      entered("rename");
      renameSync(...args);
    }),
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

type Native = Carrier["Service"];

type Connection = Parameters<Native["close"]>[0];

const refused = (code: number, extended: number, message: string, operation: string, osErrno = process.platform === "win32" ? 112 : 28) =>
  Object.assign(new Error(message), { code, extendedCode: extended, errno: extended, osErrno, operation });

const noEntries = (refusal: Refusal | undefined) => refusal === "entries" || refusal === "SQLITE_CANTOPEN";

const refusingCarrier = (full: () => Refusal | undefined, writing: () => void): Native => {
  const statements = new Map<unknown, { readonly connection: Connection; readonly text: string }>();
  const begun = new Map<Connection, unknown>();
  const changes = (connection: Connection) => {
    const counted = nativeCarrier.prepare(connection, "SELECT total_changes()");
    try {
      return nativeCarrier.values(counted)[0]?.[0];
    } finally {
      nativeCarrier.finalize(counted);
    }
  };
  const opening = (open: Native["create"]): Native["create"] => (file, key) => {
    if (noEntries(full())) throw refused(14, 14, "unable to open database file", "verify", 2);
    if (full() !== undefined) throw refused(10, 4874, "disk I/O error", "verify");
    return open(file, key);
  };
  const ran = (statement: unknown) => {
    const known = statements.get(statement);
    if (known === undefined) return;
    const { connection, text } = known;
    if (text.startsWith("BEGIN")) begun.set(connection, changes(connection));
    const writes = text === "COMMIT" ? begun.get(connection) !== changes(connection) : !nativeCarrier.inTransaction(connection) && /^(INSERT|UPDATE|DELETE)/u.test(text);
    if (!writes) return;
    writing();
    if (full() !== undefined && !noEntries(full())) throw refused(13, 13, "database or disk is full", "step");
  };
  return {
    ...nativeCarrier,
    openExisting: opening(nativeCarrier.openExisting),
    create: opening(nativeCarrier.create),
    prepare: (connection, text) => {
      const statement = nativeCarrier.prepare(connection, text);
      statements.set(statement, { connection, text });
      return statement;
    },
    run: (statement, params) => (ran(statement), nativeCarrier.run(statement, params)),
    all: (statement, params) => (ran(statement), nativeCarrier.all(statement, params)),
    values: (statement, params) => (ran(statement), nativeCarrier.values(statement, params)),
  };
};

const untilFull = (grow: (step: number) => void) => {
  try {
    for (let step = 0; ; step++) grow(step);
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "ENOSPC")) throw error;
  }
};

const filled = (folder: string, refusal: Refusal) => {
  fs.mkdirSync(folder);
  if (noEntries(refusal)) return untilFull((step) => fs.closeSync(fs.openSync(path.join(folder, `${step}`), "w")));
  const filler = fs.openSync(path.join(folder, "bytes"), "w");
  try {
    untilFull(() => fs.writeSync(filler, new Uint8Array(4096)));
  } finally {
    fs.closeSync(filler);
  }
};

export type Disk = { readonly root: string; readonly carrier: Native; readonly fill: (refusal?: Refusal) => void; readonly fillAtWrite: (count: number) => void; readonly met: () => boolean; readonly free: () => void };

const watched = async <A>(root: string, full: () => Refusal | undefined, { fill, free }: Pick<Disk, "fill" | "free">, use: (disk: Disk) => Promise<A>): Promise<A> => {
  let left = 0;
  let met = false;
  const writing = () => {
    if (left === 0) return;
    left -= 1;
    if (left > 0) return;
    met = true;
    fill();
  };
  const restore = refusing(full, writing);
  const freed = () => {
    left = 0;
    free();
  };
  try {
    return await use({ root, carrier: refusingCarrier(full, writing), fill, fillAtWrite: (count) => void (left = count), met: () => met, free: freed });
  } finally {
    restore();
  }
};

export const onDisk = async <A>(label: string, use: (disk: Disk) => Promise<A>): Promise<A> => {
  if (volume === undefined) {
    let full: Refusal | undefined;
    return watched(scratch(label), () => full, { fill: (refusal = "SQLITE_FULL") => void (full = refusal), free: () => void (full = undefined) }, use);
  }
  const base = fs.mkdtempSync(path.join(volume, `${label}-`));
  const filler = path.join(base, "filler");
  const root = path.join(base, "root");
  fs.mkdirSync(root);
  try {
    return await watched(root, () => undefined, { fill: (refusal = "SQLITE_FULL") => filled(filler, refusal), free: () => fs.rmSync(filler, { recursive: true, force: true }) }, use);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
};

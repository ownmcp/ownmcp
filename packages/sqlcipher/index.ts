import { existsSync } from "node:fs";
import { addonFile } from "./build.ts";

declare const connectionBrand: unique symbol;
declare const statementBrand: unique symbol;

export type Connection = { readonly [connectionBrand]: true };
export type Statement = { readonly [statementBrand]: true };
export type Value = null | number | bigint | string | Uint8Array;
export type Row = { readonly [column: string]: Value };

export interface RunResult {
  readonly changes: number;
  readonly lastInsertRowid: number | bigint;
}

export interface Info {
  readonly sourceId: string;
  readonly libVersion: string;
  readonly cipherVersion: string;
  readonly cipherProvider: string;
  readonly codec: boolean;
  readonly fts5: boolean;
  readonly memoryTempStore: boolean;
  readonly nodeApiBuilt: number;
  readonly nodeApiRuntime: number;
}

export interface Stats {
  readonly connections: number;
  readonly statements: number;
}

export interface Carrier {
  readonly path: string;
  readonly openExisting: (path: string, key: Uint8Array) => Connection;
  readonly create: (path: string, key: Uint8Array) => Connection;
  readonly close: (connection: Connection) => void;
  readonly prepare: (connection: Connection, sql: string) => Statement;
  readonly run: (statement: Statement, params?: ReadonlyArray<unknown>) => RunResult;
  readonly all: (statement: Statement, params?: ReadonlyArray<unknown>) => ReadonlyArray<Row>;
  readonly values: (statement: Statement, params?: ReadonlyArray<unknown>) => ReadonlyArray<ReadonlyArray<Value>>;
  readonly finalize: (statement: Statement) => void;
  readonly inTransaction: (connection: Connection) => boolean;
  readonly stats: () => Stats;
  readonly info: () => Info;
}

type Native = Omit<Carrier, "path">;

export class BindRefused extends Error {
  readonly code = 20;
  readonly operation = "bind";
}

const wellFormed = (params: ReadonlyArray<unknown> = []) => {
  const snapshot = Array.from(params);
  if (snapshot.some((value) => typeof value === "string" && !value.isWellFormed())) throw new BindRefused("a text parameter holds a lone surrogate");
  return snapshot;
};

export const loadCarrier = (file = addonFile()): Carrier => {
  if (!existsSync(file)) throw new Error(`the SQLCipher addon is missing at ${file}; run bun packages/sqlcipher/build.ts`);
  const module: { exports: Partial<Native> } = { exports: {} };
  process.dlopen(module, file);
  const native = module.exports as Native;
  return {
    path: file,
    openExisting: native.openExisting,
    create: native.create,
    close: native.close,
    prepare: native.prepare,
    finalize: native.finalize,
    inTransaction: native.inTransaction,
    stats: native.stats,
    info: native.info,
    run: (statement, params) => native.run(statement, wellFormed(params)),
    all: (statement, params) => native.all(statement, wellFormed(params)),
    values: (statement, params) => native.values(statement, wellFormed(params)),
  };
};

export const carrier: Carrier = loadCarrier();

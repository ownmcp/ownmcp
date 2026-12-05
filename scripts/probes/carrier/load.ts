import { createRequire } from "node:module";

type Connection = { readonly connection: unique symbol };
type Statement = { readonly statement: unique symbol };
type Value = null | number | bigint | string | Uint8Array;

export interface Carrier {
  readonly openExisting: (path: string, key: Uint8Array) => Connection;
  readonly create: (path: string, key: Uint8Array) => Connection;
  readonly close: (db: Connection) => void;
  readonly prepare: (db: Connection, sql: string) => Statement;
  readonly all: (statement: Statement, params?: ReadonlyArray<Value>) => Array<Record<string, Value>>;
  readonly run: (statement: Statement, params?: ReadonlyArray<Value>) => { changes: number; lastInsertRowid: bigint };
  readonly finalize: (statement: Statement) => void;
  readonly version: () => string;
}

const addon = process.env.CARRIER_ADDON;
if (!addon) throw new Error("CARRIER_ADDON is not set");
export const carrier: Carrier = createRequire(import.meta.url)(addon);
export { hexOf, keyOf } from "./load-key.ts";

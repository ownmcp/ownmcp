import type { Carrier } from "@ownmcp.dev/sqlcipher";
import "../store-worker.ts";

export interface Misreading {
  readonly times: number;
  readonly failures: ReadonlyArray<string>;
}

const { times, failures }: Misreading = JSON.parse(process.argv.at(-1) ?? "");
let left = times;

const load = process.dlopen.bind(process);

process.dlopen = (module: { exports: Partial<Carrier> }, file: string) => {
  load(module, file);
  const own = module.exports as Carrier;
  const prepared = new WeakMap<object, string>();
  const misreading: Pick<Carrier, "prepare" | "all"> = {
    prepare: (connection, sql) => {
      const statement = own.prepare(connection, sql);
      prepared.set(statement, sql);
      return statement;
    },
    all: (statement, params) => {
      const sql = prepared.get(statement);
      if (sql === "PRAGMA cipher_integrity_check") return failures.map((failure) => ({ cipher_integrity_check: failure }));
      if (left > 0 && sql?.startsWith("PRAGMA integrity_check")) {
        left -= 1;
        throw Object.assign(new Error("database disk image is malformed"), { code: 11 });
      }
      return own.all(statement, params);
    },
  };
  module.exports = Object.setPrototypeOf(misreading, own);
};

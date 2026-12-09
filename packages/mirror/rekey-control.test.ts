import { expect, test } from "bun:test";
import path from "node:path";
import { carrier, keyOf, optionsOf, scratch, withStore, write, bodies } from "./test/support.ts";

const literal = (key: Uint8Array) => `x'${Buffer.from(key).toString("hex")}'`;

const attempt = (run: () => void) => {
  try {
    run();
    return "ok";
  } catch (error) {
    return error instanceof Error && "code" in error ? `error ${String(error.code)}` : "error";
  }
};

test(`a rekey blocked by a locked writer on SQLCipher ${carrier.info().cipherVersion} reports an error, and the store keeps its old key`, async () => {
  await scratch(async (root) => {
    const file = path.join(root, "store.db");
    await withStore(optionsOf(file, { generation: "fresh" }), write("zebra before"));
    const writer = carrier.openExisting(file, keyOf(1));
    const rekeying = carrier.openExisting(file, keyOf(1));
    const run = (connection: typeof writer, sql: string) => {
      const statement = carrier.prepare(connection, sql);
      try {
        carrier.run(statement);
      } finally {
        carrier.finalize(statement);
      }
    };
    run(writer, "BEGIN IMMEDIATE");
    run(writer, "INSERT INTO messages (body) VALUES ('held write')");
    const rekey = attempt(() => run(rekeying, `PRAGMA rekey = "${literal(keyOf(2))}"`));
    run(writer, "ROLLBACK");
    carrier.close(writer);
    carrier.close(rekeying);
    const reopened = await withStore(optionsOf(file), bodies);
    expect({ rekey: rekey.startsWith("error"), reopened }).toEqual({ rekey: true, reopened: ["zebra before"] });
  });
});

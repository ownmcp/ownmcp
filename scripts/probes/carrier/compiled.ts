import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { carrier, keyOf } from "./load.ts";

const target = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "compiled-")), "store.db");
const db = carrier.create(target, keyOf(5));
for (const sql of ["CREATE TABLE t(v TEXT)", "INSERT INTO t VALUES ('compiled')"]) {
  const write = carrier.prepare(db, sql);
  carrier.run(write);
  carrier.finalize(write);
}
const statement = carrier.prepare(db, "SELECT v FROM t");
const rows = carrier.all(statement);
carrier.finalize(statement);
carrier.close(db);
const reopened = carrier.openExisting(target, keyOf(5));
carrier.close(reopened);
console.log(JSON.stringify({ version: carrier.version(), rows, executable: process.execPath }));

import { carrier, keyOf } from "./load.ts";

const [path, mode, phase] = process.argv.slice(2);
const db = carrier.openExisting(path, keyOf(1));
for (const sql of [`PRAGMA journal_mode=${mode}`, "PRAGMA synchronous=FULL"]) carrier.all(carrier.prepare(db, sql));
const insert = carrier.prepare(db, "INSERT INTO t(v) VALUES (?)");
const begin = carrier.prepare(db, "BEGIN IMMEDIATE");
const commit = carrier.prepare(db, "COMMIT");
carrier.run(begin);
for (let i = 0; i < 100; i++) carrier.run(insert, [`committed ${i}`]);
carrier.run(commit);
if (phase === "partial") {
  carrier.run(begin);
  for (let i = 0; i < 100; i++) carrier.run(insert, [`partial ${i}`]);
}
process.stdout.write("ready\n");
process.kill(process.pid, "SIGKILL");

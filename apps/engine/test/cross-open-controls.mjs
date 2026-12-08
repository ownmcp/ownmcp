import { isDeepStrictEqual } from "node:util";
import Multiple from "better-sqlite3-multiple-ciphers";
import Signal from "@signalapp/sqlcipher";

const hex = Buffer.from(new Uint8Array(32).map((_, index) => (9 * 31 + index * 7) & 0xff)).toString("hex");
const expected = { rows: [{ id: 1, body: "one" }, { id: 2, body: "two" }], hits: [{ rowid: 2 }] };

const readers = {
  "Signal 4.1.0": (file) => {
    const database = new Signal(file);
    database.pragma(`key = "x'${hex}'"`);
    return database;
  },
  "better-sqlite3-multiple-ciphers 13.2.0 (legacy=4)": (file) => {
    const database = new Multiple(file, { fileMustExist: true });
    database.pragma("cipher = 'sqlcipher'");
    database.pragma("legacy = 4");
    database.pragma(`key = "x'${hex}'"`);
    return database;
  },
};

let failures = 0;
for (const file of process.argv.slice(2)) {
  for (const [reader, open] of Object.entries(readers)) {
    const observed = (() => {
      try {
        const database = open(file);
        try {
          return { rows: database.prepare("SELECT id, body FROM t ORDER BY id").all(), hits: database.prepare("SELECT rowid FROM f WHERE f MATCH 'two'").all() };
        } finally {
          database.close();
        }
      } catch (error) {
        return { error: String(error) };
      }
    })();
    const passed = isDeepStrictEqual(JSON.parse(JSON.stringify(observed)), expected);
    if (!passed) failures++;
    console.log(`${passed ? "PASS" : "FAIL"} ${reader} reads ${file}: ${JSON.stringify(observed)}`);
  }
}
process.exit(failures === 0 && process.argv.length > 2 ? 0 : 1);

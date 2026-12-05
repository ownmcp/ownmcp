import { createRequire } from "node:module";

const require = createRequire(`${process.cwd()}/package.json`);
const Database = require("@signalapp/sqlcipher").default;
const db = new Database(process.env.SIGNAL_DB);
db.exec(`PRAGMA key = "x'${process.env.KEY}'"`);
db.exec("CREATE TABLE t(id INTEGER PRIMARY KEY, v TEXT NOT NULL); INSERT INTO t(v) VALUES ('one'), ('two');");
console.log(db.prepare("PRAGMA cipher_version").all(), db.prepare("PRAGMA cipher_provider").all());
db.close();

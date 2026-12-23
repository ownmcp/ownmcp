import fs from "node:fs";
import path from "node:path";
import { Effect } from "effect";
import { stage } from "../src/clients/files.ts";

const directory = process.argv[2] ?? "";

const probe = fs.openSync(path.join(directory, "limit"), "wx");
const limit = fs.writeSync(probe, new Uint8Array(1024 * 1024));
fs.closeSync(probe);

const staged = (name: string, length: number) => Effect.runSync(stage(path.join(directory, name), new Uint8Array(length)))._tag;

console.log(JSON.stringify({ atLimit: staged("whole", limit), overLimit: staged("part", limit + 1) }));

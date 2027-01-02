import fs from "node:fs";
import { Schema } from "effect";
import { proof, ready } from "./reach-mode.ts";

const decodePath = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.String));

const touch = (file: string) =>
  fs.promises
    .open(file, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0))
    .then((handle) => handle.close())
    .catch(() => fs.promises.stat(file))
    .catch(() => undefined);

const say = (line: string) => fs.writeSync(1, `${line}\n`);

const answer = async (line: string) => {
  const space = line.indexOf(" ");
  const file = decodePath(line.slice(space + 1));
  if (file !== proof) await touch(file);
  say(line.slice(0, space));
};

export const runReachHelper = () => {
  let held = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (piece) => {
    const lines = `${held}${piece}`.split("\n");
    held = lines.pop() ?? "";
    for (const line of lines) void answer(line);
  });
  process.stdin.once("end", () => process.exit(0));
  say(ready);
};

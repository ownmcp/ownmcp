import fs from "node:fs";
import path from "node:path";
import { Schema } from "effect";

const Paths = Schema.fromJsonString(Schema.Array(Schema.String));

const touch = (file: string) =>
  fs.promises
    .open(file, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0))
    .then((handle) => handle.close())
    .catch(() => fs.promises.stat(path.dirname(file)))
    .catch(() => undefined);

const answer = async (line: string) => {
  const paths = Schema.decodeUnknownSync(Paths)(line);
  await Promise.all(
    paths.map(async (file, index) => {
      await touch(file);
      fs.writeSync(1, `${index}\n`);
    }),
  );
  process.exit(0);
};

export const runReachHelper = () => {
  let held = "";
  let isAsked = false;
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (piece) => {
    held += piece;
    const end = held.indexOf("\n");
    if (isAsked || end < 0) return;
    isAsked = true;
    void answer(held.slice(0, end));
  });
  process.stdin.once("end", () => process.exit(0));
};

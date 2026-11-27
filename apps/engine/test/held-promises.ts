import { heapStats } from "bun:jsc";
import { type Duplex, openSession, piece } from "../src/session.ts";

const pieces = Number(process.argv[2]);

const livePromises = () => {
  Bun.gc(true);
  return heapStats().objectTypeCounts.Promise ?? 0;
};

let written = 0;
const duplex: Duplex = {
  readable: new ReadableStream(),
  write: () => {
    written += 1;
    return Promise.resolve();
  },
  destroy: () => undefined,
};
const session = openSession(duplex, 60_000);
const writer = session.streams.writable.getWriter();
const before = livePromises();
await writer.write(new Uint8Array(pieces * piece));
console.log(JSON.stringify({ written, grown: livePromises() - before }));
session.forceEnd();

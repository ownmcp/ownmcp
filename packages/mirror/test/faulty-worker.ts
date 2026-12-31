import { loadCarrier } from "@ownmcp.dev/sqlcipher";
import type { Reply, Request } from "../store-worker.ts";

declare const self: Worker;

const fault = process.argv.at(-1);

self.onmessage = ({ data: { place } }: MessageEvent<Request>) => {
  if (fault === "hangs") Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
  if (fault === "dies" && place !== undefined) {
    const carrier = loadCarrier(place.addon);
    carrier.all(carrier.prepare(carrier.openExisting(place.file, place.key), "PRAGMA wal_checkpoint(PASSIVE)"));
    process.exit(1);
  }
  postMessage({ answer: { _tag: "Failed" }, isOpen: false } satisfies Reply);
};

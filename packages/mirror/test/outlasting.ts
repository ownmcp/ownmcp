import { readdirSync, readlinkSync } from "node:fs";
import { storeWorker } from "../store-thread.ts";
import type { Request } from "../store-worker.ts";

export const openFilesOf = (file: string) =>
  process.platform === "linux"
    ? readdirSync("/proc/self/fd").filter((handle) => {
        try {
          return readlinkSync(`/proc/self/fd/${handle}`).startsWith(file);
        } catch {
          return false;
        }
      }).length
    : 0;

export const outlasting = () => {
  const proving = Promise.withResolvers<void>();
  const open = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const gone = Promise.withResolvers<void>();
  const worker = () => {
    const own = storeWorker();
    own.addEventListener("close", () => gone.resolve());
    own.addEventListener("message", () => open.resolve());
    const send = own.postMessage.bind(own);
    return Object.assign(own, {
      postMessage: (request: Request, transfer: Array<Bun.Transferable>) => {
        if (request.job._tag === "Close") void release.promise.then(() => send(request, transfer));
        else send(request, transfer);
        if (request.job._tag === "Prove") proving.resolve();
      },
    });
  };
  return { worker, proving: proving.promise, open: open.promise, release: release.resolve, gone: gone.promise };
};

import { existsSync } from "node:fs";
import { Effect } from "effect";
import { pipeOf } from "../src/endpoint.ts";
import { win32 } from "../src/windows/ffi.ts";
import { currentUserSid, listenPipe } from "../src/windows/pipe.ts";

const [name, release] = process.argv.slice(2);
if (name === undefined || release === undefined) throw new Error("usage: held-pipe-engine.ts <pipe name> <file that releases it>");

const api = win32();
const { CreateNamedPipeW } = api;
Object.assign(api, {
  CreateNamedPipeW: (...given: Parameters<typeof CreateNamedPipeW>) => {
    const handle = CreateNamedPipeW(...given);
    while (!existsSync(release)) Bun.sleepSync(20);
    return handle;
  },
});

await Effect.runPromise(listenPipe(pipeOf(name, currentUserSid()), (duplex) => duplex.destroy(), () => undefined));
setTimeout(() => process.exit(1), 100_000);

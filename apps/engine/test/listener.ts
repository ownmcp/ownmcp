import { Effect } from "effect";
import { socketIn } from "../src/endpoint.ts";
import { listenSocket } from "../src/socket.ts";

const [directory] = process.argv.slice(2);
if (directory === undefined) throw new Error("usage: listener.ts <data directory>");
await Effect.runPromise(listenSocket(socketIn(directory), (duplex) => duplex.destroy(), () => undefined));
console.log("listening");
setInterval(() => undefined, 60_000);

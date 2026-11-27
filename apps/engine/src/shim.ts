import { Effect } from "effect";
import { type Endpoint, endpoint } from "./endpoint.ts";
import { DesktopAppNotRunning, EndpointUnavailable, OutputUnread } from "./errors.ts";
import { startDesktopApp } from "./launch.ts";
import { type Duplex, endMarker, paced } from "./session.ts";
import { connect } from "./transport.ts";
import { stdoutPipe } from "./windows/pipe.ts";

const startWindow = 10_000;
const retryInterval = 100;

const reached = (target: Endpoint) =>
  Effect.gen(function* () {
    const first = yield* connect(target);
    if (first !== "absent") return first;
    if (!(yield* startDesktopApp)) return yield* new DesktopAppNotRunning();
    const deadline = Date.now() + startWindow;
    while (Date.now() < deadline) {
      yield* Effect.sleep(retryInterval);
      const next = yield* connect(target);
      if (next !== "absent") return next;
    }
    return yield* new DesktopAppNotRunning();
  });

type Write = (bytes: Uint8Array) => Promise<void>;

const streamWrite: Write = (bytes) =>
  new Promise((resolve, reject) => {
    process.stdout.write(bytes, (error) => (error ? reject(error) : resolve()));
  });

const stdout = (): Write => {
  process.stdout.on("error", () => undefined);
  return (process.platform === "win32" ? stdoutPipe() : undefined) ?? streamWrite;
};

const forwardInput = async (duplex: Duplex) => {
  for await (const chunk of process.stdin) await duplex.write(chunk);
  await duplex.write(Uint8Array.of(endMarker));
};

export const forwardOutput = async (readable: ReadableStream<Uint8Array>, write: Write, grace: number) => {
  try {
    for await (const chunk of readable) {
      const marker = chunk.indexOf(endMarker);
      if (!(await paced(write, marker === -1 ? chunk : chunk.subarray(0, marker), grace).catch(() => false))) return "unread";
      if (marker !== -1) return "ended";
    }
  } catch {
    return "lost";
  }
  return "lost";
};

export const stdio = Effect.fnUntraced(function* (grace: number) {
  const target = endpoint();
  const duplex = yield* reached(target);
  forwardInput(duplex).catch(() => undefined);
  const forwarded = yield* Effect.promise(() => forwardOutput(duplex.readable, stdout(), grace));
  duplex.destroy();
  if (forwarded === "lost") return yield* new EndpointUnavailable({ endpoint: target.path, reason: "the engine closed the connection before the session ended" });
  if (forwarded === "unread") return yield* new OutputUnread();
});

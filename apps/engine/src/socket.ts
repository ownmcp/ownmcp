import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { Effect } from "effect";
import type { SocketEndpoint } from "./endpoint.ts";
import { EndpointUnavailable, EndpointUnsafe, EngineAlreadyRunning } from "./errors.ts";
import { lockError } from "./posix/ffi.ts";
import type { Duplex } from "./session.ts";
import { system } from "./system.ts";

export type Listener = { readonly close: () => void };

const user = () => process.getuid?.();

const modeOf = (stats: fs.Stats) => stats.mode & 0o777;

const octal = (mode: number) => mode.toString(8).padStart(3, "0");

const reasonOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

const statOf = (file: string) => Effect.try({ try: () => fs.lstatSync(file, { throwIfNoEntry: false }), catch: (error) => new EndpointUnavailable({ endpoint: file, reason: reasonOf(error) }) });

const owned = (file: string, stats: fs.Stats, kind: string, expected: boolean, mode: number) =>
  !expected
    ? new EndpointUnsafe({ path: file, reason: `is not a ${kind}` })
    : stats.uid !== user()
      ? new EndpointUnsafe({ path: file, reason: "belongs to another user" })
      : modeOf(stats) !== mode
        ? new EndpointUnsafe({ path: file, reason: `has mode ${octal(modeOf(stats))}, not ${octal(mode)}` })
        : undefined;

export const checkDirectory = Effect.fnUntraced(function* (directory: string) {
  const stats = yield* statOf(directory);
  if (stats === undefined) return yield* new EndpointUnsafe({ path: directory, reason: "does not exist" });
  const refusal = owned(directory, stats, "directory", stats.isDirectory(), 0o700);
  if (refusal !== undefined) return yield* refusal;
});

const pathLimit = system === "darwin" ? 103 : 107;

const checkLength = (endpoint: SocketEndpoint) => {
  const bytes = Buffer.byteLength(endpoint.path);
  return bytes > pathLimit ? Effect.fail(new EndpointUnavailable({ endpoint: endpoint.path, reason: `the socket path has ${bytes} bytes, over the limit of ${pathLimit}` })) : Effect.void;
};

const checkSocket = Effect.fnUntraced(function* (file: string) {
  const stats = yield* statOf(file);
  if (stats === undefined) return "absent" as const;
  const refusal = owned(file, stats, "socket", stats.isSocket(), 0o600);
  if (refusal !== undefined) return yield* refusal;
  return stats.ino;
});

const prepareDirectory = (endpoint: SocketEndpoint) =>
  Effect.try({
    try: () => {
      fs.mkdirSync(path.dirname(endpoint.directory), { recursive: true });
      if (!fs.existsSync(endpoint.directory)) fs.mkdirSync(endpoint.directory, { mode: 0o700 });
    },
    catch: (error) => new EndpointUnavailable({ endpoint: endpoint.path, reason: reasonOf(error) }),
  }).pipe(Effect.andThen(checkDirectory(endpoint.directory)));

const socketDuplex = (socket: net.Socket): Duplex => {
  let ended = false;
  const readable = new ReadableStream<Uint8Array>({
    start: (controller) => {
      const finish = () => {
        if (ended) return;
        ended = true;
        controller.close();
      };
      socket.on("data", (chunk: Uint8Array) => {
        if (ended) return;
        controller.enqueue(chunk);
        if ((controller.desiredSize ?? 0) <= 0) socket.pause();
      });
      socket.on("end", finish);
      socket.on("close", finish);
      socket.on("error", finish);
    },
    pull: () => {
      socket.resume();
    },
    cancel: () => {
      ended = true;
      socket.destroy();
    },
  });
  return {
    readable,
    write: (chunk) =>
      new Promise((resolve, reject) => {
        socket.write(chunk, (error) => (error ? reject(error) : resolve()));
      }),
    destroy: () => socket.destroy(),
  };
};

const dial = (endpoint: SocketEndpoint) =>
  Effect.callback<net.Socket | "absent", EndpointUnavailable>((resume) => {
    const socket = net.connect({ path: endpoint.path, allowHalfOpen: true });
    const refused = (error: NodeJS.ErrnoException) => {
      socket.destroy();
      resume(
        error.code === "ECONNREFUSED" || error.code === "ENOENT"
          ? Effect.succeed("absent")
          : Effect.fail(new EndpointUnavailable({ endpoint: endpoint.path, reason: reasonOf(error) })),
      );
    };
    socket.once("error", refused);
    socket.once("connect", () => {
      socket.off("error", refused);
      resume(Effect.succeed(socket));
    });
    return Effect.sync(() => socket.destroy());
  });

export const connectSocket = Effect.fnUntraced(function* (endpoint: SocketEndpoint) {
  yield* checkLength(endpoint);
  if ((yield* statOf(endpoint.directory)) === undefined) return "absent" as const;
  yield* checkDirectory(endpoint.directory);
  if ((yield* checkSocket(endpoint.path)) === "absent") return "absent" as const;
  const socket = yield* dial(endpoint);
  return socket === "absent" ? socket : socketDuplex(socket);
});

const errnoName = (error: number) => Object.entries(os.constants.errno).find(([, value]) => value === error)?.[0] ?? `errno ${error}`;

export const lockFailure = (endpoint: SocketEndpoint, descriptor: number) => {
  const error = lockError(descriptor);
  if (error === undefined) return undefined;
  if (error === os.constants.errno.EWOULDBLOCK || error === os.constants.errno.EAGAIN) return new EngineAlreadyRunning({ endpoint: endpoint.path });
  return new EndpointUnavailable({ endpoint: endpoint.path, reason: `the lock on ${endpoint.lock} failed with ${errnoName(error)}` });
};

const takeLock = Effect.fnUntraced(function* (endpoint: SocketEndpoint) {
  const descriptor = yield* Effect.try({
    try: () => fs.openSync(endpoint.lock, fs.constants.O_RDWR | fs.constants.O_CREAT | fs.constants.O_NOFOLLOW, 0o600),
    catch: (error) =>
      error instanceof Error && "code" in error && error.code === "ELOOP" ? new EndpointUnsafe({ path: endpoint.lock, reason: "is not a regular file" }) : new EndpointUnavailable({ endpoint: endpoint.path, reason: reasonOf(error) }),
  });
  const stats = fs.fstatSync(descriptor);
  const failure = owned(endpoint.lock, stats, "regular file", stats.isFile(), 0o600) ?? lockFailure(endpoint, descriptor);
  if (failure === undefined) return descriptor;
  fs.closeSync(descriptor);
  return yield* failure;
});

const bind = (endpoint: SocketEndpoint, file: string, server: net.Server, report: (error: Error) => void) =>
  Effect.callback<void, EngineAlreadyRunning | EndpointUnavailable>((resume) => {
    const previous = process.umask(0o177);
    const refused = (error: NodeJS.ErrnoException) => {
      process.umask(previous);
      resume(
        Effect.fail(
          error.code === "EADDRINUSE" ? new EngineAlreadyRunning({ endpoint: endpoint.path }) : new EndpointUnavailable({ endpoint: endpoint.path, reason: reasonOf(error) }),
        ),
      );
    };
    server.once("error", refused);
    server.listen(file, () => {
      server.off("error", refused);
      server.on("error", report);
      process.umask(previous);
      resume(Effect.void);
    });
  });

const fileStep = <A>(endpoint: SocketEndpoint, step: () => A) => Effect.try({ try: step, catch: (error) => new EndpointUnavailable({ endpoint: endpoint.path, reason: reasonOf(error) }) });

export const listenSocket = Effect.fnUntraced(function* (endpoint: SocketEndpoint, accept: (duplex: Duplex) => void, report: (error: Error) => void) {
  yield* checkLength(endpoint);
  yield* prepareDirectory(endpoint);
  const lock = yield* takeLock(endpoint);
  const served = Effect.gen(function* () {
    yield* checkSocket(endpoint.path);
    const staged = path.join(endpoint.directory, "engine.new");
    yield* fileStep(endpoint, () => fs.rmSync(staged, { force: true }));
    const server = net.createServer({ allowHalfOpen: true }, (socket) => accept(socketDuplex(socket)));
    yield* bind(endpoint, staged, server, report);
    const inode = yield* fileStep(endpoint, () => {
      fs.chmodSync(staged, 0o600);
      fs.renameSync(staged, endpoint.path);
    }).pipe(
      Effect.andThen(checkSocket(endpoint.path)),
      Effect.onError(() => Effect.sync(() => server.close())),
    );
    const listener: Listener = {
      close: () => {
        server.close();
        if (fs.lstatSync(endpoint.path, { throwIfNoEntry: false })?.ino === inode) fs.rmSync(endpoint.path, { force: true });
        fs.closeSync(lock);
      },
    };
    return listener;
  });
  return yield* served.pipe(Effect.onError(() => Effect.sync(() => fs.closeSync(lock))));
});

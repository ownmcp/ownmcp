import { afterEach, describe, expect, spyOn, test } from "bun:test";
import fs from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import net from "node:net";
import path from "node:path";
import { Effect, Exit } from "effect";
import { type SocketEndpoint, socketIn } from "./endpoint.ts";
import { connectSocket, type Listener, listenSocket, lockFailure } from "./socket.ts";

const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const endpointIn = async (directoryMode = 0o700): Promise<SocketEndpoint> => {
  const root = await mkdtemp("/tmp/ownmcp-socket-");
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const directory = path.join(root, "data");
  fs.mkdirSync(directory);
  fs.chmodSync(directory, directoryMode);
  return socketIn(directory);
};

const listened = async (endpoint: SocketEndpoint) => {
  const exit = await Effect.runPromiseExit(listenSocket(endpoint, (duplex) => duplex.destroy(), () => undefined));
  if (Exit.isSuccess(exit)) cleanups.push(() => exit.value.close());
  return exit;
};

const failure = (exit: Exit.Exit<unknown, unknown>) => (Exit.isFailure(exit) ? exit.cause.reasons.map((reason) => (reason._tag === "Fail" ? reason.error : reason)) : []);

const modeOf = (file: string) => fs.lstatSync(file).mode & 0o777;

const engineIn = async (endpoint: SocketEndpoint) => {
  const child = Bun.spawn([process.execPath, path.join(import.meta.dir, "..", "test", "listener.ts"), endpoint.directory], { stdout: "pipe" });
  cleanups.push(async () => {
    child.kill("SIGKILL");
    await child.exited;
  });
  const { value } = await child.stdout.getReader().read();
  if (!new TextDecoder().decode(value).includes("listening")) throw new Error(`The engine on ${endpoint.path} did not listen.`);
  return child;
};

const attempt = (file: string) =>
  new Promise<net.Socket | undefined>((resolve) => {
    const socket = net.connect(file);
    cleanups.push(() => void socket.destroy());
    socket.once("connect", () => resolve(socket));
    socket.once("error", () => resolve(undefined));
    setTimeout(() => resolve(undefined), 200);
  });

const fillBacklog = async (file: string) => {
  for (let queued = 0; queued < 4_096; queued += 1) if ((await attempt(file)) === undefined) return queued;
  throw new Error(`The backlog of ${file} took 4096 connections.`);
};

describe.skipIf(process.platform === "win32")("the engine socket", () => {
  test("reports every error of its server after the start, and takes the next connection", async () => {
    const endpoint = await endpointIn();
    const made = spyOn(net, "createServer");
    cleanups.push(() => made.mockRestore());
    const errors: Error[] = [];
    const accepted = Promise.withResolvers<void>();
    const listener = await Effect.runPromise(
      listenSocket(
        endpoint,
        (duplex) => {
          duplex.destroy();
          accepted.resolve();
        },
        (error) => void errors.push(error),
      ),
    );
    cleanups.push(() => listener.close());
    const full = [new Error("accept EMFILE"), new Error("accept ENFILE")];
    const servers = made.mock.results.flatMap(({ value }) => (value instanceof net.Server ? [value] : []));
    for (const error of full) for (const server of servers) server.emit("error", error);
    await attempt(endpoint.path);
    await accepted.promise;
    expect({ servers: servers.length, errors }).toEqual({ servers: 1, errors: full });
  });

  test("is a socket with mode 600 in a directory with mode 700", async () => {
    const endpoint = await endpointIn();
    expect(Exit.isSuccess(await listened(endpoint))).toBe(true);
    expect([modeOf(endpoint.directory), modeOf(endpoint.path), fs.lstatSync(endpoint.path).isSocket()]).toEqual([0o700, 0o600, true]);
  });

  test("gets mode 600 before it moves to its path, in a directory with mode 700, also for a caller whose files are open to everybody", async () => {
    const endpoint = await endpointIn();
    fs.rmdirSync(endpoint.directory);
    const caller = process.umask(0);
    cleanups.push(() => void process.umask(caller));
    const moved: number[][] = [];
    const rename = fs.renameSync;
    const moves = spyOn(fs, "renameSync").mockImplementation((from, to) => {
      moved.push([modeOf(endpoint.directory), modeOf(String(from))]);
      rename(from, to);
    });
    cleanups.push(() => moves.mockRestore());
    expect(Exit.isSuccess(await listened(endpoint))).toBe(true);
    expect(moved).toEqual([[0o700, 0o600]]);
  });

  test("leaves the mode of a folder alone that somebody makes while it starts", async () => {
    const endpoint = await endpointIn();
    const starting = listened(endpoint);
    const beside = path.join(path.dirname(endpoint.directory), "beside");
    fs.mkdirSync(beside);
    await starting;
    expect(modeOf(beside)).toBe(0o777 & ~process.umask());
  });

  test("is refused in a data directory with mode 755, and the directory keeps its mode", async () => {
    const endpoint = await endpointIn(0o755);
    expect(failure(await listened(endpoint))).toEqual([expect.objectContaining({ _tag: "EndpointUnsafe", path: endpoint.directory, reason: "has mode 755, not 700" })]);
    expect(modeOf(endpoint.directory)).toBe(0o755);
  });

  test("is refused to a caller in a directory with mode 755 that holds no socket", async () => {
    const endpoint = await endpointIn(0o755);
    expect(failure(await Effect.runPromiseExit(connectSocket(endpoint)))).toEqual([expect.objectContaining({ _tag: "EndpointUnsafe", path: endpoint.directory, reason: "has mode 755, not 700" })]);
  });

  test("is absent to a caller while its directory does not exist", async () => {
    const endpoint = await endpointIn();
    fs.rmdirSync(endpoint.directory);
    expect(await Effect.runPromise(connectSocket(endpoint))).toBe("absent");
  });

  test("is refused where a regular file holds its path, and the file stays", async () => {
    const endpoint = await endpointIn();
    fs.writeFileSync(endpoint.path, "kept", { mode: 0o600 });
    expect(failure(await listened(endpoint))).toEqual([expect.objectContaining({ _tag: "EndpointUnsafe", path: endpoint.path, reason: "is not a socket" })]);
    expect(fs.readFileSync(endpoint.path, "utf8")).toBe("kept");
  });

  test("replaces the socket file of an engine that was killed with SIGKILL", async () => {
    const endpoint = await endpointIn();
    const engine = await engineIn(endpoint);
    engine.kill("SIGKILL");
    await engine.exited;
    expect(await Effect.runPromise(connectSocket(endpoint))).toBe("absent");
    expect(Exit.isSuccess(await listened(endpoint))).toBe(true);
    const duplex = await Effect.runPromise(connectSocket(endpoint));
    expect(duplex).not.toBe("absent");
    if (duplex !== "absent") duplex.destroy();
  });

  test("is refused while another engine answers on it, and that engine keeps its socket", async () => {
    const endpoint = await endpointIn();
    await listened(endpoint);
    const held = fs.lstatSync(endpoint.path).ino;
    expect(failure(await listened(endpoint))).toEqual([expect.objectContaining({ _tag: "EngineAlreadyRunning", endpoint: endpoint.path })]);
    expect(fs.lstatSync(endpoint.path).ino).toBe(held);
  });

  test("is refused while another engine holds it and accepts no connection, and that engine keeps its socket", async () => {
    const endpoint = await endpointIn();
    const engine = await engineIn(endpoint);
    const held = fs.lstatSync(endpoint.path).ino;
    engine.kill("SIGSTOP");
    const queued = await fillBacklog(endpoint.path);
    expect({ refusal: failure(await listened(endpoint)), inode: fs.lstatSync(endpoint.path).ino, queued: queued > 0 }).toEqual({
      refusal: [expect.objectContaining({ _tag: "EngineAlreadyRunning", endpoint: endpoint.path })],
      inode: held,
      queued: true,
    });
  });

  test("is refused where its lock file has mode 644, and the lock keeps its mode", async () => {
    const endpoint = await endpointIn();
    fs.writeFileSync(endpoint.lock, "", { mode: 0o644 });
    fs.chmodSync(endpoint.lock, 0o644);
    expect(failure(await listened(endpoint))).toEqual([expect.objectContaining({ _tag: "EndpointUnsafe", path: endpoint.lock, reason: "has mode 644, not 600" })]);
    expect([modeOf(endpoint.lock), fs.existsSync(endpoint.path)]).toEqual([0o644, false]);
  });

  test("is refused to a listener and a caller where a socket with mode 666 holds its path, and that socket stays", async () => {
    const endpoint = await endpointIn();
    const other = net.createServer();
    await new Promise<void>((resolve) => other.listen(endpoint.path, resolve));
    cleanups.push(() => void other.close());
    fs.chmodSync(endpoint.path, 0o666);
    const held = fs.lstatSync(endpoint.path).ino;
    const unsafe = expect.objectContaining({ _tag: "EndpointUnsafe", path: endpoint.path, reason: "has mode 666, not 600" });
    expect([failure(await listened(endpoint)), failure(await Effect.runPromiseExit(connectSocket(endpoint))), fs.lstatSync(endpoint.path).ino]).toEqual([[unsafe], [unsafe], held]);
  });

  test("leaves a socket that replaced its path when it closes", async () => {
    const endpoint = await endpointIn();
    const exit = await Effect.runPromiseExit(listenSocket(endpoint, (duplex) => duplex.destroy(), () => undefined));
    if (Exit.isFailure(exit)) throw new Error("The first engine did not listen.");
    fs.rmSync(endpoint.path);
    const replacement = net.createServer();
    await new Promise<void>((resolve) => replacement.listen(endpoint.path, resolve));
    cleanups.push(() => void replacement.close());
    const replaced = fs.lstatSync(endpoint.path).ino;
    exit.value.close();
    expect(fs.lstatSync(endpoint.path, { throwIfNoEntry: false })?.ino).toBe(replaced);
  });

  test("removes its own socket when it closes", async () => {
    const endpoint = await endpointIn();
    const exit = await Effect.runPromiseExit(listenSocket(endpoint, (duplex) => duplex.destroy(), () => undefined));
    if (Exit.isFailure(exit)) throw new Error("The engine did not listen.");
    exit.value.close();
    expect(fs.existsSync(endpoint.path)).toBe(false);
  });

  test("is refused to a listener and a caller where its path exceeds the socket path limit, and the listener creates nothing", async () => {
    const root = await endpointIn();
    const directory = path.join(root.directory, "d".repeat(120 - root.directory.length));
    fs.mkdirSync(directory, { mode: 0o700 });
    const endpoint = socketIn(directory);
    const bytes = Buffer.byteLength(endpoint.path);
    const limit = process.platform === "darwin" ? 103 : 107;
    const unavailable = expect.objectContaining({ _tag: "EndpointUnavailable", endpoint: endpoint.path, reason: `the socket path has ${bytes} bytes, over the limit of ${limit}` });
    expect([failure(await listened(endpoint)), failure(await Effect.runPromiseExit(connectSocket(endpoint))), fs.readdirSync(directory)]).toEqual([[unavailable], [unavailable], []]);
  });

  test("reports a lock that fails for another reason than a running engine as unavailable, with the reason", async () => {
    const endpoint = await endpointIn();
    expect(lockFailure(endpoint, -1)).toEqual(expect.objectContaining({ _tag: "EndpointUnavailable", endpoint: endpoint.path, reason: `the lock on ${endpoint.lock} failed with EBADF` }));
  });

  test("is refused where a symbolic link holds the path of its lock file, and the link and its target stay", async () => {
    const endpoint = await endpointIn();
    const target = path.join(path.dirname(endpoint.directory), "target");
    fs.writeFileSync(target, "kept", { mode: 0o600 });
    fs.symlinkSync(target, endpoint.lock);
    expect(failure(await listened(endpoint))).toEqual([expect.objectContaining({ _tag: "EndpointUnsafe", path: endpoint.lock, reason: "is not a regular file" })]);
    expect([fs.lstatSync(endpoint.lock).isSymbolicLink(), fs.readFileSync(target, "utf8"), fs.existsSync(endpoint.path)]).toEqual([true, "kept", false]);
  });
});

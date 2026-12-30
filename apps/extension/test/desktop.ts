import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import path from "node:path";
import { cut, decode, decodeValue, frame, frames, maxFrameBytes, maxMessageBytes, openDesktopPort, protocolVersion, type RequestOutcome, type ToDesktop, type ToExtension } from "@ownmcp.dev/protocol/companion";
import { Effect, Result, Stream } from "effect";
import { hostName } from "../src/port.ts";
import { allTags } from "./stand-in.ts";
import { until } from "./until.ts";

type Tag = ToExtension["tag"];

type Sent<T extends Tag> = Omit<Extract<ToExtension, { readonly tag: T }>, "version" | "direction" | "generation" | "tag">;

const connectionOn = (socket: Socket) => {
  const port = openDesktopPort();
  const messages: ToDesktop[] = [];
  const wire: string[] = [];
  let isOpen = true;
  let transfer = 0;
  let nextId = 0;
  const take = (bytes: Uint8Array) =>
    Effect.sync(() => {
      wire.push(new TextDecoder().decode(bytes));
      messages.push(Result.getOrThrow(port.accept(Result.getOrThrow(decode("desktop", bytes)))));
    });
  void Effect.runPromise(Effect.ignore(Stream.runForEach(frames(maxMessageBytes)(Stream.fromAsyncIterable<Buffer, unknown>(socket, (cause) => cause)), take))).finally(() => (isOpen = false));
  socket.on("error", () => undefined);

  const send = <T extends Tag>(tag: T, fields: Sent<T>) => {
    transfer += 1;
    const message = Result.getOrThrow(decodeValue("extension", { version: protocolVersion, direction: "toExtension", generation: port.generation() ?? "", tag, ...fields }));
    for (const envelope of Result.getOrThrow(cut(message, maxFrameBytes.toExtension, transfer))) {
      wire.push(JSON.stringify(envelope));
      socket.write(frame(envelope));
    }
  };
  const outcome = (id: number): RequestOutcome | undefined => messages.flatMap((message) => (message.tag === "request" && message.id === id ? [message.outcome] : []))[0];
  const ask = (origin: string, url: string, extra: Partial<Sent<"request">> = {}) => {
    nextId += 1;
    send("request", { kind: "call", id: nextId, origin, method: "GET", url, headers: {}, cookieHeaders: {}, ceiling: 100_000, timeLimit: 20_000, send: true, ...extra });
    return nextId;
  };
  return {
    messages,
    wire: () => wire.join("\n"),
    isOpen: () => isOpen,
    close: () => socket.destroy(),
    status: (engine: "ready" | "unavailable", serves: ReadonlyArray<string> = allTags) => send("status", { kind: "note", serves: [...serves], engine }),
    ask,
    outcome,
    request: (origin: string, url: string, extra: Partial<Sent<"request">> = {}) => {
      const id = ask(origin, url, extra);
      return until(`an answer to ${url}`, () => outcome(id));
    },
    frames: () => messages.filter((message): message is Extract<ToDesktop, { readonly tag: "recordFrame" }> => message.tag === "recordFrame"),
    calls: (tag: "recordStart" | "recordStop") => messages.filter((message) => message.tag === tag),
    started: async () => {
      const { id } = await until("a call to start a recording", () => messages.findLast((message) => message.tag === "recordStart"));
      send("recordStart", { kind: "answer", id, outcome: { kind: "started" } });
    },
    saved: async () => {
      const { id } = await until("a call to stop a recording", () => messages.findLast((message) => message.tag === "recordStop"));
      send("recordStop", { kind: "answer", id, outcome: { kind: "saved" } });
    },
    notes: () => messages.flatMap((message) => (message.tag === "grantOrigin" ? [{ origin: message.origin, granted: message.granted }] : [])),
  };
};

export type Connection = ReturnType<typeof connectionOn>;

export const openDesktop = async (folder: string, profile: string, extension: string) => {
  const address = path.join(folder, "desktop.sock");
  const connections: Connection[] = [];
  const server = createServer((socket) => void connections.push(connectionOn(socket)));
  await new Promise<void>((resolve) => server.listen(address, resolve));

  const launcher = path.join(folder, "native-host");
  writeFileSync(launcher, `#!/bin/sh\nexec "${process.execPath}" "${path.join(import.meta.dir, "native-host.ts")}" "${address}"\n`);
  chmodSync(launcher, 0o755);
  const hosts = path.join(profile, "NativeMessagingHosts");
  mkdirSync(hosts, { recursive: true });
  writeFileSync(path.join(hosts, `${hostName}.json`), JSON.stringify({ name: hostName, description: "Test host", path: launcher, type: "stdio", allowed_origins: [`chrome-extension://${extension}/`] }));

  return {
    connections,
    connection: (place = 0) =>
      until(`native port ${place + 1} with its status`, () => {
        const connection = connections[place];
        return connection !== undefined && connection.messages.length > 0 ? connection : undefined;
      }),
    close: () => {
      for (const connection of connections) connection.close();
      return new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
};

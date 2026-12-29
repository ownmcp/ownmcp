import { createHash } from "node:crypto";
import { type IncomingMessage, STATUS_CODES } from "node:http";
import type { Duplex } from "node:stream";
import { type Entry, encoded, type Feed, type Line, type LiveRoute } from "./feed.ts";
import type { AccountId } from "./state.ts";

const opcodes = { continuation: 0, text: 1, binary: 2, close: 8, ping: 9, pong: 10 } as const;
const protocolError = 1002;
const noCode = 1005;

const frame = (opcode: number, payload: Uint8Array, whole = true) => {
  const { length } = payload;
  const head = Buffer.alloc(length < 126 ? 2 : length < 65_536 ? 4 : 10);
  head[0] = (whole ? 0x80 : 0) | opcode;
  head[1] = length < 126 ? length : length < 65_536 ? 126 : 127;
  if (head.length === 4) head.writeUInt16BE(length, 2);
  if (head.length === 10) head.writeBigUInt64BE(BigInt(length), 2);
  return Buffer.concat([head, payload]);
};

const closeFrame = (code: number) => {
  const payload = Buffer.alloc(2);
  payload.writeUInt16BE(code);
  return frame(opcodes.close, payload);
};

type Received = { readonly whole: boolean; readonly opcode: number; readonly masked: boolean; readonly payload: Buffer; readonly size: number };

const firstFrame = (buffer: Buffer): Received | undefined => {
  const [first, second] = buffer;
  if (first === undefined || second === undefined) return undefined;
  const short = second & 0x7f;
  const masked = (second & 0x80) !== 0;
  const maskAt = short === 126 ? 4 : short === 127 ? 10 : 2;
  const start = maskAt + (masked ? 4 : 0);
  if (buffer.length < start) return undefined;
  const length = short === 126 ? buffer.readUInt16BE(2) : short === 127 ? Number(buffer.readBigUInt64BE(2)) : short;
  if (buffer.length < start + length) return undefined;
  const payload = Buffer.from(buffer.subarray(start, start + length));
  if (masked) for (let at = 0; at < length; at += 1) payload[at] = (payload[at] ?? 0) ^ (buffer[maskAt + (at % 4)] ?? 0);
  return { whole: (first & 0x80) !== 0, opcode: first & 0x0f, masked, payload, size: start + length };
};

export const isHandshake = (request: IncomingMessage) =>
  request.method === "GET" && request.headers.upgrade?.toLowerCase() === "websocket" && request.headers["sec-websocket-version"] === "13" && request.headers["sec-websocket-key"] !== undefined;

export interface WebSocketLine {
  readonly line: Line;
  readonly close: (code: number) => void;
  readonly listen: (use: (text: string) => void) => void;
}

export const openWebSocket = (feed: Feed, route: LiveRoute, heartbeat: Uint8Array, request: IncomingMessage, socket: Duplex, head: Buffer): WebSocketLine => {
  const accept = createHash("sha1").update(`${request.headers["sec-websocket-key"] ?? ""}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");
  socket.write(`HTTP/1.1 101 Switching Protocols\r\nupgrade: websocket\r\nconnection: Upgrade\r\nsec-websocket-accept: ${accept}\r\n\r\n`);
  const line = feed.open(route, 101, {
    heartbeat,
    write: (bytes, whole) => void socket.write(frame(opcodes.text, bytes, whole)),
    cut: () => void socket.end(),
    destroy: () => void socket.destroy(),
  });
  let buffer = Buffer.alloc(0);
  let message: Buffer[] = [];
  let use = (_text: string) => {};

  const finish = (closing: Buffer, code?: number) => {
    if (!line.isOpen()) return;
    line.ended(code);
    socket.end(closing);
  };
  const close = (code: number) => finish(closeFrame(code));

  const take = ({ whole, opcode, masked, payload }: Received) => {
    if (!masked) return close(protocolError);
    if (opcode === opcodes.close) return finish(frame(opcodes.close, payload), payload.length < 2 ? noCode : payload.readUInt16BE(0));
    if (opcode === opcodes.ping) return void socket.write(frame(opcodes.pong, payload));
    if (opcode === opcodes.pong) return;
    if (opcode !== opcodes.continuation && opcode !== opcodes.text && opcode !== opcodes.binary) return close(protocolError);
    message.push(payload);
    if (!whole) return;
    const text = Buffer.concat(message).toString("utf8");
    message = [];
    line.heard(text);
    use(text);
  };

  const read = (bytes: Buffer) => {
    buffer = Buffer.concat([buffer, bytes]);
    for (let next = firstFrame(buffer); next !== undefined && line.isOpen(); next = firstFrame(buffer)) {
      buffer = buffer.subarray(next.size);
      take(next);
    }
  };

  socket.on("error", () => line.ended());
  socket.on("close", () => line.ended());
  socket.on("end", () => {
    line.ended();
    socket.end();
  });
  return {
    line,
    close,
    listen: (next) => {
      use = next;
      socket.on("data", read);
      if (head.length > 0) read(head);
    },
  };
};

export const refuse = async (socket: Duplex, response: globalThis.Response) => {
  const body = Buffer.from(await response.arrayBuffer());
  const head = [`HTTP/1.1 ${response.status} ${STATUS_CODES[response.status] ?? ""}`, ...[...response.headers].map(([name, value]) => `${name}: ${value}`), `content-length: ${body.length}`, "connection: close", "", ""];
  socket.on("error", () => {});
  socket.resume();
  socket.end(Buffer.concat([Buffer.from(head.join("\r\n")), body]));
};

export const openSocket = (feed: Feed, account: AccountId, entry: Extract<Entry, { readonly _tag: "Open" }>, request: IncomingMessage, socket: Duplex, head: Buffer) => {
  const { line, listen } = openWebSocket(feed, "socket", encoded({ heartbeat: true }), request, socket, head);
  feed.follow(line, account, entry, encoded);
  listen(() => {});
};

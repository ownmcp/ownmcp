import { connect } from "node:net";

const blank = "\r\n\r\n";

const dial = async (origin: string, path: string, headers: Readonly<Record<string, string>>) => {
  const url = new URL(path, origin);
  const socket = connect({ port: Number(url.port), host: url.hostname });
  let bytes = Buffer.alloc(0);
  let closed = false;
  const waiting = new Set<() => void>();
  const wake = () => {
    for (const waiter of [...waiting]) waiter();
  };
  socket.on("data", (chunk: Buffer) => {
    bytes = Buffer.concat([bytes, chunk]);
    wake();
  });
  socket.on("error", () => {});
  socket.on("close", () => {
    closed = true;
    wake();
  });
  const until = <A>(read: () => A | undefined) =>
    new Promise<A>((resolve, reject) => {
      const check = () => {
        const found = read();
        if (found === undefined && !closed) return;
        waiting.delete(check);
        if (found === undefined) reject(new Error(`The site closed the connection after ${JSON.stringify(bytes.toString("latin1").slice(-200))}`));
        else resolve(found);
      };
      waiting.add(check);
      check();
    });
  const head = Object.entries({ host: url.host, ...headers }).map(([name, value]) => `${name}: ${value}\r\n`);
  socket.write(`GET ${url.pathname}${url.search} HTTP/1.1\r\n${head.join("")}\r\n`);
  const end = await until(() => {
    const at = bytes.indexOf(blank);
    return at === -1 ? undefined : at;
  });
  const [status = "", ...fields] = bytes.subarray(0, end).toString("latin1").split("\r\n");
  return {
    status: Number(status.split(" ")[1]),
    headers: new Map(fields.map((field): [string, string] => [field.slice(0, field.indexOf(":")).toLowerCase(), field.slice(field.indexOf(":") + 1).trim()])),
    rest: () => bytes.subarray(end + blank.length),
    until,
    ended: until(() => (closed ? true : undefined)),
    write: (data: Uint8Array) => void socket.write(data),
    close: () => void socket.destroy(),
  };
};

const unchunked = (raw: Buffer) => {
  const chunks: Buffer[] = [];
  for (let at = 0; ; ) {
    const line = raw.indexOf("\r\n", at);
    if (line === -1) return { body: Buffer.concat(chunks), finished: false };
    const size = Number.parseInt(raw.subarray(at, line).toString("latin1"), 16);
    if (size === 0) return { body: Buffer.concat(chunks), finished: true };
    chunks.push(raw.subarray(line + 2, line + 2 + size));
    at = line + 2 + size + 2;
  }
};

export const openEvents = async (origin: string, path: string, headers: Readonly<Record<string, string>> = {}) => {
  const { status, headers: answered, rest, until, ended, close } = await dial(origin, path, { connection: "close", ...headers });
  const chunked = answered.get("transfer-encoding") === "chunked";
  const read = () => (chunked ? unchunked(rest()) : { body: rest(), finished: rest().length === Number(answered.get("content-length") ?? "-1") });
  return {
    status,
    headers: answered,
    text: () => read().body.toString("utf8"),
    holds: (text: string) => until(() => (read().body.toString("utf8").includes(text) ? true : undefined)),
    ended: ended.then(read),
    close,
  };
};

export type ClientFrame = { readonly whole: boolean; readonly opcode: number; readonly payload: Buffer };

const framesOf = (raw: Buffer) => {
  const frames: ClientFrame[] = [];
  for (let at = 0; at + 2 <= raw.length; ) {
    const first = raw.readUInt8(at);
    const short = raw.readUInt8(at + 1);
    const start = at + (short === 126 ? 4 : 2);
    if (start > raw.length) break;
    const end = start + (short === 126 ? raw.readUInt16BE(at + 2) : short);
    if (end > raw.length) break;
    frames.push({ whole: (first & 0x80) !== 0, opcode: first & 0x0f, payload: raw.subarray(start, end) });
    at = end;
  }
  return frames;
};

const maskedFrame = (opcode: number, payload: Buffer, whole: boolean) => {
  const mask = Buffer.from([1, 2, 3, 4]);
  const size = payload.length < 126 ? Buffer.from([0x80 | payload.length]) : Buffer.from([0x80 | 126, payload.length >> 8, payload.length & 0xff]);
  return Buffer.concat([Buffer.from([(whole ? 0x80 : 0) | opcode]), size, mask, payload.map((byte, at) => byte ^ (mask[at % 4] ?? 0))]);
};

export const openFrames = async (origin: string, path: string, headers: Readonly<Record<string, string>> = {}) => {
  const { rest, until, ended, write, ...opened } = await dial(origin, path, { connection: "Upgrade", upgrade: "websocket", "sec-websocket-version": "13", "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==", ...headers });
  const frames = () => framesOf(rest());
  return {
    ...opened,
    body: () => rest().toString("utf8"),
    frames,
    count: (count: number) => until(() => (frames().length >= count ? frames() : undefined)),
    ended: ended.then(frames),
    send: (opcode: number, payload: string | Buffer, whole = true) => write(maskedFrame(opcode, Buffer.from(payload), whole)),
  };
};

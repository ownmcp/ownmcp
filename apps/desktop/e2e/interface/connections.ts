import { type ActionName, type Input, type Output } from "@ownmcp.dev/actions/registry";
import { connect } from "@ownmcp.dev/actions/client";
import { Effect } from "effect";
import { Socket } from "effect/socket";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createConnection } from "node:net";
import { createInterface } from "node:readline";
import { type Readable, Writable } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";

type Json = null | boolean | number | string | readonly Json[] | { readonly [key: string]: Json };

type Reply = { readonly id: number } & ({ readonly result: { readonly [key: string]: Json } } | { readonly error: { readonly message: string } });

const meta = {
  "io.modelcontextprotocol/protocolVersion": "2026-07-28",
  "io.modelcontextprotocol/clientInfo": { name: "interface-run", version: "1.0.0" },
  "io.modelcontextprotocol/clientCapabilities": {},
};

export const dial = async (endpoint: string, preface: string) => {
  const socket = createConnection(endpoint);
  socket.on("error", () => undefined);
  await once(socket, "connect");
  socket.write(`${preface}\n`);
  return socket;
};

const streamsTo = async (endpoint: string) => {
  const socket = await dial(endpoint, "ownmcp rpc");
  const chunks: AsyncIterator<Uint8Array> = socket[Symbol.asyncIterator]();
  const readable = new ReadableStream<Uint8Array>({
    pull: async (controller) => {
      const { value, done } = await chunks.next();
      if (done === true) controller.close();
      else controller.enqueue(value);
    },
    cancel: () => void socket.destroy(),
  });
  return { readable, writable: Writable.toWeb(socket) };
};

export const askEngine = <A extends ActionName>(endpoint: string, action: A, input: Input<A>): Promise<Output<A>> =>
  Effect.promise(() => streamsTo(endpoint)).pipe(
    Socket.fromTransformStream,
    Effect.flatMap((socket) => connect(socket, { face: "command" })),
    Effect.flatMap((client) => client[action](input)),
    Effect.scoped,
    Effect.runPromise,
  );

const speaking = ({ incoming, outgoing, close }: { readonly incoming: Readable; readonly outgoing: Writable; readonly close: () => Promise<void> }) => {
  const lines = createInterface({ input: incoming })[Symbol.asyncIterator]();
  let sent = 0;
  const request = async (method: string, params: { readonly [key: string]: Json } = {}) => {
    sent += 1;
    outgoing.write(`${JSON.stringify({ jsonrpc: "2.0", id: sent, method, params: { ...params, _meta: meta } })}\n`);
    for (;;) {
      const { value, done } = await lines.next();
      if (done === true) throw new Error(`The engine closed the connection of the assistant before it answered ${method}.`);
      const reply: Reply = JSON.parse(value);
      if (reply.id !== sent) continue;
      if ("error" in reply) throw new Error(`The engine refused ${method}: ${reply.error.message}`);
      return reply.result;
    }
  };
  return {
    tools: async () => (await request("tools/list"))["tools"],
    call: (name: string, input: { readonly [key: string]: Json }) => request("tools/call", { name, arguments: input }),
    instructions: async () => String((await request("server/discover"))["instructions"]),
    close,
  };
};

export const connectAssistant = async (endpoint: string, installation: string) => {
  const socket = await dial(endpoint, `ownmcp mcp default installation=${installation}`);
  return speaking({ incoming: socket, outgoing: socket, close: async () => void socket.destroy() });
};

type Command = { readonly command: string; readonly args: ReadonlyArray<string> };

export const startAssistant = ({ command, args }: Command) => {
  const program = spawn(command, args, { stdio: ["pipe", "pipe", "inherit"] });
  const ended = once(program, "exit");
  const close = async () => {
    program.stdin.end();
    const late = await Promise.race([ended.then(() => false), sleep(10_000, true, { ref: false })]);
    if (!late) return;
    program.kill("SIGKILL");
    await ended;
    throw new Error(`${command} was still running ten seconds after the test closed its input.`);
  };
  return speaking({ incoming: program.stdout, outgoing: program.stdin, close });
};

export type Assistant = Awaited<ReturnType<typeof connectAssistant>>;

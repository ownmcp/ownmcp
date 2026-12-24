import fs from "node:fs";
import path from "node:path";
import { Option, Schema } from "effect";
import { build, buildDevelopment, developmentAllowlist, developmentEntry, engineEntry, executable, markedOutput } from "../build.ts";
import { answering, buildEngine, isolatedEnvironment, type Message, onFinish, open, run, row, scratch, script, tracked, until, verdict, within } from "./harness.ts";
import { stdioIn } from "./stdio-arguments.ts";

const peerHost = "127.0.0.1";

const peerPort = 34437;

const DevToolsRecord = Schema.fromJsonString(
  Schema.Struct({
    _tag: Schema.String,
    name: Schema.optionalKey(Schema.String),
    status: Schema.optionalKey(Schema.Struct({ _tag: Schema.String })),
    attributes: Schema.optionalKey(Schema.Array(Schema.Tuple([Schema.String, Schema.Unknown]))),
  }),
);

type Span = { readonly name: string; readonly status: string; readonly attributes: readonly (readonly [string, unknown])[] };

type Connection = { readonly spans: Span[]; readonly frames: Uint8Array[]; readonly closed: Promise<number> };

type Wire = { readonly connection: Connection; readonly close: (code: number) => void; pending: string };

const serve = (options: Bun.Serve.Options<Wire>) => {
  try {
    return Bun.serve(options);
  } catch (error) {
    throw new Error(`The test peer cannot listen on ${peerHost}:${peerPort}, the fixed address of the development entry: ${error instanceof Error ? error.message : String(error)}`);
  }
};

const listenPeer = () => {
  const connections: Connection[] = [];
  const changed = new Set<() => void>();
  const notify = () => {
    for (const listener of changed) listener();
  };
  const server = serve({
    hostname: peerHost,
    port: peerPort,
    fetch: (request, peer) => {
      const closed = Promise.withResolvers<number>();
      const wire: Wire = { connection: { spans: [], frames: [], closed: closed.promise }, close: closed.resolve, pending: "" };
      return peer.upgrade(request, { data: wire }) ? undefined : new Response("A WebSocket upgrade is expected.", { status: 400 });
    },
    websocket: {
      open: (socket) => {
        connections.push(socket.data.connection);
        notify();
      },
      message: (socket, message) => {
        const bytes = typeof message === "string" ? new TextEncoder().encode(message) : new Uint8Array(message);
        socket.data.connection.frames.push(bytes);
        const lines = `${socket.data.pending}${new TextDecoder().decode(bytes)}`.split("\n");
        socket.data.pending = lines.pop() ?? "";
        for (const line of lines) {
          const record = Schema.decodeUnknownOption(DevToolsRecord)(line);
          if (Option.isNone(record)) continue;
          const { _tag, name, status, attributes } = record.value;
          if (_tag === "Ping") socket.send(`${JSON.stringify({ _tag: "Pong" })}\n`);
          if (_tag === "Span" && name !== undefined && status !== undefined) socket.data.connection.spans.push({ name, status: status._tag, attributes: attributes ?? [] });
        }
        notify();
      },
      close: (socket, code) => {
        socket.data.close(code);
        notify();
      },
    },
  });
  onFinish(async () => {
    await server.stop(true);
  });
  const waitFor = <A>(find: () => A | undefined) =>
    new Promise<A>((resolve) => {
      const look = () => {
        const found = find();
        if (found === undefined) return;
        changed.delete(look);
        resolve(found);
      };
      changed.add(look);
      look();
    });
  const ended = (connection: Connection) => connection.spans.filter((span) => span.status === "Ended");
  const span = (name: string) => waitFor(() => connections.flatMap((connection) => ended(connection).filter((candidate) => candidate.name === name).map((found) => ({ connection, span: found })))[0]);
  const requestSpans = (count: number) => waitFor(() => connections.find((connection) => ended(connection).filter((found) => found.attributes.some(([key]) => key === "mcp.method.name")).length >= count));
  const bytes = () => Buffer.concat(connections.flatMap((connection) => connection.frames));
  return { connections, span, requestSpans, bytes };
};

const requestMeta = {
  "io.modelcontextprotocol/protocolVersion": "2026-07-28",
  "io.modelcontextprotocol/clientInfo": { name: "ownmcp-e2e", version: "1.0.0" },
  "io.modelcontextprotocol/clientCapabilities": {},
};

const request = (id: string | number, method: string, params: Message = {}, meta: Message = {}) =>
  `${JSON.stringify({ jsonrpc: "2.0", id, method, params: { ...params, _meta: { ...requestMeta, ...meta } } })}\n`;

const canaries = {
  uri: "ownmcp-canary-uri",
  id: "ownmcp-canary-id",
  tool: "ownmcp-canary-tool",
  argumentKey: "ownmcp-canary-argument-key",
  argumentValue: "ownmcp-canary-argument-value",
  prompt: "ownmcp-canary-prompt",
  traceId: "deadbeefdeadbeefdeadbeefdeadbeef",
  parentId: "feedfacefeedface",
};

const session = [
  request(1, "server/discover"),
  request(2, "tools/call", { name: "ownmcp_status_show", arguments: {} }),
  request(3, "resources/read", { uri: `secret://resource.invalid/item?token=${canaries.uri}` }),
  request(canaries.id, "tools/list"),
  request(5, "tools/call", { name: canaries.tool, arguments: {} }),
  request(6, "tools/call", { name: "ownmcp_status_show", arguments: { [canaries.argumentKey]: canaries.argumentValue } }),
  request(7, "prompts/get", { name: canaries.prompt }),
  request(8, "tools/call", { name: "ownmcp_status_show", arguments: {} }, { traceparent: `00-${canaries.traceId}-${canaries.parentId}-01` }),
].join("");

const visibleRequestSpans = 7;

const statusAttributes = [
  ["mcp.method.name", "tools/call"],
  ["mcp.protocol.version", "2026-07-28"],
  ["network.transport", "pipe"],
  ["gen_ai.operation.name", "execute_tool"],
  ["gen_ai.tool.name", "ownmcp_status_show"],
];

const message = (error: unknown) => (error instanceof Error ? error.message : String(error));

await script(async () => {
  const peer = listenPeer();
  const work = scratch("development");
  const developmentEngine = await buildDevelopment(path.join(work, executable("ownmcp-engine-development")));

  await row("the release build of the main entry passes the development check, and only the development output holds a DevTools module", async () => {
    const release = await markedOutput(await buildEngine(work));
    const development = await markedOutput(developmentEngine);
    return verdict(release.length === 0 && development.length > 0, `release output ${JSON.stringify(release)}, development output ${JSON.stringify(development)}`);
  });

  await row("a release build of an entry that imports the main entry, the development entry and its allowlist is refused, names both development files and leaves no outfile", async () => {
    const entry = path.join(work, "planted-development.ts");
    fs.writeFileSync(entry, [engineEntry, developmentEntry, developmentAllowlist].map((file) => `import ${JSON.stringify(file)};\n`).join(""));
    const outfile = path.join(work, executable("planted-development"));
    const refused = await build(entry, outfile).then(() => "built", message);
    const named = [developmentEntry, developmentAllowlist].every((file) => refused.includes(`${path.basename(file)} (an input of the bundle)`));
    return verdict(named && !fs.existsSync(outfile), refused.replaceAll("\n", " "));
  });

  const env = isolatedEnvironment();
  const doctor = await run([developmentEngine, "doctor"], { env, timeoutMs: 10_000 });
  const daemon = Bun.spawn([developmentEngine, "daemon"], { env, stdin: "ignore", stdout: "ignore", stderr: "pipe" });
  tracked(daemon.pid);
  const stderr = daemon.stderr.text();
  await until(() => answering(developmentEngine, env), 10_000, "The development daemon's answer");
  const call = await run([developmentEngine, ...stdioIn(env)], { env, stdin: session, timeoutMs: 10_000 });
  const spanName = "tools/call ownmcp_status_show";
  let daemonConnection: Connection | undefined;

  await row(`a WebSocket peer on ${peerHost}:${peerPort} receives the span ${spanName} of the development daemon with its permitted attributes and their values`, async () => {
    const { connection, span } = await within(peer.span(spanName), 10_000, `The arrival of the span ${spanName}`);
    daemonConnection = connection;
    return verdict(call.exitCode === 0 && JSON.stringify(span.attributes) === JSON.stringify(statusAttributes), `stdio exit ${call.exitCode}, span ${span.name} ${span.status} with the attributes ${JSON.stringify(span.attributes)}`);
  });

  const connection = daemonConnection;
  if (connection === undefined) return;
  const requestSpans = await within(peer.requestSpans(visibleRequestSpans), 10_000, `The arrival of ${visibleRequestSpans} request spans`).then(
    () => `${visibleRequestSpans} request spans arrived`,
    message,
  );
  process.kill(daemon.pid, "SIGTERM");
  const closeCode = await within(connection.closed, 10_000, "The close of the peer connection").catch(message);
  const exitCode = await within(daemon.exited, 10_000, "The exit of the development daemon").catch(message);
  const observed = `close code ${closeCode}, exit ${exitCode}, peer connections ${peer.connections.length}, stderr ${JSON.stringify((await stderr).trim())}`;

  await row("no frame the peer received holds a byte of a resource URI, a request id, an unknown tool or prompt name, call arguments or a trace a caller started", async () => {
    const received = peer.bytes();
    const hits = Object.fromEntries(Object.entries(canaries).map(([kind, canary]) => [kind, received.includes(canary) ? 1 : 0]));
    return verdict(requestSpans.endsWith("arrived") && Object.values(hits).every((count) => count === 0), `${requestSpans}, ${received.length} bytes, canary hits ${JSON.stringify(hits)}`);
  });

  await row("a doctor run and a stdio session of the development build open no peer connection, and the development daemon opens one", async () =>
    verdict(peer.connections.length === 1 && peer.connections[0] === connection, `doctor exit ${doctor.exitCode}, stdio exit ${call.exitCode}, peer connections ${peer.connections.length}, the daemon's among them ${peer.connections.includes(connection)}`),
  );

  await row("the peer connection of the development daemon closes after the stop", async () => verdict(typeof closeCode === "number", observed));

  await row("the development daemon closes its peer connection with its scope, opens no second one and exits 0 after SIGTERM", async () =>
    process.platform === "win32"
      ? open(`Windows delivers no SIGTERM to a child process, and the stop of the suites ends the process: ${observed}`)
      : verdict(closeCode === 1000 && exitCode === 0 && peer.connections.length === 1, observed),
  );
});

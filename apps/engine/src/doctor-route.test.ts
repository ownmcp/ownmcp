import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { engineEndpoint, run } from "../test/harness.ts";
import { version } from "./version.ts";

const entry = path.join(import.meta.dir, "main.ts");

type Peer = (connection: net.Socket, request: { readonly id: number } | undefined) => void;

const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const exitFrame = (requestId: number, value: unknown) => `${JSON.stringify({ _tag: "Exit", requestId, exit: { _tag: "Success", value } })}\n`;

const serve = async (socket: string, peer: Peer) => {
  const connections = new Set<net.Socket>();
  const server = net.createServer((connection) => {
    connections.add(connection);
    let seen = "";
    let answered = false;
    peer(connection, undefined);
    connection.on("data", (chunk) => {
      seen += chunk.toString("utf8");
      const id = seen.match(/"_tag":"Request","id":(\d+)/)?.[1];
      if (id === undefined || answered) return;
      answered = true;
      peer(connection, { id: Number(id) });
    });
    connection.on("error", () => undefined);
  });
  let bound: number | undefined;
  let stopped = false;
  const stop = async () => {
    if (stopped) return;
    stopped = true;
    for (const connection of connections) connection.destroy();
    await new Promise((closed) => server.close(closed));
    if (bound !== undefined && fs.lstatSync(socket, { throwIfNoEntry: false })?.ino === bound) fs.rmSync(socket);
  };
  cleanups.push(stop);
  await new Promise<void>((listening, failed) => {
    server.once("error", failed);
    server.listen(socket, listening);
  });
  bound = fs.lstatSync(socket).ino;
  fs.chmodSync(socket, 0o600);
  return stop;
};

const answer = (frame: (id: number) => string): Peer => (connection, request) => {
  if (request !== undefined) connection.write(frame(request.id));
};

const peers: { readonly [name: string]: Peer } = {
  "a valid reply": answer((id) => exitFrame(id, { version })),
  "an immediate end of input": (connection, request) => {
    if (request === undefined) connection.end();
  },
  silence: () => undefined,
  "a corrupt reply": answer(() => "\u0000not a frame\n"),
  "a wrong correlation": answer((id) => exitFrame(id + 1, { version })),
  "an invalid release": answer((id) => exitFrame(id, { version: "01.0.0" })),
  "a reply without a release": answer((id) => exitFrame(id, {})),
};

const support = (engine: string, engineVersion: string | null) =>
  `${JSON.stringify({ format: "ownmcp-support@1", doctor_version: version, engine, engine_version: engineVersion, managed_registration: "unknown", provider_session: "unknown", store: "unknown", relay_link: "unknown" })}\n`;

describe.skipIf(process.platform === "win32")("doctor --json against a private endpoint", () => {
  test("reports answering only for a valid reply, and not answering within its bound for an end of input, silence, a corrupt reply, a wrong correlation and an invalid release", async () => {
    const home = fs.mkdtempSync(path.join("/tmp", "ownmcp-route-"));
    cleanups.push(() => fs.rmSync(home, { recursive: true, force: true }));
    const env = { PATH: process.env.PATH ?? "", HOME: home };
    const socket = await engineEndpoint(env);
    if (fs.existsSync(socket)) throw new Error(`An engine endpoint exists at ${socket}; stop the engine of this user before the test.`);
    fs.mkdirSync(path.dirname(socket), { recursive: true, mode: 0o700 });
    const seen: { [name: string]: unknown } = {};
    for (const [name, peer] of Object.entries(peers)) {
      const stop = await serve(socket, peer);
      const doctor = await run([process.execPath, entry, "doctor", "--json"], { env, timeoutMs: 8_000 });
      seen[name] = { exitCode: doctor.exitCode, stdout: doctor.stdout, stderr: doctor.stderr, inBound: doctor.ms < 6_000 };
      await stop();
    }
    const quiet = (engine: string, engineVersion: string | null, exitCode: number) => ({ exitCode, stdout: support(engine, engineVersion), stderr: "", inBound: true });
    expect(seen).toEqual({
      "a valid reply": quiet("answering", version, 0),
      "an immediate end of input": quiet("not_answering", null, 1),
      silence: quiet("not_answering", null, 1),
      "a corrupt reply": quiet("not_answering", null, 1),
      "a wrong correlation": quiet("not_answering", null, 1),
      "an invalid release": quiet("not_answering", null, 1),
      "a reply without a release": quiet("not_answering", null, 1),
    });
  }, 120_000);
});

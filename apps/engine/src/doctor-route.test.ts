import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { engineEndpoint, isolatedEnvironment } from "../test/harness.ts";
import { version } from "./version.ts";

const entry = path.join(import.meta.dir, "main.ts");

type Peer = (connection: net.Socket, request: { readonly id: number } | undefined) => void;

const servers: net.Server[] = [];

afterEach(async () => {
  for (const server of servers.splice(0)) await new Promise((closed) => server.close(closed));
});

const exitFrame = (requestId: number, value: unknown) => `${JSON.stringify({ _tag: "Exit", requestId, exit: { _tag: "Success", value } })}\n`;

const serve = async (socket: string, peer: Peer) => {
  fs.mkdirSync(path.dirname(socket), { recursive: true, mode: 0o700 });
  fs.rmSync(socket, { force: true });
  const server = net.createServer((connection) => {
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
  servers.push(server);
  await new Promise<void>((listening) => server.listen(socket, listening));
  fs.chmodSync(socket, 0o600);
};

const doctorJson = async (env: Record<string, string>) => {
  const begun = performance.now();
  const child = Bun.spawn([process.execPath, entry, "doctor", "--json"], { env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, exitCode] = await Promise.all([child.stdout.text(), child.stderr.text(), child.exited]);
  return { exitCode, engine: (JSON.parse(stdout) as { readonly engine: string }).engine, stderr, inBound: performance.now() - begun < 6_000 };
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

describe.skipIf(process.platform === "win32")("doctor --json against a private endpoint", () => {
  test("reports answering only for a valid reply, and not answering within its bound for an end of input, silence, a corrupt reply, a wrong correlation and an invalid release", async () => {
    const env = isolatedEnvironment();
    const socket = await engineEndpoint(env);
    const seen: { [name: string]: unknown } = {};
    for (const [name, peer] of Object.entries(peers)) {
      await serve(socket, peer);
      seen[name] = await doctorJson(env);
      await new Promise((closed) => servers.pop()?.close(closed));
      fs.rmSync(socket, { force: true });
    }
    const quiet = (engine: string, exitCode: number) => ({ exitCode, engine, stderr: "", inBound: true });
    expect(seen).toEqual({
      "a valid reply": quiet("answering", 0),
      "an immediate end of input": quiet("not_answering", 1),
      silence: quiet("not_answering", 1),
      "a corrupt reply": quiet("not_answering", 1),
      "a wrong correlation": quiet("not_answering", 1),
      "an invalid release": quiet("not_answering", 1),
      "a reply without a release": quiet("not_answering", 1),
    });
  }, 60_000);
});

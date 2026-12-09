import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { Effect } from "effect";
import { engineEndpoint, run } from "../test/harness.ts";
import { socketIn } from "./endpoint.ts";
import type { Duplex } from "./session.ts";
import { listenSocket } from "./socket.ts";
import { version } from "./version.ts";

const entry = path.join(import.meta.dir, "main.ts");

type Peer = (duplex: Duplex, requestId: number) => void;

const cleanups: (() => void)[] = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup();
});

const exitFrame = (requestId: number, value: unknown) => new TextEncoder().encode(`${JSON.stringify({ _tag: "Exit", requestId, exit: { _tag: "Success", value } })}\n`);

const answered = async (duplex: Duplex, peer: Peer) => {
  const reader = duplex.readable.getReader();
  const decoder = new TextDecoder();
  let seen = "";
  for (;;) {
    const next = await reader.read();
    if (next.done) return;
    seen += decoder.decode(next.value, { stream: true });
    const id = seen.match(/"_tag":"Request","id":(\d+)/)?.[1];
    if (id !== undefined) return peer(duplex, Number(id));
  }
};

const answer = (frame: (id: number) => Uint8Array): Peer => (duplex, id) => void duplex.write(frame(id)).catch(() => undefined);

const peers: { readonly [name: string]: Peer | "end" } = {
  "a valid reply": answer((id) => exitFrame(id, { version })),
  "an immediate end of input": "end",
  silence: () => undefined,
  "a corrupt reply": answer(() => new TextEncoder().encode("\u0000not a frame\n")),
  "a wrong correlation": answer((id) => exitFrame(id + 1, { version })),
  "an invalid release": answer((id) => exitFrame(id, { version: "01.0.0" })),
  "a reply without a release": answer((id) => exitFrame(id, {})),
};

const serve = async (socket: string, peer: Peer | "end") => {
  const duplexes = new Set<Duplex>();
  let connected: number | undefined;
  const listener = await Effect.runPromise(
    listenSocket(socketIn(path.dirname(socket)), (duplex) => {
      connected ??= performance.now();
      duplexes.add(duplex);
      if (peer === "end") return duplex.destroy();
      void answered(duplex, peer).catch(() => undefined);
    }),
  );
  let stopped = false;
  const stop = () => {
    if (stopped) return;
    stopped = true;
    for (const duplex of duplexes) duplex.destroy();
    listener.close();
  };
  cleanups.push(stop);
  return { stop, connected: () => connected };
};

const support = (engine: string, engineVersion: string | null) =>
  `${JSON.stringify({ format: "ownmcp-support@1", doctor_version: version, engine, engine_version: engineVersion, managed_registration: "unknown", provider_session: "unknown", store: engine === "answering" && process.platform === "darwin" ? "locked" : "unknown", relay_link: "unknown" })}\n`;

describe.skipIf(process.platform === "win32")("doctor --json against a private endpoint", () => {
  test("reports answering only for a valid reply, not answering at its bound for silence and a wrong correlation, and not answering at once for an end of input, a corrupt reply and an invalid release", async () => {
    const home = fs.mkdtempSync(path.join("/tmp", "ownmcp-route-"));
    cleanups.push(() => fs.rmSync(home, { recursive: true, force: true }));
    const env = { PATH: process.env.PATH ?? "", HOME: home };
    const socket = await engineEndpoint(env);
    const seen: { [name: string]: unknown } = {};
    for (const [name, peer] of Object.entries(peers)) {
      const server = await serve(socket, peer);
      const doctor = await run([process.execPath, entry, "doctor", "--json"], { env, timeoutMs: 8_000 });
      const connected = server.connected();
      const exited = performance.now();
      seen[name] = { exitCode: doctor.exitCode, stdout: doctor.stdout, stderr: doctor.stderr, waited: doctor.ms >= 5_000, inBound: connected !== undefined && exited - connected < 6_000 };
      server.stop();
    }
    const quiet = (engine: string, engineVersion: string | null, exitCode: number, waited = false) => ({ exitCode, stdout: support(engine, engineVersion), stderr: "", waited, inBound: true });
    expect(seen).toEqual({
      "a valid reply": quiet("answering", version, 0),
      "an immediate end of input": quiet("not_answering", null, 1),
      silence: quiet("not_answering", null, 1, true),
      "a corrupt reply": quiet("not_answering", null, 1),
      "a wrong correlation": quiet("not_answering", null, 1, true),
      "an invalid release": quiet("not_answering", null, 1),
      "a reply without a release": quiet("not_answering", null, 1),
    });
  }, 120_000);
});

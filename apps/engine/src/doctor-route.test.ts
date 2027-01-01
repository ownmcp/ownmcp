import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { Effect } from "effect";
import { run } from "../test/harness.ts";
import { enrolled, entryEngine, fixtureSite, grantOver, childTarget, testEngine } from "../test/platform-engine.ts";
import { socketIn } from "./endpoint.ts";
import type { Duplex } from "./session.ts";
import { listenSocket } from "./socket.ts";
import { version } from "./version.ts";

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

const statusAlone = (): Peer => {
  let asked = 0;
  return (duplex, id) => void ((asked += 1) === 1 ? duplex.write(exitFrame(id, { version })).catch(() => undefined) : undefined);
};

const inTurn = (...values: ReadonlyArray<unknown>): Peer => {
  let asked = 0;
  return (duplex, id) => void duplex.write(exitFrame(id, values[asked++])).catch(() => undefined);
};

const peers: { readonly [name: string]: Peer | "end" } = {
  "a valid reply": answer((id) => exitFrame(id, { version })),
  "a valid reply and silence to the setup": statusAlone(),
  "an immediate end of input": "end",
  silence: () => undefined,
  "a corrupt reply": answer(() => new TextEncoder().encode("\u0000not a frame\n")),
  "a wrong correlation": answer((id) => exitFrame(id + 1, { version })),
  "an invalid release": answer((id) => exitFrame(id, { version: "01.0.0" })),
  "a reply without a release": answer((id) => exitFrame(id, {})),
};

const doctorAt = async (env: { readonly [name: string]: string }) => {
  const doctor = await run([process.execPath, ...testEngine, "doctor", "--json"], { env });
  return { exitCode: doctor.exitCode, ...JSON.parse(doctor.stdout) };
};

const serve = async (socket: string, peer: Peer | "end") => {
  const duplexes = new Set<Duplex>();
  let connected = false;
  const listener = await Effect.runPromise(
    listenSocket(
      socketIn(path.dirname(socket)),
      (duplex) => {
        connected = true;
        duplexes.add(duplex);
        if (peer === "end") return duplex.destroy();
        void answered(duplex, peer).catch(() => undefined);
      },
      () => undefined,
    ),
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
  `${JSON.stringify({ format: "ownmcp-support@1", doctor_version: version, engine, engine_version: engineVersion, managed_registration: "unknown", provider_session: "unknown", store: "unknown", relay_link: "unknown" })}\n`;

test.skipIf(process.platform === "win32")("doctor prints the name of an integration on one line, without the characters that steer a terminal", async () => {
  const home = fs.mkdtempSync(path.join("/tmp", "ownmcp-label-"));
  cleanups.push(() => fs.rmSync(home, { recursive: true, force: true }));
  const env = { PATH: process.env.PATH ?? "", HOME: home };
  const label = "Site\u001b[2J\nengine: refused";
  await serve(childTarget(home).path, answer((id) => exitFrame(id, { version, registry: { integrations: [{ integration: "site", label, version: "1.0.0", needsNewerApp: false, switchedOff: false }] } })));
  const { stdout } = await run([process.execPath, ...testEngine, "doctor"], { env });
  expect(stdout.split("\n").slice(1, 3)).toEqual([`engine: answering, ${version}`, "integration: Site\\u001b[2J\\u000aengine: refused, 1.0.0"]);
});

test.skipIf(process.platform === "win32")("doctor says in plain words that text of deleted messages is left and that there is nothing to do, and the JSON report stays the same to the byte", async () => {
  const home = fs.mkdtempSync(path.join("/tmp", "ownmcp-left-"));
  cleanups.push(() => fs.rmSync(home, { recursive: true, force: true }));
  const env = { PATH: process.env.PATH ?? "", HOME: home };
  const setup = { clients: [], accounts: [{ account: "secret-account", session: "unknown", store: "ready" }], relay: "not_configured" };
  const told = async (left: object, ...args: ReadonlyArray<string>) => {
    const server = await serve(childTarget(home).path, inTurn({ version }, { ...setup, ...left }));
    const { stdout } = await run([process.execPath, ...testEngine, "doctor", ...args], { env });
    server.stop();
    return stdout;
  };
  const lines = [`version: ${version}`, `engine: answering, ${version}`];
  const next = expect.stringMatching(/^next: /);
  const plain = async (left: object) => (await told(left)).trimEnd().split("\n");
  expect({ without: await plain({}), one: await plain({ deletedTextLeft: 1 }), two: await plain({ deletedTextLeft: 2 }) }).toEqual({
    without: [...lines, next],
    one: [...lines, "deleted messages: some of their text is still in the search index of one account, and searches do not show it. OwnMCP tries again by itself to remove it, you have nothing to do.", next],
    two: [...lines, "deleted messages: some of their text is still in the search index of 2 accounts, and searches do not show it. OwnMCP tries again by itself to remove it, you have nothing to do.", next],
  });
  const [without, left] = [await told({}, "--json"), await told({ deletedTextLeft: 1 }, "--json")];
  expect(JSON.parse(without)).toMatchObject({ engine: "answering", store: "ready" });
  expect(left).toBe(without);
}, 60_000);

describe.skipIf(process.platform === "win32")("doctor --json against a private endpoint", () => {
  test("connects and reports answering only for a valid reply, also when nothing answers the setup, and not answering for silence, an end of input, a corrupt reply, a wrong correlation and an invalid release", async () => {
    const home = fs.mkdtempSync(path.join("/tmp", "ownmcp-route-"));
    cleanups.push(() => fs.rmSync(home, { recursive: true, force: true }));
    const env = { PATH: process.env.PATH ?? "", HOME: home };
    const socket = childTarget(home).path;
    const seen: { [name: string]: unknown } = {};
    for (const [name, peer] of Object.entries(peers)) {
      const server = await serve(socket, peer);
      const doctor = await run([process.execPath, ...testEngine, "doctor", "--json"], { env });
      seen[name] = { connected: server.connected(), exitCode: doctor.exitCode, stdout: doctor.stdout, stderr: doctor.stderr };
      server.stop();
    }
    const quiet = (engine: string, engineVersion: string | null, exitCode: number) => ({ connected: true, exitCode, stdout: support(engine, engineVersion), stderr: "" });
    expect(seen).toEqual({
      "a valid reply": { ...quiet("answering", version, 0), stderr: expect.stringContaining("cannot read the answer of client setup") },
      "a valid reply and silence to the setup": quiet("answering", version, 0),
      "an immediate end of input": quiet("not_answering", null, 1),
      silence: quiet("not_answering", null, 1),
      "a corrupt reply": quiet("not_answering", null, 1),
      "a wrong correlation": quiet("not_answering", null, 1),
      "an invalid release": quiet("not_answering", null, 1),
      "a reply without a release": { ...quiet("not_answering", null, 1), stderr: expect.stringContaining("cannot read the answer of status show") },
    });
  }, 120_000);

  test("names the store of the only account once a read has opened it", async () => {
    const made = () => {
      const directory = fs.mkdtempSync(path.join("/tmp", "ownmcp-support-"));
      cleanups.push(() => fs.rmSync(directory, { recursive: true, force: true }));
      return directory;
    };
    const engine = await entryEngine(made, [enrolled("a")], fixtureSite());
    const seen = async () => {
      await grantOver(engine.target, { principal: { entry: "stdio", profile: "default" }, selection: { kind: "allAccounts", defaultLevel: "read" }, newTools: "level", known: [], entries: [] }, ["a"]);
      const before = await doctorAt(engine.env);
      const client = await engine.stdio("default");
      const read = await client.callTool({ name: "get_conversation", arguments: { account: "a", id: "c-1" } });
      return { before, read: read.isError ?? false, after: await doctorAt(engine.env) };
    };
    const { before, read, after } = await seen().finally(engine.stop);
    const document = { exitCode: 0, format: "ownmcp-support@1", doctor_version: version, engine: "answering", engine_version: version, managed_registration: "unknown", provider_session: "unknown", relay_link: "not_configured" };
    expect({ before, read, after }).toEqual({ before: { ...document, store: "unknown" }, read: false, after: { ...document, store: "ready" } });
  }, 60_000);
});

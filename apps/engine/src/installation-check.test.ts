import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import type { LocalClient } from "@ownmcp/actions/clients";
import { preface } from "@ownmcp/protocol/interface";
import { Effect, Schema } from "effect";
import { launchIn } from "../test/client-entry.ts";
import { definition, destinationIn, outcomeOf, prepareDirectory, privateOnWindows, rootIn, using } from "../test/configurator-fixture.ts";
import { type Environment, isolatedEnvironment, type Message, requestLines, run, scratch, within } from "../test/harness.ts";
import { callAction, platformAt, runDaemon, testEndpoint } from "../test/platform-engine.ts";
import { dataIn, entryArguments, installationAt } from "../test/stdio-arguments.ts";
import { installationFile } from "./clients/installation.ts";
import type { Endpoint } from "./endpoint.ts";
import { connect } from "./transport.ts";
import { version } from "./version.ts";

const main = path.join(import.meta.dir, "main.ts");

const other = "abcdefghijklmnopqrstuvwxyz";

const notFound = { code: -32601, message: "Method not found" };

const refusal = {
  code: -32602,
  message:
    "InstallationUnavailable (installation_unavailable): This assistant is set up for another installation of OwnMCP. Run `ownmcp client connect` for it and change its entry as shown.",
  data: { code: "installation_unavailable", nextAction: { kind: "ask_the_user" } },
};

const refusedAnswers = [notFound, refusal, refusal, refusal];

const refusedRequests = requestLines(["server/discover"], ["initialize"], ["tools/list"], ["tools/call", { name: "ownmcp_status_show", arguments: {} }]);

const servedRequests = requestLines(["server/discover"], ["tools/list"], ["tools/call", { name: "ownmcp_status_show", arguments: {} }]);

const closers: (() => Promise<unknown>)[] = [];

afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close();
});

const privateEnvironment = (): Environment => {
  const appData = scratch("local-app-data");
  privateOnWindows(appData);
  return { ...isolatedEnvironment(), LOCALAPPDATA: appData };
};

const repliesIn = (text: string): ReadonlyArray<Message> => text.split("\n").flatMap((line) => (line === "" ? [] : [JSON.parse(line)]));

const errorsIn = (text: string) => repliesIn(text).map(({ error }) => error);

const storeProfiles = (data: string, ids: ReadonlyArray<string>) => {
  fs.mkdirSync(data, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(data, "profiles.json"), JSON.stringify({ profiles: ids.map((id) => ({ id, desktopControl: true })) }));
};

const started = async (env: Environment) => {
  const child = Bun.spawn([process.execPath, main, "daemon"], { env, stdin: "ignore", stdout: "ignore", stderr: "pipe" });
  const stop = async () => {
    child.kill("SIGTERM");
    await child.exited;
  };
  closers.push(stop);
  const reader = child.stderr.pipeThrough(new TextDecoderStream()).getReader();
  const listening = async () => {
    for (let log = ""; !log.includes("listening on "); ) {
      const { value, done } = await reader.read();
      if (done) throw new Error(`The engine ended before it listened: ${log}`);
      log += value;
    }
  };
  await within(listening(), 20_000, "The start of the engine");
  return stop;
};

const Listed = Schema.Struct({ profiles: Schema.Array(Schema.Struct({ id: Schema.String, usedAt: Schema.optionalKey(Schema.Unknown), label: Schema.optionalKey(Schema.Unknown) })) });

const usedProfiles = (listed: unknown) => Schema.decodeUnknownSync(Listed)(listed).profiles.filter(({ usedAt, label }) => usedAt !== undefined || label !== undefined).map(({ id }) => id);

describe("an assistant entry after a fresh setup of the data directory", () => {
  test("reaches the engine only with the new installation id, and an entry with the old id or none gets the refusal and leaves no use of a profile", async () => {
    const env = privateEnvironment();
    const data = dataIn(env);
    const session = async (args: ReadonlyArray<string>, requests: string) => (await run([process.execPath, main, "stdio", ...args], { env, stdin: requests })).stdout;
    const statusIn = (text: string) => repliesIn(text).find(({ id }) => id === 3)?.["result"];
    const used = async () => usedProfiles(JSON.parse((await run([process.execPath, main, "cli", "client", "list", "--json"], { env })).stdout));

    storeProfiles(data, ["default", "work", "gone"]);
    const stopFirst = await started(env);
    const old = entryArguments(data, "work");
    const oldGone = entryArguments(data, "gone");
    const before = statusIn(await session(old, servedRequests));
    await stopFirst();
    fs.rmSync(data, { recursive: true });
    storeProfiles(data, ["default", "work"]);
    await started(env);

    const refused = {
      reissuedProfile: errorsIn(await session(old, refusedRequests)),
      missingProfile: errorsIn(await session(oldGone, refusedRequests)),
      noInstallation: errorsIn(await session(["--client-profile", "work"], refusedRequests)),
      noArguments: errorsIn(await session([], refusedRequests)),
    };
    const usedByRefused = await used();
    const after = statusIn(await session(entryArguments(data, "work"), servedRequests));

    const status = expect.objectContaining({ structuredContent: { version } });
    expect({ before, refused, usedByRefused, after, used: await used() }).toEqual({
      before: status,
      refused: { reissuedProfile: refusedAnswers, missingProfile: refusedAnswers, noInstallation: refusedAnswers, noArguments: refusedAnswers },
      usedByRefused: [],
      after: status,
      used: ["work"],
    });
  }, 60_000);
});

describe("an outdated entry with limits of its owner", () => {
  const cases: ReadonlyArray<readonly [string, LocalClient["id"], (command: string, args: string) => string, string, (args: string) => string]> = [
    [
      "the limits on the tools of a Codex entry",
      "codex-cli",
      (command, args) => `[mcp_servers.ownmcp]\ncommand = ${command}\n${args}\nenabled_tools = ["ownmcp_status_show"]\ndisabled_tools = ["ownmcp_settings_set"]\ndefault_tools_approval_mode = "prompt"\n`,
      "mcp_servers.ownmcp.args",
      (args) => `args = ${args}`,
    ],
    ["a Codex entry that is switched off", "codex-cli", (command, args) => `[mcp_servers.ownmcp]\ncommand = ${command}\n${args}\nenabled = false\n`, "mcp_servers.ownmcp.args", (args) => `args = ${args}`],
    [
      "a value in the env of a JSON entry",
      "claude-code",
      (command, args) => `{ "mcpServers": { "ownmcp": { "type": "stdio", "command": ${command}, ${args}, "env": { "TOKEN": "a-secret-value" } } } }`,
      "mcpServers.ownmcp.args",
      (args) => `"args": ${args}`,
    ],
  ];

  test.each(cases)("%s: the step names the arguments alone, and the old file with them in place is served", async (_, id, fileWith, key, shown) => {
    const env = privateEnvironment();
    const data = dataIn(env);
    storeProfiles(data, ["default", "work"]);
    const where = { ...rootIn("outdated-limits"), data };
    const client = definition(id);
    prepareDirectory(where, client);
    const file = destinationIn(where, client);
    const command = JSON.stringify(where.command);
    const argumentsWith = (installation: string) => shown(`["--client-profile", "work", "--installation", "${installation}"]`);
    const outdated = fileWith(command, argumentsWith(other));
    fs.writeFileSync(file, outdated);
    const outcome = await using(where, (configurator) => configurator.connect({ client, profile: "work" }));
    const entry = argumentsWith(installationAt(data));
    expect({ outcome: outcomeOf(outcome), file: fs.readFileSync(file, "utf8") }).toEqual({
      outcome: { ok: { state: "client_managed", destination: file, reason: "replacement", step: { kind: "add", key, entry: `${entry}\n`, after: client.after } } },
      file: outdated,
    });

    fs.writeFileSync(file, outdated.replace(argumentsWith(other), entry));
    const [, ...args] = launchIn(fs.readFileSync(file, "utf8"));
    await started(env);
    const { stdout } = await run([process.execPath, main, "stdio", ...args], { env, stdin: servedRequests });
    expect(repliesIn(stdout).find((reply) => reply["id"] === 3)?.["result"]).toEqual(expect.objectContaining({ structuredContent: { version } }));
  }, 60_000);
});

const answersTo = async (target: Endpoint, opening: Uint8Array, requests = refusedRequests) => {
  const duplex = await Effect.runPromise(connect(target));
  if (duplex === "absent") throw new Error("The daemon does not listen.");
  await duplex.write(opening);
  await duplex.write(new TextEncoder().encode(requests));
  const reader = duplex.readable.getReader();
  const decoder = new TextDecoder();
  const read = async () => {
    let text = "";
    while (text.split("\n").length < requests.split("\n").length) {
      const { value, done } = await reader.read();
      if (done) break;
      text += decoder.decode(value, { stream: true });
    }
    return text;
  };
  try {
    return errorsIn(await within(read(), 10_000, "The answers of the engine"));
  } finally {
    duplex.destroy();
  }
};

const engineIn = async (root: string) => {
  storeProfiles(root, ["default"]);
  const target = testEndpoint(scratch("installation-check-endpoint"));
  const engine = runDaemon(platformAt(root).place, target);
  closers.push(engine.stop);
  await engine.announced;
  const used = async () => usedProfiles(await callAction(target, "client list", {}));
  return { target, used, logs: engine.logs };
};

describe("a raw connection to the engine", () => {
  test.each([
    ["without an installation id", preface("mcp", "default")],
    ["with the id of another installation", preface("mcp", "default", other)],
  ])("%s gets Method not found for its discovery and the refusal for every other request", async (_, opening) => {
    const { target, used } = await engineIn(scratch("installation-check"));
    expect({ answers: await answersTo(target, opening), used: await used() }).toEqual({ answers: refusedAnswers, used: [] });
  });

  test.each([
    ["holds no id", (file: string) => fs.writeFileSync(file, "damaged\n")],
    ["is a directory", (file: string) => fs.mkdirSync(file)],
  ])("is refused with any id and with none while the installation file %s, the log names the reason, and the command line still answers", async (_, plant) => {
    const root = scratch("installation-unreadable");
    plant(installationFile(root));
    const { target, used, logs } = await engineIn(root);
    const answers = [await answersTo(target, preface("mcp", "default", other)), await answersTo(target, preface("mcp", "default"))];
    expect({ answers, used: await used(), logs: logs.filter((line) => line.includes("every assistant is refused")) }).toEqual({
      answers: [refusedAnswers, refusedAnswers],
      used: [],
      logs: ["every assistant is refused, because the installation id cannot be read: StoreRefused"],
    });
  });

  test("with the id that the engine read at its start is served, and an id written under the running engine is refused", async () => {
    const root = scratch("installation-check-served");
    const { target } = await engineIn(root);
    const opening = preface("mcp", "default", installationAt(root));
    fs.writeFileSync(installationFile(root), `${other}\n`);
    expect({ held: await answersTo(target, opening, servedRequests), written: await answersTo(target, preface("mcp", "default", other)) }).toEqual({ held: [undefined, undefined, undefined], written: refusedAnswers });
  });
});
